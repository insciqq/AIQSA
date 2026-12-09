import { createHash, randomUUID } from "node:crypto";
import { access, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { logEvent, runWithContext } from "../observability";
import { describeFailureFacts } from "../observability/failureFacts.cjs";
import { workspaceLifecycleFailure } from "./lifecycleObservability";
import { SandboxNotFoundError, SandboxNotRunningError } from "microsandbox";
import { workspaceAttachmentPath, workspaceSandboxName } from "@/lib/domain/workspace";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import { formatExecOutput } from "microsandbox-mcp/dist/utils/exec-output.js";
import { limitText, type Truncation } from "microsandbox-mcp/dist/utils/output.js";
import { fail, ok } from "microsandbox-mcp/dist/utils/response.js";
import { tarGzipStream } from "../chats/tarArchive";
import { WORKSPACE_RUN_ENVIRONMENT_MAX_BYTES } from "./codeMcp";
import { getWorkspaceConfig, workspaceRuntimeIdleTimeoutSeconds, workspaceToolTransportMaxBytes } from "./config";
import { execPollEventMaxBytes, MicrosandboxWorkspaceRuntime, WORKSPACE_ATTACH_RETRY_DELAY_MS, WORKSPACE_ATTACH_TIMEOUT_MS } from "./microsandboxRuntime";
import { projectArchiveLimits, PROJECT_RESTORE_SCRIPT } from "./projectArchive";
import { WorkspaceRuntimeError, type WorkspaceRuntime } from "./runtime";
import { workspaceFailureCause } from "./toolObservability";
import { WORKSPACE_BROWSER_SESSION_MAX_BYTES, WORKSPACE_SECRET_ENV_MAX_BYTES } from "@/lib/contracts/workspaceSecrets";
import { INSTALL_WORKSPACE_GUIDES } from "./guideGuest";
import { workspaceGuideInput } from "./guides";
import { BOUND_WORKSPACE_UV_CACHE, WORKSPACE_UV_CACHE_BOUND_TIMEOUT_MS, WORKSPACE_UV_CACHE_DIRECTORY } from "./guestCache";
import { WORKSPACE_SECRET_ENV_EXIT } from "./secrets/guest";
import { parseWorkspaceSecretValue } from "./secrets/validation";
import { WORKSPACE_AGENT_STOP_GUEST_SCRIPT } from "./agentProcessGuest";
import { createWorkspaceCoordinator, type WorkspaceCoordinatorRepository, type WorkspaceExecutionBinding } from "./coordinator";
import type { WorkspaceExecutionRegistry } from "./executionRegistry";
import { createMemoryStorageAdapter } from "@/tests/support/storage";

const sdk = vi.hoisted(() => ({
  builder: vi.fn(),
  get: vi.fn(),
  installed: vi.fn(() => true),
  image: vi.fn(async () => ({})),
  list: vi.fn(async () => []),
  listWith: vi.fn(),
  callTool: vi.fn(),
  closeMcp: vi.fn(async () => undefined),
  connect: vi.fn(async () => undefined as void),
  transports: [] as Array<Readonly<{
    options: Readonly<{ env?: Record<string, string>; maxBufferSize?: number }>;
    transport: { onclose?: () => void; onerror?: (error: Error) => void };
  }>>
}));

vi.mock("microsandbox", () => ({
  Image: { get: sdk.image },
  isInstalled: sdk.installed,
  Sandbox: { builder: sdk.builder, get: sdk.get, list: sdk.list, listWith: sdk.listWith },
  SandboxNotFoundError: class extends Error {},
  SandboxNotRunningError: class extends Error {},
  NetworkPolicy: { none: () => ({}) }
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  const access = vi.fn(original.access);
  return { ...original, access, default: { ...original, access } };
});
vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
  Client: class {
    connect = sdk.connect;
    getServerVersion = () => ({ version: "0.6.16" });
    listTools = async () => ({ tools: [] });
    callTool = sdk.callTool;
  }
}));
vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
  StdioClientTransport: class {
    close = sdk.closeMcp;
    onclose?: () => void;
    onerror?: (error: Error) => void;
    constructor(options: Readonly<{ env?: Record<string, string>; maxBufferSize?: number }>) { sdk.transports.push({ options, transport: this }); }
  }
}));
// Catalog schema validation has its own official-catalog contract tests.
// This fixture isolates lifecycle decisions from the MCP subprocess.
vi.mock("./toolCatalog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./toolCatalog")>();
  return {
    ...actual,
    bindOfficialWorkspaceTools: () => ({
      hash: actual.WORKSPACE_BOUND_TOOL_CATALOG_HASH,
      mcpVersion: "0.6.16",
      runtimeVersion: "0.6.16",
      tools: []
    })
  };
});

const config = getWorkspaceConfig({});
const sessionId = "ws_" + "1".repeat(40);
const sandboxName = workspaceSandboxName(sessionId);
const runtimeSandboxId = "runtime_fixture";
const sessionInput = { runtimeSandboxId, sessionId };
const skillDirectories: string[] = [];
const skillIdentity = { ...sessionInput, modelRunId: "run_fixture", manifestHash: "a".repeat(64) };
const ensureInput = {
  ...sessionInput,
  cpus: config.cpus,
  diskMiB: config.diskMiB,
  imageRef: config.imageRef,
  internetEnabled: false,
  memoryMiB: config.memoryMiB,
  sandboxName
};
const callInput: Parameters<WorkspaceRuntime["callBoundTool"]>[0] = {
  ...sessionInput,
  arguments: { command: "printf marker" },
  modelRunId: "run_fixture",
  modelRunToolCallId: "call_fixture",
  originalName: "sandbox_shell"
};

function fixture() {
  let state = "running";
  const files = new Map<string, Uint8Array>();
  const secretPipe = {
    write: vi.fn(async (_bytes: Uint8Array) => {}),
    close: vi.fn(async () => {}),
    [Symbol.asyncDispose]: vi.fn(async () => {})
  };
  const secretHelper = {
    takeStdin: vi.fn(async () => secretPipe),
    wait: vi.fn(async () => ({ code: 0 })),
    kill: vi.fn(async () => {}),
    [Symbol.asyncDispose]: vi.fn(async () => {})
  };
  const guidePipe = {
    write: vi.fn(async (_bytes: Uint8Array) => {}),
    close: vi.fn(async () => {}),
    [Symbol.asyncDispose]: vi.fn(async () => {})
  };
  const guideHelper = {
    takeStdin: vi.fn(async () => guidePipe),
    wait: vi.fn(async () => ({ code: 0 })),
    kill: vi.fn(async () => {}),
    [Symbol.asyncDispose]: vi.fn(async () => {})
  };
  const fs = {
    exists: vi.fn(async (path: string) => [...files.keys()].some((file) => file.startsWith(path))),
    read: vi.fn(async (path: string) => files.get(path)!),
    write: vi.fn(async (path: string, bytes: string | Uint8Array) => {
      files.set(path, typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes.slice());
    }),
    remove: vi.fn(async (path: string) => { files.delete(path); }),
    rename: vi.fn(async (from: string, to: string) => { files.set(to, files.get(from)!); files.delete(from); }),
    writeStream: vi.fn(async (path: string) => ({
      write: vi.fn(async (bytes: Uint8Array) => { files.set(path, bytes.slice()); }),
      close: vi.fn(async () => {}),
      async [Symbol.asyncDispose]() {}
    })),
    stat: vi.fn(async (path: string) => ({ kind: "file", size: files.get(path)!.length })),
    list: vi.fn(async (directory: string) => [...files.entries()]
      .filter(([path]) => path.startsWith(directory + "/"))
      .map(([path, bytes]) => ({ kind: "file", path, size: bytes.length }))),
    readStream: vi.fn(async (path: string) => {
      const bytes = files.get(path)!;
      return {
        async *[Symbol.asyncIterator]() { yield bytes; },
        async [Symbol.asyncDispose]() {}
      };
    })
  };
  const sandbox = {
    exec: vi.fn(async () => ({ success: true })),
    execWith: vi.fn(async (_command: string, _configure: unknown) => ({ success: true, stdout: (): string => "{}", stdoutBytes: () => Buffer.from("{}") })),
    execStreamWith: vi.fn(async (_command: string, configure: unknown) => {
      const builder = { args: vi.fn().mockReturnThis(), timeout: vi.fn().mockReturnThis(), stdinPipe: vi.fn().mockReturnThis() };
      (configure as (input: typeof builder) => unknown)(builder);
      return builder.args.mock.calls[0]?.[0]?.[2] === INSTALL_WORKSPACE_GUIDES ? guideHelper : secretHelper;
    }),
    fs: () => fs,
    id: runtimeSandboxId,
    name: sandboxName,
    killWithTimeout: vi.fn(async () => { state = "stopped"; }),
    stopWithTimeout: vi.fn(async () => { state = "stopped"; })
  };
  const handle = {
    connectOrStart: vi.fn(async (_options?: { detached?: boolean }) => {
      state = "running";
      return sandbox;
    }),
    connectWithTimeout: vi.fn(async (_timeout: number) => sandbox),
    destroy: vi.fn(async () => { state = "missing"; }),
    id: runtimeSandboxId,
    name: sandboxName,
    get status() { return state; },
    stopWithTimeout: vi.fn(async () => { state = "stopped"; }),
    touch: vi.fn(async () => ({ activitySeq: 1, name: sandboxName }))
  };
  const builder = {
    connectOrCreate: vi.fn(async () => { state = "running"; return sandbox; }),
    detached: vi.fn().mockReturnThis(),
    image: vi.fn().mockReturnThis(),
    rootDisk: vi.fn().mockReturnThis(),
    cpus: vi.fn().mockReturnThis(),
    memory: vi.fn().mockReturnThis(),
    workdir: vi.fn().mockReturnThis(),
    deploymentProfile: vi.fn().mockReturnThis(),
    security: vi.fn().mockReturnThis(),
    idleTimeout: vi.fn().mockReturnThis(),
    labels: vi.fn().mockReturnThis(),
    network: vi.fn().mockReturnThis()
  };
  sdk.get.mockImplementation(async () => {
    if (state === "missing") throw new SandboxNotFoundError(sandboxName);
    return handle;
  });
  sdk.builder.mockReturnValue(builder);
  sdk.callTool.mockImplementation(async () => {
    if (state !== "running") return { isError: true, content: [{ type: "text", text: "opaque error" }] };
    return { content: [{ type: "text", text: "ok" }] };
  });
  return {
    secretPipe, secretHelper, guidePipe, guideHelper,
    builder, files, fs, handle, sandbox,
    runtime: new MicrosandboxWorkspaceRuntime(config),
    setState(value: string) { state = value; }
  };
}

/** What the read helper's exec answers with. */
function guestRead(code: number, stdout = "") {
  return { code, success: code === 0, stdout: () => stdout, stdoutBytes: () => Buffer.from(stdout) };
}

function acceptedBrowserState(byteSize = WORKSPACE_BROWSER_SESSION_MAX_BYTES) {
  const bytes = Buffer.alloc(byteSize, 32);
  bytes.write('{"cookies":[],"origins":[]}');
  return {
    id: randomUUID(), versionId: randomUUID(), name: "Synthetic browser state", description: "",
    value: { kind: "browser_session" as const, originalName: "synthetic.example.json", base64: bytes.toString("base64") }
  };
}

describe("Microsandbox Workspace lifecycle", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(skillDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
  });

  it("delivers release guides on new, cached-running, cached-stopped and receiver-reconnected guests", async () => {
    const value = fixture(); value.setState("missing");
    await value.runtime.ensureSession({ ...ensureInput, runtimeSandboxId: null });
    await value.runtime.ensureSession(ensureInput);
    value.setState("stopped"); await value.runtime.ensureSession(ensureInput);
    const restarted = new MicrosandboxWorkspaceRuntime(config);
    await restarted.callBoundTool(callInput);
    expect(value.guidePipe.write).toHaveBeenCalledTimes(4);
    for (const [bytes] of value.guidePipe.write.mock.calls) expect(bytes).toEqual(workspaceGuideInput());
    expect(value.guideHelper.wait).toHaveBeenCalledTimes(4);
    expect(value.guidePipe.close).toHaveBeenCalledTimes(4);
    expect(value.guideHelper.kill).not.toHaveBeenCalled();
    expect(sdk.callTool).toHaveBeenCalledOnce();
    await restarted.callBoundTool(callInput);
    expect(value.guidePipe.write).toHaveBeenCalledTimes(4);
    value.setState("stopped"); await restarted.callBoundTool(callInput);
    expect(value.guidePipe.write).toHaveBeenCalledTimes(5);
  });

  const guideLaunches = (value: ReturnType<typeof fixture>) => value.sandbox.execStreamWith.mock.calls
    .filter(([, configure]) => {
      const builder = { args: vi.fn().mockReturnThis(), timeout: vi.fn().mockReturnThis(), stdinPipe: vi.fn().mockReturnThis() };
      (configure as (input: typeof builder) => unknown)(builder);
      return builder.args.mock.calls[0]?.[0]?.[2] === INSTALL_WORKSPACE_GUIDES;
    }).length;
  const guestUntouched = (value: ReturnType<typeof fixture>) => {
    expect(value.sandbox.killWithTimeout).not.toHaveBeenCalled();
    expect(value.sandbox.stopWithTimeout).not.toHaveBeenCalled();
    expect(value.handle.stopWithTimeout).not.toHaveBeenCalled();
    expect(value.handle.connectOrStart).not.toHaveBeenCalled();
  };

  it.each(["exit", "transfer"] as const)("keeps the guest, dispatches the call and remembers a failed guide installation (%s)", async failure => {
    const value = fixture();
    // A non-regular /workspace/guides entry makes the installer exit nonzero every time.
    if (failure === "exit") value.guideHelper.wait.mockResolvedValue({ code: 1 });
    else value.guidePipe.write.mockRejectedValue(new Error("guide_transfer_failed"));
    const lines: string[] = [];
    const writer = vi.spyOn(process.stdout, "write").mockImplementation(line => { lines.push(String(line)); return true; });
    try {
      await value.runtime.callBoundTool(callInput);
      await value.runtime.callBoundTool({ ...callInput, modelRunToolCallId: "call_second" });
    } finally { writer.mockRestore(); }
    expect(sdk.callTool).toHaveBeenCalledTimes(2);
    expect(guideLaunches(value)).toBe(1);
    guestUntouched(value);
    // Only the helper is retired; a truncated request cannot publish on EOF.
    await vi.waitFor(() => expect(value.guideHelper.kill).toHaveBeenCalledOnce());
    const events = lines.map(line => JSON.parse(line) as Record<string, unknown>);
    expect(events.filter(event => event.code === "workspace_guides_unavailable")).toEqual([expect.objectContaining({
      event: "runtime_lifecycle", subsystem: "workspace", stage: "prepare", outcome: "degraded", action: "degrade" })]);
    expect(lines.join("")).not.toContain("guides/office.md");
    expect(lines.join("")).not.toContain("guide_transfer_failed");
  });

  it("creates a guest that stays running when its first guide installation fails", async () => {
    const value = fixture(); value.setState("missing"); value.guideHelper.wait.mockResolvedValue({ code: 1 });
    await expect(value.runtime.ensureSession({ ...ensureInput, runtimeSandboxId: null })).resolves.toMatchObject({ state: "ready" });
    expect(value.sandbox.stopWithTimeout).not.toHaveBeenCalled();
    expect(value.sandbox.killWithTimeout).not.toHaveBeenCalled();
    // A later run's session check reuses the remembered failure.
    await value.runtime.ensureSession(ensureInput);
    await value.runtime.callBoundTool(callInput);
    expect(guideLaunches(value)).toBe(1);
    expect(sdk.callTool).toHaveBeenCalledOnce();
  });

  it.each(["reconnect", "new"] as const)("cancels only the waiting caller while the shared installation completes (%s)", async path => {
    const value = fixture(); const controller = new AbortController();
    let release!: () => void;
    value.guidePipe.write.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    if (path === "new") value.setState("missing");
    const cancelled = path === "new"
      ? value.runtime.ensureSession({ ...ensureInput, runtimeSandboxId: null, signal: controller.signal }).catch(error => error)
      : value.runtime.callBoundTool({ ...callInput, signal: controller.signal }).catch(error => error);
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    controller.abort();
    expect(await cancelled).toMatchObject({ code: "workspace_tool_cancelled" });
    expect(value.sandbox.killWithTimeout).not.toHaveBeenCalled();
    expect(value.sandbox.stopWithTimeout).not.toHaveBeenCalled();
    expect(value.guideHelper.kill).not.toHaveBeenCalled();
    expect(sdk.callTool).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() => expect(value.guideHelper.wait).toHaveBeenCalledOnce());
    expect(value.guidePipe.close).toHaveBeenCalledOnce();
    await value.runtime.callBoundTool(callInput);
    expect(guideLaunches(value)).toBe(1);
    expect(sdk.callTool).toHaveBeenCalledOnce();
  });

  it.each(["launch", "stdin", "write", "close", "wait"] as const)("bounds a hung guide %s without stopping the guest and retires a late settlement", async stage => {
    const value = fixture(); const deadline = new AbortController();
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => ms === 30_000 ? deadline.signal : realTimeout(ms));
    let release!: () => void;
    if (stage === "launch") value.sandbox.execStreamWith.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(value.guideHelper); }));
    else if (stage === "stdin") value.guideHelper.takeStdin.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(value.guidePipe); }));
    else if (stage === "wait") value.guideHelper.wait.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ code: 0 }); }));
    else value.guidePipe[stage].mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const dispatched = value.runtime.callBoundTool(callInput);
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    const calls = () => [value.guideHelper.takeStdin, value.guidePipe.write, value.guidePipe.close, value.guideHelper.wait]
      .map(operation => operation.mock.calls.length);
    const before = calls();
    deadline.abort(new DOMException("Guide deadline", "TimeoutError"));
    await dispatched;
    expect(sdk.callTool).toHaveBeenCalledOnce();
    guestUntouched(value);
    if (stage !== "launch") await vi.waitFor(() => expect(value.guideHelper.kill).toHaveBeenCalledOnce());
    // A permanently pending native call cannot hold the call open. If it later
    // resolves, the installer is retired, never continued with writes or EOF.
    release(); await new Promise(resolve => setImmediate(resolve));
    expect(calls()).toEqual(before);
    await vi.waitFor(() => expect(value.guideHelper.kill).toHaveBeenCalledOnce());
    vi.restoreAllMocks();
    await value.runtime.callBoundTool(callInput);
    expect(guideLaunches(value)).toBe(1);
    // A new boot installs again; the disk and its guides are unchanged by a stop.
    value.setState("stopped");
    await value.runtime.callBoundTool(callInput);
    expect(guideLaunches(value)).toBe(2);
    expect(value.guidePipe.write).toHaveBeenCalledTimes(before[1]! + 1);
    expect(sdk.callTool).toHaveBeenCalledTimes(3);
  });

  it.each(["running", "stopped"] as const)("performs one guide installation for parallel calls on a reconnected %s guest", async state => {
    const value = fixture();
    let runtime = value.runtime;
    if (state === "running") runtime = new MicrosandboxWorkspaceRuntime(config);
    else {
      await runtime.callBoundTool(callInput);
      value.setState("stopped");
      value.handle.connectOrStart.mockImplementation(async () => {
        await new Promise(resolve => setImmediate(resolve));
        value.setState("running");
        return value.sandbox;
      });
    }
    const launchesBefore = guideLaunches(value);
    let release!: () => void;
    value.guidePipe.write.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const calls = [runtime.callBoundTool({ ...callInput, modelRunToolCallId: "call_a" }),
      runtime.callBoundTool({ ...callInput, modelRunToolCallId: "call_b" })];
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    await new Promise(resolve => setImmediate(resolve));
    release();
    await Promise.all(calls);
    expect(guideLaunches(value) - launchesBefore).toBe(1);
    expect(sdk.callTool).toHaveBeenCalledTimes(state === "running" ? 2 : 3);
    expect(value.sandbox.killWithTimeout).not.toHaveBeenCalled();
  });

  it("offers browser states above 512 KiB and stops hashing at the per-file and aggregate budgets", async () => {
    const value = fixture();
    await value.runtime.ensureSession(ensureInput);
    const megabytes = (count: number) => count * 1024 * 1024;
    const full = new Uint8Array(megabytes(8));
    const sizes: Array<[string, number]> = [["a-large.json", 600 * 1024], ...Array.from({ length: 7 }, (_, index): [string, number] => [`b-${index}.json`, megabytes(8)]),
      ["c-over-budget.json", megabytes(8)], ["d-too-large.json", megabytes(8) + 1]];
    for (const [name, size] of sizes) value.files.set(`/workspace/secrets/browser/${name}`, size === megabytes(8) ? full : new Uint8Array(size));
    const listing = JSON.stringify({ entries: sizes.map(([name, size]) => ({ name, size, file: true })) });
    value.sandbox.execWith.mockResolvedValueOnce({ success: true, stdout: () => listing, stdoutBytes: () => Buffer.from(listing) });
    const collection = await value.runtime.collectBrowserSessions({ ...sessionInput, modelRunId: "run_fixture" });
    expect(collection.files.map((file) => file.relativePath)).toEqual(["a-large.json", ...Array.from({ length: 7 }, (_, index) => `b-${index}.json`)]);
    expect(collection.skipped).toEqual(["browser_session_total_limit", "browser_session_too_large"]);
    expect(value.fs.readStream).not.toHaveBeenCalledWith("/workspace/secrets/browser/c-over-budget.json");
    expect(value.fs.readStream).not.toHaveBeenCalledWith("/workspace/secrets/browser/d-too-large.json");
    await Promise.all(collection.files.map((file) => file.body.cancel()));
  });

  it.each(["valid", "corrupt", "short", "disk_full"])("publishes only verified originals and cleans temporary staging on %s", async outcome => {
    const value = fixture();
    await value.runtime.ensureSession(ensureInput);
    value.sandbox.execWith.mockResolvedValueOnce({ success: true,
      stdout: () => outcome === "disk_full" ? "16" : "1000000000",
      stdoutBytes: () => Buffer.from(outcome === "disk_full" ? "16" : "1000000000") });
    const sandboxPath = workspaceAttachmentPath({ attachmentId: "attachment_fixture", messageId: "message_fixture", originalName: "original.bin" });
    value.files.set(sandboxPath, Buffer.from("old"));
    const next = Buffer.from(outcome === "short" ? "ab" : "abc");
    const pending = value.runtime.stageAttachments({ ...sessionInput,
      attachments: [{ attachmentId: "attachment_fixture", byteSize: 3, checksum: outcome === "corrupt" ? "0".repeat(64) : createHash("sha256").update("abc").digest("hex"),
        body: new ReadableStream({ start(controller) { controller.enqueue(next); controller.close(); } }),
        kind: "file", messageId: "message_fixture", mimeType: "application/octet-stream", originalName: "original.bin", sandboxPath }],
      manifests: [], inboxIndex: { attachments: [], manifests: [], version: 1 } });
    if (outcome === "valid") await pending;
    else await expect(pending).rejects.toMatchObject({ code: outcome === "disk_full" ? "workspace_storage_full" : "workspace_attachment_unavailable" });
    expect(Buffer.from(value.files.get(sandboxPath)!).toString()).toBe(outcome === "valid" ? "abc" : "old");
    expect([...value.files.keys()].some(path => path.includes("/.upload-"))).toBe(false);
    if (outcome === "disk_full") expect(value.fs.writeStream).not.toHaveBeenCalled();
  });

  it.each([true, false, undefined])("reports the runner gateway ready only when it is configured: %s", async (agentGatewayEnabled) => {
    vi.mocked(access).mockResolvedValueOnce(undefined);
    const runtime = new MicrosandboxWorkspaceRuntime({ ...config, agentGatewayEnabled });
    const health = await runtime.health();
    expect(health).toMatchObject({ state: "ready", agentReady: agentGatewayEnabled === true });
  });

  it("retains the Skills mutex until cancellation has stopped the exact guest", async () => {
    const value = fixture();
    const directory = await mkdtemp(join(tmpdir(), "aiqsa-skill-runtime-")); skillDirectories.push(directory);
    const runtime = new MicrosandboxWorkspaceRuntime(config, undefined, directory);
    await runtime.ensureSession(ensureInput);
    await runtime.prepareSkillRun({ ...skillIdentity, initial: [] });
    let reading!: () => void; let stopped!: () => void;
    const entered = new Promise<void>(resolve => { reading = resolve; });
    const stop = new Promise<void>(resolve => { stopped = resolve; });
    value.sandbox.stopWithTimeout.mockImplementationOnce(async () => { await stop; });
    const controller = new AbortController();
    const pending = runtime.installSkillBundle({ ...skillIdentity, signal: controller.signal,
      bundle: { alias: "example", revisionId: "revision", bundleDigest: "b".repeat(64), discover: false },
      byteSize: 1, checksum: "c".repeat(64), archive: new ReadableStream<Uint8Array>({ pull() { reading(); } }, { highWaterMark: 0 }) });
    const rejected = expect(pending).rejects.toThrow("synthetic_cancelled");
    await entered; controller.abort(new Error("synthetic_cancelled"));
    const next = runtime.prepareSkillRun({ ...skillIdentity, modelRunId: "next", initial: [] });
    await Promise.resolve(); await Promise.resolve();
    expect(value.sandbox.stopWithTimeout).toHaveBeenCalledTimes(1);
    expect(value.sandbox.execWith).toHaveBeenCalledTimes(1);
    stopped(); await rejected; await next;
    expect(value.sandbox.execWith).toHaveBeenCalledTimes(2);
    expect(value.fs.writeStream).not.toHaveBeenCalled();
  });

  it("joins a run of the same operation without a guest reset, and spends no guest call on a bundle already staged", async () => {
    const value = fixture();
    const directory = await mkdtemp(join(tmpdir(), "aiqsa-skill-runtime-")); skillDirectories.push(directory);
    const runtime = new MicrosandboxWorkspaceRuntime(config, undefined, directory);
    await runtime.ensureSession(ensureInput);
    const skillGuestCalls = () => value.sandbox.execWith.mock.calls.filter(([command]) => command === "/usr/bin/python3").length;
    const bundle = { alias: "example", revisionId: "revision", bundleDigest: "b".repeat(64), discover: false };
    const bytes = Buffer.from(await new Response(tarGzipStream((async function* () {
      yield { path: "SKILL.md", content: "Synthetic skill", mtime: new Date(0) };
    })())).arrayBuffer());
    const archive = () => ({ bundle, byteSize: bytes.length, checksum: createHash("sha256").update(bytes).digest("hex"),
      archive: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } }) });
    const operation = { generation: 7, owner: "run:run_fixture" };
    const first = { ...skillIdentity, operation };
    const second = { ...skillIdentity, modelRunId: "run_second", operation };
    await runtime.prepareSkillRun({ ...first, initial: [bundle] });
    const resetCalls = skillGuestCalls();
    expect(resetCalls).toBe(1);
    await expect(runtime.prepareSkillRun({ ...second, initial: [bundle] })).resolves.toEqual({ state: "preparing" });
    expect(skillGuestCalls()).toBe(resetCalls);
    await runtime.installSkillBundle({ ...first, ...archive() });
    const installCalls = skillGuestCalls();
    expect(value.fs.writeStream).toHaveBeenCalledOnce();
    await expect(runtime.installSkillBundle({ ...second, ...archive() })).resolves.toEqual({ workspacePath: "/workspace/.aiqsa/skills/example" });
    expect(skillGuestCalls()).toBe(installCalls);
    expect(value.fs.writeStream).toHaveBeenCalledOnce();
    await runtime.completeSkillRunPreparation(first);
    await runtime.completeSkillRunPreparation(second);
    await expect(runtime.prepareSkillRun({ ...first, initial: [bundle] })).resolves.toEqual({ state: "ready" });
    // A cancelled run that was only waiting for a staged bundle leaves the VM other runs work in alone.
    const cancelled = new AbortController();
    const third = { ...skillIdentity, modelRunId: "run_third", operation };
    await runtime.prepareSkillRun({ ...third, initial: [] });
    let reading!: () => void;
    const entered = new Promise<void>(resolve => { reading = resolve; });
    const pending = runtime.installSkillBundle({ ...third, signal: cancelled.signal, bundle, byteSize: 1, checksum: "c".repeat(64),
      archive: new ReadableStream<Uint8Array>({ pull() { reading(); } }, { highWaterMark: 0 }) });
    await entered;
    cancelled.abort(new Error("synthetic_cancelled"));
    await expect(pending).rejects.toThrow("synthetic_cancelled");
    expect(value.sandbox.stopWithTimeout).not.toHaveBeenCalled();
  });

  it.each([true, false])("reports only a proven SDK timeout before the public fallback (typed=%s)", async (typed) => {
    const value = fixture();
    await value.runtime.ensureSession(ensureInput);
    const writer = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    sdk.callTool.mockRejectedValueOnce(typed ? new McpError(ErrorCode.RequestTimeout, "PRIVATE_TIMEOUT_CANARY") : new Error("PRIVATE_UNKNOWN_CANARY"));
    await expect(runWithContext({ trace_id: "1".repeat(32), tool_call_id: "stored", execution_index: 1 }, () => value.runtime.callBoundTool(callInput)))
      .rejects.toMatchObject({ code: typed ? "workspace_tool_timeout" : "workspace_tool_outcome_unknown" });
    expect(sdk.callTool).toHaveBeenCalledOnce();
    const records = writer.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
    expect(records).toContainEqual(expect.objectContaining({ event: "tool_deadline", tool_kind: "workspace", configured_timeout_ms: config.syncToolTimeoutSeconds * 1_000,
      effective_timeout_ms: config.syncToolTimeoutSeconds * 1_000, request_timeout_ms: config.syncToolTimeoutSeconds * 1_000 + 5_000 }));
    // An untyped transport failure names its class instead of `unknown`, beside the operation.
    expect(records).toContainEqual(expect.objectContaining({ event: "tool_execution", stage: "request", outcome: "failed",
      reason: typed ? "deadline" : "transport_other", operation: callInput.originalName, tool_call_id: "stored" }));
    expect(records.filter((entry) => entry.event === "nested_abort")).toHaveLength(typed ? 1 : 0);
    if (typed) expect(records).toContainEqual(expect.objectContaining({ event: "nested_abort", abort_source: "workspace_deadline", deadline_kind: "sdk_request", timeout_ms: config.syncToolTimeoutSeconds * 1_000 + 5_000 }));
    expect(JSON.stringify(records)).not.toContain("PRIVATE_");
  });

  it("preserves typed invalid parameters and known nonzero without another business dispatch", async () => {
    const value = fixture();
    await value.runtime.ensureSession(ensureInput);
    sdk.callTool.mockRejectedValueOnce(new McpError(ErrorCode.InvalidParams, "PRIVATE /host/path"));
    await expect(value.runtime.callBoundTool(callInput)).rejects.toMatchObject({ code: "workspace_request_invalid" });
    expect(sdk.callTool).toHaveBeenCalledOnce();
    sdk.callTool.mockResolvedValueOnce({ isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false,
      error: { code: "exec_failed", message: "PRIVATE", details: { exitCode: 17, stdout: "", stderr: "synthetic bounded diagnostic" } } }) }] });
    const result = await value.runtime.callBoundTool({ ...callInput, originalName: "sandbox_shell" });
    expect(result).toMatchObject({ status: "error", exitCode: 17, errorCode: "workspace_command_failed" });
    expect(JSON.stringify(result)).toContain("synthetic bounded diagnostic");
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
    expect(sdk.callTool).toHaveBeenCalledTimes(2);
  });

  it("answers a hidden argument with an ordinary refusal before any guest lookup or dispatch", async () => {
    const value = fixture();
    const writer = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const rlimits = [{ resource: "RLIMIT_CPU", soft: 30, hard: 60 }];
    // No session was ever ensured: the refusal comes before the guest is looked up, let alone started.
    for (const originalName of ["sandbox_shell", "sandbox_exec", "sandbox_exec_start"] as const) {
      const result = await value.runtime.callBoundTool({ ...callInput, originalName, arguments: { command: "true", rlimits } });
      expect(result).toMatchObject({ errorCode: "workspace_request_invalid", status: "error" });
      expect(JSON.stringify(result)).toContain("ulimit");
    }
    await value.runtime.ensureSession(ensureInput);
    sdk.get.mockClear();
    await expect(value.runtime.callBoundTool({ ...callInput, arguments: { command: "true", rlimits } }))
      .resolves.toMatchObject({ errorCode: "workspace_request_invalid", status: "error" });
    expect(sdk.get).not.toHaveBeenCalled();
    expect(sdk.callTool).not.toHaveBeenCalled();
    const records = writer.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
    expect(records).toContainEqual(expect.objectContaining({ event: "tool_execution", stage: "admission", outcome: "failed",
      code: "workspace_request_invalid", operation: "sandbox_exec_start" }));
    expect(JSON.stringify(records)).not.toContain("RLIMIT_");
    // Without it the same command is dispatched as usual.
    await value.runtime.callBoundTool({ ...callInput, arguments: { command: "true" } });
    expect(sdk.callTool).toHaveBeenCalledOnce();
  });

  it("returns a failed command's mid-log cause within the configured output budget from one dispatch", async () => {
    const value = fixture();
    await value.runtime.ensureSession(ensureInput);
    const half = "passing test line\n".repeat(1200);
    sdk.callTool.mockResolvedValueOnce({ isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false,
      error: { code: "exec_failed", message: "PRIVATE", details: { exitCode: 1, stdout: `${half}ROOT_CAUSE_CANARY\n${half}`, stderr: "1 failed" } } }) }] });
    const result = await value.runtime.callBoundTool({ ...callInput, originalName: "sandbox_shell" });
    expect(result).toMatchObject({ status: "error", exitCode: 1, errorCode: "workspace_command_failed", truncated: false });
    expect(result.content[0]!.text).toContain("ROOT_CAUSE_CANARY");
    expect(Buffer.byteLength(result.content[0]!.text!)).toBeGreaterThan(40 * 1_024);
    expect(Buffer.byteLength(result.content[0]!.text!)).toBeLessThanOrEqual(config.toolOutputMaxBytes);
    expect(sdk.callTool).toHaveBeenCalledOnce();
  });

  it("delivers accepted env to separate exec, shell and long-lived commands, then removes it for the next run", async () => {
    const value = fixture();
    await value.runtime.ensureSession(ensureInput);
    const builder = { args: vi.fn().mockReturnThis(), timeout: vi.fn().mockReturnThis(), stdinPipe: vi.fn().mockReturnThis() };
    value.sandbox.execStreamWith.mockImplementationOnce(async (_command, configure) => {
      (configure as (input: typeof builder) => unknown)(builder);
      return value.secretHelper;
    });
    const token = "synthetic '\"$HOME`command`\nvalue";
    await value.runtime.syncPersonalSecrets({ ...sessionInput, modelRunId: callInput.modelRunId, secrets: [{
      id: randomUUID(), versionId: randomUUID(), name: "API access", description: "Synthetic fixture",
      value: { kind: "env", entries: [{ name: "SERVICE_TOKEN", value: token }] }
    }] });
    expect(JSON.stringify(builder.args.mock.calls)).not.toContain("SERVICE_TOKEN");
    expect(JSON.parse(Buffer.concat(value.secretPipe.write.mock.calls.map(([bytes]) => bytes)).toString())).toMatchObject({ environment: { SERVICE_TOKEN: token } });
    expect(builder.stdinPipe).toHaveBeenCalledOnce();
    expect(process.env.SERVICE_TOKEN).not.toBe(token);
    sdk.callTool.mockResolvedValue({ content: [{ type: "text", text: JSON.stringify({ ok: true, data: { execSessionId: "synthetic_exec" } }) }] });
    for (const originalName of ["sandbox_shell", "sandbox_exec", "sandbox_exec_start"] as const) {
      await value.runtime.callBoundTool({ ...callInput, originalName, arguments: { command: "env", env: { CALL_ONLY: "explicit" } } });
      expect(sdk.callTool).toHaveBeenLastCalledWith(expect.objectContaining({ arguments: expect.objectContaining({ env: { UV_CACHE_DIR: WORKSPACE_UV_CACHE_DIRECTORY, SERVICE_TOKEN: token, CALL_ONLY: "explicit" } }) }), undefined, expect.anything());
    }
    await value.runtime.syncPersonalSecrets({ ...sessionInput, modelRunId: "next_run", secrets: [] });
    await value.runtime.callBoundTool({ ...callInput, modelRunId: "next_run" });
    // Every guest command, with or without saved env, keeps uv's cache on the chat's disk.
    expect(sdk.callTool.mock.calls.at(-1)![0].arguments.env).toEqual({ UV_CACHE_DIR: WORKSPACE_UV_CACHE_DIRECTORY });
    await value.runtime.callBoundTool({ ...callInput, modelRunId: "next_run", originalName: "sandbox_shell",
      arguments: { command: "env", env: { UV_CACHE_DIR: "/workspace/project/.uv" } } });
    expect(sdk.callTool.mock.calls.at(-1)![0].arguments.env).toEqual({ UV_CACHE_DIR: "/workspace/project/.uv" });
  });

  it("delivers a run's proxies in the install's stdin with their generation, and has no say without them", async () => {
    const value = fixture();
    await value.runtime.ensureSession(ensureInput);
    const builder = { args: vi.fn().mockReturnThis(), timeout: vi.fn().mockReturnThis(), stdinPipe: vi.fn().mockReturnThis() };
    value.sandbox.execStreamWith.mockImplementationOnce(async (_command, configure) => {
      (configure as (input: typeof builder) => unknown)(builder);
      return value.secretHelper;
    });
    const password = "synthetic-proxy-password";
    const proxy = { active: true, available: true, country: "KZ", domainHints: [".kz"], host: "proxy.example.com", id: "proxy-1", login: "synthetic-login",
      name: "KZ1", owner: "personal" as const, password, port: 1080, protocol: "socks5" as const };
    const sync = value.runtime.syncPersonalSecrets.bind(value.runtime);
    await sync({ ...sessionInput, modelRunId: callInput.modelRunId, proxyPlan: { generation: 7, proxies: [proxy] }, secrets: [] });
    expect(JSON.stringify(builder.args.mock.calls)).not.toContain(password);
    const installed = JSON.parse(Buffer.concat(value.secretPipe.write.mock.calls.map(([bytes]) => bytes)).toString()) as
      { environment: unknown; guide: string; proxyPlan: unknown; secrets: unknown[] };
    expect(installed.proxyPlan).toEqual({ generation: 7, proxies: [proxy] });
    expect(installed.secrets).toEqual([]);
    expect(JSON.stringify(installed.environment)).not.toContain(password);
    expect(installed.guide).not.toContain(password);

    value.secretPipe.write.mockClear();
    await sync({ ...sessionInput, modelRunId: "next_run", secrets: [] });
    expect(JSON.parse(Buffer.concat(value.secretPipe.write.mock.calls.map(([bytes]) => bytes)).toString())).not.toHaveProperty("proxyPlan");

    await expect(sync({ ...sessionInput, modelRunId: "bad_run", proxyPlan: { generation: 7, proxies: [{ ...proxy, port: 0 }] }, secrets: [] }))
      .rejects.toMatchObject({ code: "workspace_secrets_prepare_failed" });
  });

  it("delivers a text secret named like a variable to every command under that name, and lists it in the guide", async () => {
    const value = fixture();
    await value.runtime.ensureSession(ensureInput);
    const token = "synthetic-demo-token-0123456789";
    await value.runtime.syncPersonalSecrets({ ...sessionInput, modelRunId: callInput.modelRunId, secrets: [
      { id: randomUUID(), versionId: randomUUID(), name: "DEMO_API_TOKEN", description: "", value: { kind: "text", text: token } },
      { id: randomUUID(), versionId: randomUUID(), name: "Notes", description: "", value: { kind: "text", text: "synthetic note" } }
    ] });
    const bundle = JSON.parse(Buffer.concat(value.secretPipe.write.mock.calls.map(([bytes]) => bytes)).toString()) as { environment: unknown; guide: string };
    expect(bundle.environment).toEqual({ DEMO_API_TOKEN: token });
    expect(bundle.guide).toContain("Text secret in an environment variable (the value is already in command environments): `DEMO_API_TOKEN`");
    expect(bundle.guide).not.toContain(token);
    sdk.callTool.mockResolvedValue({ content: [{ type: "text", text: JSON.stringify({ ok: true, data: { execSessionId: "synthetic_exec" } }) }] });
    for (const originalName of ["sandbox_shell", "sandbox_exec", "sandbox_exec_start"] as const) {
      await value.runtime.callBoundTool({ ...callInput, originalName, arguments: { command: "env" } });
      expect(sdk.callTool.mock.calls.at(-1)![0].arguments.env).toEqual({ UV_CACHE_DIR: WORKSPACE_UV_CACHE_DIRECTORY, DEMO_API_TOKEN: token });
    }
  });

  it("keeps the browser agent identity per command and out of the saved environment", async () => {
    const value = fixture();
    await value.runtime.ensureSession(ensureInput);
    const agent = { kind: "subagent" as const, name: "shop-amazon", threadId: "thread-7" };
    const runEnvironment = { AIQSA_BROWSER_LOCALE: "es-ES", AIQSA_BROWSER_TIMEZONE: "UTC" };
    await value.runtime.syncPersonalSecrets({ ...sessionInput, modelRunId: callInput.modelRunId, agent, runEnvironment, secrets: [] });
    const bundle = JSON.parse(Buffer.concat(value.secretPipe.write.mock.calls.map(([bytes]) => bytes)).toString()) as { environment: Record<string, string> };
    expect(bundle.environment).toEqual(runEnvironment);
    sdk.callTool.mockResolvedValue({ content: [{ type: "text", text: JSON.stringify({ ok: true, data: {} }) }] });
    await value.runtime.callBoundTool({ ...callInput, originalName: "sandbox_shell", agent, arguments: { command: "env" } });
    expect(sdk.callTool.mock.lastCall?.[0].arguments.env).toMatchObject({ AIQSA_AGENT_ID: "thread-7", AIQSA_AGENT_NAME: "shop-amazon" });
    // Each command starts inside its agent's cgroup, whatever environment its descendants later choose.
    expect(sdk.callTool.mock.lastCall?.[0].arguments.command).toMatch(/aiqsa-agent-thread-7\/cgroup\.procs[^]*\nenv$/u);
    await value.runtime.callBoundTool({ ...callInput, modelRunToolCallId: "exec_call", originalName: "sandbox_exec", agent,
      arguments: { args: ["-l"], command: "ls" } });
    expect(sdk.callTool.mock.lastCall?.[0].arguments).toMatchObject({ command: "/bin/sh",
      args: expect.arrayContaining(["aiqsa-agent", "ls", "-l"]) });
    await value.runtime.callBoundTool({ ...callInput, modelRunToolCallId: "main_call", originalName: "sandbox_shell", arguments: { command: "env" } });
    expect(sdk.callTool.mock.lastCall?.[0].arguments.env).not.toHaveProperty("AIQSA_AGENT_ID");
    // A command without an agent runs in the unattributed group, which keeps every agent's stop unproven.
    expect(sdk.callTool.mock.lastCall?.[0].arguments.command).toContain("aiqsa-agent-_unattributed/cgroup.procs");
  });

  it("stages a secret saved before the browser's names were reserved, without letting its reserved entries reach commands", async () => {
    const value = fixture();
    await value.runtime.ensureSession(ensureInput);
    // A revision as it was stored: the settings would refuse this name today, staging must not.
    const legacy = parseWorkspaceSecretValue({ kind: "env", entries: [
      { name: "AIQSA_BROWSER_LOCALE", value: "de-DE" }, { name: "AIQSA_BROWSER_SESSIONS_DIR", value: "/workspace/project" },
      { name: "SHOP_TOKEN", value: "synthetic-shop-token" }] }, "stored");
    const run = { AIQSA_BROWSER_LOCALE: "es-ES", AIQSA_BROWSER_TIMEZONE: "CET" };
    await value.runtime.syncPersonalSecrets({ ...sessionInput, modelRunId: callInput.modelRunId, runEnvironment: run, secrets: [
      { id: randomUUID(), versionId: randomUUID(), name: "Legacy shop", description: "", value: legacy }
    ] });
    const bundle = JSON.parse(Buffer.concat(value.secretPipe.write.mock.calls.map(([bytes]) => bytes)).toString()) as { environment: unknown; guide: string };
    expect(bundle.environment).toEqual({ SHOP_TOKEN: "synthetic-shop-token", ...run });
    expect(bundle.guide).toContain("Not in command environments (names reserved for the Workspace browser; rename them in Settings → Secrets):\n" +
      "- `AIQSA_BROWSER_LOCALE`\n- `AIQSA_BROWSER_SESSIONS_DIR`");
    sdk.callTool.mockResolvedValue({ content: [{ type: "text", text: JSON.stringify({ ok: true, data: { execSessionId: "synthetic_exec" } }) }] });
    await value.runtime.callBoundTool({ ...callInput, originalName: "sandbox_shell", arguments: { command: "env" } });
    expect(sdk.callTool.mock.calls.at(-1)![0].arguments.env).toEqual({ UV_CACHE_DIR: WORKSPACE_UV_CACHE_DIRECTORY, SHOP_TOKEN: "synthetic-shop-token", ...run });
  });

  it("adds the run's code bearer over saved env, and each command's own invocation id over requested env", async () => {
    const value = fixture();
    await value.runtime.ensureSession(ensureInput);
    const run = { AIQSA_GATEWAY_URL: "http://host.microsandbox.internal:4311", AIQSA_RUN_TOKEN: "r".repeat(43) };
    await value.runtime.syncPersonalSecrets({ ...sessionInput, modelRunId: callInput.modelRunId, runEnvironment: run, secrets: [{
      id: randomUUID(), versionId: randomUUID(), name: "Shadow", description: "Synthetic fixture",
      value: { kind: "env", entries: [{ name: "AIQSA_RUN_TOKEN", value: "saved-value-must-not-win" }] }
    }] });
    expect(JSON.parse(Buffer.concat(value.secretPipe.write.mock.calls.map(([bytes]) => bytes)).toString()))
      .toMatchObject({ environment: run });
    sdk.callTool.mockResolvedValue({ content: [{ type: "text", text: JSON.stringify({ ok: true, data: { execSessionId: "synthetic_exec" } }) }] });
    const invocationId = "f".repeat(32);
    for (const originalName of ["sandbox_shell", "sandbox_exec", "sandbox_exec_start"] as const) {
      await value.runtime.callBoundTool({ ...callInput, invocationId, originalName,
        arguments: { command: "env", env: { AIQSA_INVOCATION_ID: "spoofed" } } });
      expect(sdk.callTool.mock.calls.at(-1)![0].arguments.env).toEqual({ UV_CACHE_DIR: WORKSPACE_UV_CACHE_DIRECTORY, ...run, AIQSA_INVOCATION_ID: invocationId });
    }
    // The id never enters another command or the shared environment file.
    await value.runtime.callBoundTool({ ...callInput, originalName: "sandbox_shell", arguments: { command: "env" } });
    expect(sdk.callTool.mock.calls.at(-1)![0].arguments.env).toEqual({ UV_CACHE_DIR: WORKSPACE_UV_CACHE_DIRECTORY, ...run });
    await expect(value.runtime.callBoundTool({ ...callInput, invocationId: "../escape", originalName: "sandbox_shell",
      arguments: { command: "env" } })).rejects.toMatchObject({ code: "workspace_runtime_incompatible" });
    // Only AIQSA sets the browser's names: a command's own env never reaches the guest with one.
    const dispatched = sdk.callTool.mock.calls.length;
    for (const originalName of ["sandbox_shell", "sandbox_exec", "sandbox_exec_start"] as const) {
      await expect(value.runtime.callBoundTool({ ...callInput, originalName,
        arguments: { command: "env", env: { AIQSA_BROWSER_TIMEZONE: "UTC" } } })).rejects.toMatchObject({ code: "workspace_runtime_incompatible" });
    }
    expect(sdk.callTool.mock.calls.length).toBe(dispatched);
    await expect(value.runtime.syncPersonalSecrets({ ...sessionInput, modelRunId: "foreign", secrets: [],
      runEnvironment: { ...run, AIQSA_GATEWAY_URL: "https://attacker.example" } })).rejects.toMatchObject({ code: "workspace_secrets_prepare_failed" });
  });

  it("recovers managed env after receiver restart and fails preparation without dispatching a model command", async () => {
    const value = fixture();
    const environment = JSON.stringify({ RECOVERED_TOKEN: "synthetic-recovered" });
    value.sandbox.execWith.mockResolvedValueOnce({ success: true, stdout: () => environment, stdoutBytes: () => Buffer.from(environment) });
    const restarted = new MicrosandboxWorkspaceRuntime(config);
    await restarted.callBoundTool(callInput);
    expect(sdk.callTool).toHaveBeenLastCalledWith(expect.objectContaining({ arguments: expect.objectContaining({ env: { UV_CACHE_DIR: WORKSPACE_UV_CACHE_DIRECTORY, RECOVERED_TOKEN: "synthetic-recovered" } }) }), undefined, expect.anything());
    sdk.callTool.mockClear();
    value.sandbox.execWith.mockResolvedValue(guestRead(WORKSPACE_SECRET_ENV_EXIT.missing));
    value.secretHelper.wait.mockResolvedValue({ code: 1 });
    await expect(restarted.syncPersonalSecrets({ ...sessionInput, modelRunId: "next", secrets: [] })).rejects.toMatchObject({ code: "workspace_secrets_prepare_failed" });
    await expect(restarted.callBoundTool({ ...callInput, modelRunId: "next" })).rejects.toMatchObject({ code: "workspace_secret_env_missing" });
    expect(sdk.callTool).not.toHaveBeenCalled();
  });

  describe("reading a run's saved environment back", () => {
    const restartedRunner = () => { const value = fixture(); return { ...value, runtime: new MicrosandboxWorkspaceRuntime(config) }; };

    it.each([
      [WORKSPACE_SECRET_ENV_EXIT.missing, "workspace_secret_env_missing"],
      [WORKSPACE_SECRET_ENV_EXIT.unreadable, "workspace_secret_env_unreadable"]
    ] as const)("names guest exit %i as %s and reads no further, since the guest's answer will not change", async (status, code) => {
      const value = restartedRunner();
      value.sandbox.execWith.mockResolvedValue(guestRead(status));
      await expect(value.runtime.callBoundTool(callInput)).rejects.toMatchObject({ code });
      expect(value.sandbox.execWith).toHaveBeenCalledOnce();
      expect(sdk.callTool).not.toHaveBeenCalled();
    });

    it.each([
      ["output over the bound", { ...guestRead(0, "{}"), stdoutBytes: () => Buffer.alloc(4 * 1024 * 1024) }, "workspace_secret_env_output_limit"],
      ["values over the bound", guestRead(0, JSON.stringify({ TOKEN: "x".repeat(WORKSPACE_SECRET_ENV_MAX_BYTES + WORKSPACE_RUN_ENVIRONMENT_MAX_BYTES) })), "workspace_secret_env_output_limit"],
      ["output that is not JSON", guestRead(0, "{\"TOKEN\": PRIVATE_VALUE_CANARY"), "workspace_secret_env_invalid"],
      ["an invalid name", guestRead(0, JSON.stringify({ "PRIVATE NAME": "value" })), "workspace_secret_env_invalid"],
      ["a value that is no string", guestRead(0, JSON.stringify({ TOKEN: 1 })), "workspace_secret_env_invalid"],
      ["a value with a NUL", guestRead(0, JSON.stringify({ TOKEN: "a\0b" })), "workspace_secret_env_invalid"],
      ["a list", guestRead(0, "[]"), "workspace_secret_env_invalid"]
    ])("names %s and dispatches nothing", async (_name, output, code) => {
      const value = restartedRunner();
      value.sandbox.execWith.mockResolvedValue(output);
      const failure = await value.runtime.callBoundTool(callInput).catch((error: unknown) => error as WorkspaceRuntimeError);
      expect(failure).toMatchObject({ code, message: code });
      expect(value.sandbox.execWith).toHaveBeenCalledOnce();
      expect(sdk.callTool).not.toHaveBeenCalled();
    });

    it("reads again after a transient failure, and the command runs once with the values", async () => {
      const value = restartedRunner();
      const environment = JSON.stringify({ RECOVERED_TOKEN: "synthetic-recovered" });
      value.sandbox.execWith.mockRejectedValueOnce(new Error("PRIVATE_EXEC_CANARY")).mockResolvedValueOnce(guestRead(1)).mockResolvedValueOnce(guestRead(0, environment));
      await expect(value.runtime.callBoundTool(callInput)).resolves.toMatchObject({ status: "complete" });
      expect(value.sandbox.execWith).toHaveBeenCalledTimes(3);
      expect(sdk.callTool).toHaveBeenCalledOnce();
      expect(sdk.callTool.mock.calls[0]![0].arguments.env).toMatchObject({ RECOVERED_TOKEN: "synthetic-recovered" });
      await value.runtime.callBoundTool({ ...callInput, modelRunToolCallId: "call_next" });
      expect(value.sandbox.execWith).toHaveBeenCalledTimes(3);
    });

    it.each([
      ["an exec that cannot start", new Error("PRIVATE_EXEC_CANARY"), "workspace_secret_env_read_failed"],
      ["the SDK's exec timeout", Object.assign(new Error("PRIVATE_EXEC_CANARY"), { code: "execTimeout" }), "workspace_secret_env_read_timeout"]
    ])("gives up on %s after a few bounded reads", async (_name, error, code) => {
      const value = restartedRunner();
      value.sandbox.execWith.mockRejectedValue(error);
      await expect(value.runtime.callBoundTool(callInput)).rejects.toMatchObject({ code, message: code });
      expect(value.sandbox.execWith).toHaveBeenCalledTimes(3);
      expect(sdk.callTool).not.toHaveBeenCalled();
    });

    it("bounds a read whose native promise never settles", async () => {
      const value = restartedRunner();
      const deadline = new AbortController();
      vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
      value.sandbox.execWith.mockImplementation(() => new Promise(() => undefined));
      const failed = value.runtime.callBoundTool(callInput);
      await vi.waitFor(() => expect(value.sandbox.execWith).toHaveBeenCalledOnce());
      deadline.abort();
      await expect(failed).rejects.toMatchObject({ code: "workspace_secret_env_read_timeout" });
      expect(sdk.callTool).not.toHaveBeenCalled();
    });

    it("leaves a cancelled read cancelled, without another read", async () => {
      const value = restartedRunner();
      const controller = new AbortController();
      value.sandbox.execWith.mockImplementation(() => new Promise(() => undefined));
      const failed = value.runtime.callBoundTool({ ...callInput, signal: controller.signal });
      await vi.waitFor(() => expect(value.sandbox.execWith).toHaveBeenCalledOnce());
      controller.abort();
      await expect(failed).rejects.toMatchObject({ code: "workspace_tool_cancelled" });
      expect(value.sandbox.execWith).toHaveBeenCalledOnce();
    });

    it("records each cause by its code alone, never a name or a value of the environment", async () => {
      const value = restartedRunner();
      const records: string[] = [];
      vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { records.push(String(chunk)); return true; });
      value.sandbox.execWith.mockResolvedValueOnce(guestRead(0, "{\"PRIVATE_NAME_CANARY\": PRIVATE_VALUE_CANARY"))
        .mockRejectedValueOnce(new Error("PRIVATE_EXEC_CANARY")).mockResolvedValueOnce(guestRead(0, JSON.stringify({ PRIVATE_NAME_CANARY: "PRIVATE_VALUE_CANARY" })));
      await value.runtime.callBoundTool(callInput).catch(() => undefined);
      await value.runtime.callBoundTool({ ...callInput, modelRunToolCallId: "call_next" });
      const log = records.join("");
      expect(log).toContain("workspace_secret_env_invalid");
      expect(log).toContain("workspace_secret_env_read_failed");
      expect(log).not.toMatch(/PRIVATE_/u);
    });
  });

  it("pipes an exact 8 MiB browser state in sequential bounded chunks before installing it", async () => {
    const value = fixture();
    await value.runtime.ensureSession(ensureInput);
    const secret = acceptedBrowserState();
    const builder = { args: vi.fn().mockReturnThis(), timeout: vi.fn().mockReturnThis(), stdinPipe: vi.fn().mockReturnThis() };
    value.sandbox.execStreamWith.mockImplementationOnce(async (_command, configure) => {
      (configure as (input: typeof builder) => unknown)(builder);
      return value.secretHelper;
    });
    let writing = false;
    value.secretPipe.write.mockImplementation(async bytes => {
      expect(writing).toBe(false);
      expect(bytes.byteLength).toBeGreaterThan(0);
      expect(bytes.byteLength).toBeLessThanOrEqual(1024 * 1024);
      writing = true;
      await Promise.resolve();
      writing = false;
    });
    value.secretHelper.wait.mockImplementation(async () => {
      expect(value.secretPipe.close).toHaveBeenCalledOnce();
      return { code: 0 };
    });
    await value.runtime.syncPersonalSecrets({ ...sessionInput, modelRunId: "browser-run", secrets: [secret] });
    const bytes = Buffer.concat(value.secretPipe.write.mock.calls.map(([chunk]) => chunk));
    expect(value.secretPipe.write.mock.calls.length).toBeGreaterThan(8);
    expect(JSON.parse(bytes.toString())).toMatchObject({ runId: "browser-run", secrets: [secret] });
    expect(JSON.stringify(builder.args.mock.calls)).not.toContain(secret.value.base64.slice(0, 128));
    expect(value.fs.writeStream).not.toHaveBeenCalled();
    expect(value.secretHelper.kill).not.toHaveBeenCalled();
    expect(value.secretPipe[Symbol.asyncDispose]).toHaveBeenCalledOnce();
    expect(value.secretHelper[Symbol.asyncDispose]).toHaveBeenCalledOnce();
  });

  it("rejects an over-limit browser state before starting private byte delivery", async () => {
    const value = fixture();
    await value.runtime.ensureSession(ensureInput);
    value.sandbox.execStreamWith.mockClear();
    await expect(value.runtime.syncPersonalSecrets({ ...sessionInput, modelRunId: "oversized", secrets: [
      acceptedBrowserState(WORKSPACE_BROWSER_SESSION_MAX_BYTES + 1)
    ] })).rejects.toMatchObject({ code: "workspace_secrets_prepare_failed" });
    expect(value.sandbox.execStreamWith).not.toHaveBeenCalled();
    expect(value.secretPipe.write).not.toHaveBeenCalled();
  });

  it("kills the installer and disposes its private pipe after a partial transfer fails", async () => {
    const value = fixture();
    value.secretPipe.write.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("private_transfer_failure"));
    await expect(value.runtime.syncPersonalSecrets({ ...sessionInput, modelRunId: "failed", secrets: [
      acceptedBrowserState()
    ] })).rejects.toMatchObject({ code: "workspace_secrets_prepare_failed" });
    expect(value.secretPipe.write).toHaveBeenCalledTimes(2);
    expect(value.secretPipe.close).not.toHaveBeenCalled();
    expect(value.secretHelper.wait).not.toHaveBeenCalled();
    expect(value.secretHelper.kill).toHaveBeenCalledOnce();
    expect(value.secretPipe[Symbol.asyncDispose]).toHaveBeenCalledOnce();
    expect(value.secretHelper[Symbol.asyncDispose]).toHaveBeenCalledOnce();
    expect(sdk.callTool).not.toHaveBeenCalled();
  });

  it.each([true, false])("falls back to guest fencing when the failed installer cannot be killed (stopped=%s)", async stopped => {
    const value = fixture();
    value.secretPipe.write.mockRejectedValueOnce(new Error("private_transfer_failure"));
    value.secretHelper.kill.mockRejectedValueOnce(new Error("kill_failed"));
    if (!stopped) value.sandbox.stopWithTimeout.mockRejectedValueOnce(new Error("stop_failed"));
    await expect(value.runtime.syncPersonalSecrets({ ...sessionInput, modelRunId: "failed", secrets: [] })).rejects.toMatchObject({
      code: stopped ? "workspace_secrets_prepare_failed" : "workspace_execution_cleanup_failed"
    });
    expect(value.sandbox.stopWithTimeout).toHaveBeenCalledOnce();
    expect(value.secretPipe[Symbol.asyncDispose]).toHaveBeenCalledOnce();
    expect(value.secretHelper[Symbol.asyncDispose]).toHaveBeenCalledOnce();
  });

  it("stops the exact guest on cancellation before another secret chunk or EOF is sent", async () => {
    const value = fixture();
    const controller = new AbortController();
    value.secretPipe.write.mockImplementationOnce(async () => { controller.abort(); });
    await expect(value.runtime.syncPersonalSecrets({ ...sessionInput, modelRunId: "cancelled", signal: controller.signal,
      secrets: [acceptedBrowserState()] })).rejects.toMatchObject({ code: "workspace_tool_cancelled" });
    expect(value.sandbox.stopWithTimeout).toHaveBeenCalledOnce();
    expect(value.secretPipe.write).toHaveBeenCalledOnce();
    expect(value.secretPipe.close).not.toHaveBeenCalled();
    expect(value.secretHelper.kill).toHaveBeenCalledOnce();
    expect(value.secretPipe[Symbol.asyncDispose]).toHaveBeenCalledOnce();
    expect(value.secretHelper[Symbol.asyncDispose]).toHaveBeenCalledOnce();
  });

  it("retains failed guest fencing as a cleanup failure when a secret transfer is cancelled", async () => {
    const value = fixture();
    const controller = new AbortController();
    value.secretPipe.write.mockImplementationOnce(async () => { controller.abort(); });
    value.sandbox.stopWithTimeout.mockRejectedValueOnce(new Error("cannot_prove_stopped"));
    await expect(value.runtime.syncPersonalSecrets({ ...sessionInput, modelRunId: "cancelled", signal: controller.signal,
      secrets: [] })).rejects.toMatchObject({ code: "workspace_execution_cleanup_failed" });
    expect(value.secretPipe.close).not.toHaveBeenCalled();
  });

  it("runs the fixed uv cache helper only when asked, after delivery, with a bounded timeout", async () => {
    const value = fixture();
    await value.runtime.ensureSession(ensureInput);
    const cacheCalls = () => value.sandbox.execWith.mock.calls.filter(([command]) => command === "/bin/sh");
    await value.runtime.syncPersonalSecrets({ ...sessionInput, modelRunId: "interactive", secrets: [] });
    expect(cacheCalls()).toHaveLength(0);
    const builder = { args: vi.fn().mockReturnThis(), timeout: vi.fn().mockReturnThis() };
    value.sandbox.execWith.mockImplementationOnce(async (_command, configure) => {
      (configure as (input: typeof builder) => unknown)(builder);
      return { success: true, stdout: () => "pruned\n", stdoutBytes: () => Buffer.from("pruned\n") };
    });
    const lines: string[] = [];
    const writer = vi.spyOn(process.stdout, "write").mockImplementation(line => { lines.push(String(line)); return true; });
    try {
      await value.runtime.syncPersonalSecrets({ ...sessionInput, modelRunId: "scheduled", secrets: [], boundUvCache: true });
    } finally { writer.mockRestore(); }
    expect(cacheCalls()).toHaveLength(1);
    expect(builder.args).toHaveBeenCalledWith(["-c", BOUND_WORKSPACE_UV_CACHE]);
    expect(builder.timeout).toHaveBeenCalledWith(WORKSPACE_UV_CACHE_BOUND_TIMEOUT_MS);
    expect(vi.mocked(value.sandbox.execWith).mock.invocationCallOrder.at(-1)).toBeGreaterThan(value.secretHelper.wait.mock.invocationCallOrder.at(-1)!);
    const records = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records).toContainEqual(expect.objectContaining({ event: "runtime_lifecycle", subsystem: "workspace", stage: "cleanup",
      outcome: "completed", code: "workspace_uv_cache_pruned" }));
    expect(sdk.callTool).not.toHaveBeenCalled();
  });

  it.each(["rejected", "nonzero", "garbled", "within"] as const)("never fails delivery when the uv cache helper does not prune (%s)", async (mode) => {
    const value = fixture();
    await value.runtime.ensureSession(ensureInput);
    value.sandbox.execWith.mockImplementationOnce(async () => {
      if (mode === "rejected") throw new Error("PRIVATE_CACHE_CANARY");
      const stdout = mode === "within" ? "within\n" : "PRIVATE_CACHE_CANARY";
      return { success: mode !== "nonzero", stdout: () => stdout, stdoutBytes: () => Buffer.from(stdout) };
    });
    const lines: string[] = [];
    const writer = vi.spyOn(process.stdout, "write").mockImplementation(line => { lines.push(String(line)); return true; });
    try {
      await value.runtime.syncPersonalSecrets({ ...sessionInput, modelRunId: "scheduled", secrets: [], boundUvCache: true });
    } finally { writer.mockRestore(); }
    const codes = lines.map((line) => (JSON.parse(line) as Record<string, unknown>).code);
    if (mode === "within") expect(codes).not.toContain("workspace_uv_cache_prune_failed");
    else expect(lines.map((line) => JSON.parse(line) as Record<string, unknown>)).toContainEqual(expect.objectContaining({
      event: "runtime_lifecycle", stage: "cleanup", outcome: "degraded", action: "skip", code: "workspace_uv_cache_prune_failed" }));
    expect(lines.join("\n")).not.toContain("PRIVATE_CACHE_CANARY");
    // The delivered environment survives: the next command still carries it.
    await value.runtime.callBoundTool({ ...callInput, modelRunId: "scheduled" });
    expect(sdk.callTool).toHaveBeenCalledOnce();
    expect(value.sandbox.stopWithTimeout).not.toHaveBeenCalled();
  });

  it("reads labelled inventory pages without connecting, touching or starting stopped environments", async () => {
    const value = fixture();
    const list = { cursor: vi.fn().mockReturnThis(), label: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis() };
    const touch = vi.fn();
    sdk.listWith.mockImplementationOnce(async (configure) => {
      expect(configure(list)).toBe(list);
      return { nextCursor: "next-fixture", sandboxes: [
        { ...value.handle, status: "stopped", touch },
        { ...value.handle, id: "second-runtime", name: "second-name", status: "running", touch }
      ] };
    });
    expect(await value.runtime.listSessions({ cursor: "first-fixture" })).toEqual({
      entries: [
        { runtimeSandboxId, sandboxName, state: "stopped" },
        { runtimeSandboxId: "second-runtime", sandboxName: "second-name", state: "running" }
      ], nextCursor: "next-fixture"
    });
    expect(list.label).toHaveBeenCalledWith("aiqsa.workspace", "true");
    expect(list.limit).toHaveBeenCalledWith(100);
    expect(list.cursor).toHaveBeenCalledWith("first-fixture");
    expect(touch).not.toHaveBeenCalled();
    expect(sdk.get).not.toHaveBeenCalled();
    expect(sdk.builder).not.toHaveBeenCalled();
    expect(value.handle.connectOrStart).not.toHaveBeenCalled();
    expect(value.handle.stopWithTimeout).not.toHaveBeenCalled();
    expect(value.sandbox.exec).not.toHaveBeenCalled();
    const controller = new AbortController();
    controller.abort();
    await expect(value.runtime.listSessions({ signal: controller.signal })).rejects.toMatchObject({ code: "workspace_tool_cancelled" });
    expect(sdk.listWith).toHaveBeenCalledTimes(1);
  });

  it("removes private output captures after a restart discovers the guest disk is gone", async () => {
    const value = fixture();
    const root = await mkdtemp(join(tmpdir(), "aiqsa-micro-capture-test-"));
    try {
      const runtime = new MicrosandboxWorkspaceRuntime(config, root);
      await runtime.ensureSession(ensureInput);
      value.files.set("/workspace/output/fixture/report.txt", new TextEncoder().encode("original"));
      const outputs = await runtime.collectOutputs({ ...sessionInput, modelRunId: "fixture",
        outputDirectory: "/workspace/output/fixture", capture: { create: true, id: "a".repeat(32) } });
      await outputs[0]!.body.cancel();
      value.setState("missing");
      const restarted = new MicrosandboxWorkspaceRuntime(config, root);
      await expect(restarted.collectOutputs({ ...sessionInput, modelRunId: "fixture",
        outputDirectory: "/workspace/output/fixture", capture: { create: false, id: "a".repeat(32) } }))
        .rejects.toMatchObject({ code: "workspace_session_lost" });
      await restarted.removeSession({ sessionId, runtimeSandboxId: null });
      expect(await readdir(root)).toEqual([]);
      expect(value.builder.connectOrCreate).not.toHaveBeenCalled();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each(["complete", "lease_broken", "invalid_pid", "unsupported", "exit_failure", "corrupt_stream"])(
    "seals selected bytes only after fenced FD streaming and the helper's final receipt: %s", async outcome => {
      const value = fixture();
      const root = await mkdtemp(join(tmpdir(), "aiqsa-micro-selected-test-")); skillDirectories.push(root);
      const runtime = new MicrosandboxWorkspaceRuntime(config, root);
      await runtime.ensureSession(ensureInput);
      const original = Buffer.from("synthetic immutable bytes");
      const checksum = createHash("sha256").update(original).digest("hex");
      value.files.set("/proc/42/fd/7", outcome === "corrupt_stream" ? Buffer.from("different mutable bytes!!") : original);
      const events: unknown[] = [{ kind: "started", pid: 42 }, { kind: "stdout", data: Buffer.from(JSON.stringify(
        outcome === "unsupported" ? { error: "unsupported" } : {
          pid: outcome === "invalid_pid" ? 43 : 42, files: [{ fd: 7, checksum, byteSize: original.length }]
        }
      ) + "\n") }];
      const write = vi.fn(async (data: Uint8Array | string) => {
        if (data === "finish\n") events.push({ kind: "stdout", data: Buffer.from(JSON.stringify(
          outcome === "lease_broken" ? { error: "source_busy" } : { complete: true }
        ) + "\n") });
      });
      const helper = { recv: vi.fn(async () => events.shift() ?? null), kill: vi.fn(async () => undefined),
        takeStdin: vi.fn(async () => ({ write, async [Symbol.asyncDispose]() {} })),
        wait: vi.fn(async () => ({ code: outcome === "exit_failure" ? 65 : 0 })), async [Symbol.asyncDispose]() {} };
      const execStreamWith = vi.fn(async () => helper);
      Object.assign(value.sandbox, { execStreamWith });
      const operation = { generation: 1, owner: "run:producer" };
      const request = { ...sessionInput, modelRunId: "fixture", outputDirectory: "/workspace/output/fixture",
        capture: { create: true, id: "d".repeat(32) }, operation,
        selection: { files: [{ root: "project" as const, relativePath: "report.txt" }], producerOperation: operation } };
      if (outcome === "complete") {
        const outputs = await runtime.collectOutputs(request);
        expect(await new Response(outputs[0]!.body).text()).toBe(original.toString());
        expect(value.fs.readStream).toHaveBeenLastCalledWith("/proc/42/fd/7");
        const sent = write.mock.calls[0]![0];
        expect(JSON.parse(typeof sent === "string" ? sent : Buffer.from(sent).toString())).toMatchObject({ paths: ["/workspace/project/report.txt"] });
        expect(write).toHaveBeenLastCalledWith("finish\n");
        expect(helper.kill).not.toHaveBeenCalled();
        value.files.clear(); value.setState("missing");
        const gets = sdk.get.mock.calls.length;
        const recovered = await new MicrosandboxWorkspaceRuntime(config, root).collectOutputs({ ...request,
          capture: { ...request.capture, create: false }, operation: { generation: 2, owner: "run:recovery" } });
        expect(await new Response(recovered[0]!.body).text()).toBe(original.toString());
        expect(sdk.get).toHaveBeenCalledTimes(gets);
      } else {
        await expect(runtime.collectOutputs(request)).rejects.toMatchObject({ code: outcome === "unsupported" ? "workspace_capture_unsupported"
          : outcome === "lease_broken" ? "workspace_capture_source_busy" : "workspace_output_export_failed" });
        await expect(runtime.collectOutputs({ ...request, capture: { ...request.capture, create: false } })).rejects.toMatchObject({ code: "workspace_output_export_failed" });
        expect(helper.kill).toHaveBeenCalled();
      }
      expect(execStreamWith).toHaveBeenCalledOnce();
      expect(sdk.callTool).not.toHaveBeenCalled();
      expect(value.handle.stopWithTimeout).not.toHaveBeenCalled();
    }
  );

  it("aborts a pending selected helper without committing bytes or replaying it", async () => {
    const value = fixture();
    const root = await mkdtemp(join(tmpdir(), "aiqsa-micro-selected-stop-")); skillDirectories.push(root);
    const runtime = new MicrosandboxWorkspaceRuntime(config, root);
    await runtime.ensureSession(ensureInput);
    let reading!: () => void;
    const started = new Promise<void>(resolve => { reading = resolve; });
    const helper = { recv: async () => { reading(); return new Promise<never>(() => undefined); },
      kill: vi.fn(async () => undefined),
      takeStdin: async () => ({ write: async () => {}, async [Symbol.asyncDispose]() {} }),
      async [Symbol.asyncDispose]() {} };
    const execute = vi.fn(async () => helper);
    Object.assign(value.sandbox, { execStreamWith: execute });
    const controller = new AbortController(), operation = { generation: 1, owner: "run:producer" };
    const request = { ...sessionInput, modelRunId: "fixture", outputDirectory: "/workspace/output/fixture",
      capture: { create: true, id: "f".repeat(32) }, operation, signal: controller.signal,
      selection: { files: [{ root: "project" as const, relativePath: "report.txt" }], producerOperation: operation } };
    const pending = expect(runtime.collectOutputs(request)).rejects.toMatchObject({ code: "workspace_tool_cancelled" });
    await started;
    controller.abort();
    await pending;
    expect(helper.kill).toHaveBeenCalled();
    await expect(runtime.collectOutputs({ ...request, signal: undefined, capture: { ...request.capture, create: false } }))
      .rejects.toMatchObject({ code: "workspace_output_export_failed" });
    expect(execute).toHaveBeenCalledOnce();
    expect(value.handle.stopWithTimeout).not.toHaveBeenCalled();
  });

  it("touches only a running guest of the session, and never starts or resumes one", async () => {
    const value = fixture();
    await value.runtime.touchSession({ sessionId: ensureInput.sessionId });
    expect(value.handle.touch).toHaveBeenCalledOnce();
    // A guest the idle stop or a retirement stopped meanwhile stays stopped.
    value.setState("stopped");
    await value.runtime.touchSession({ sessionId: ensureInput.sessionId });
    value.setState("missing");
    await value.runtime.touchSession({ sessionId: ensureInput.sessionId });
    expect(value.handle.touch).toHaveBeenCalledOnce();
    expect(value.handle.connectOrStart).not.toHaveBeenCalled();
    expect(value.builder.connectOrCreate).not.toHaveBeenCalled();
    // A guest that stops between the look and the touch is no failure either.
    value.setState("running");
    value.handle.touch.mockRejectedValueOnce(new SandboxNotRunningError(sandboxName));
    await expect(value.runtime.touchSession({ sessionId: ensureInput.sessionId })).resolves.toBeUndefined();
  });

  it("opens one live channel for streamers that start at once, so each keeps the process that holds it", async () => {
    const value = fixture();
    await value.runtime.ensureSession(ensureInput);
    await value.runtime.callBoundTool(callInput);
    const transports = sdk.transports.length;
    let started = 0;
    sdk.callTool.mockImplementation(async () => ({ content: [{ type: "text", text: JSON.stringify({ ok: true, data: { execSessionId: `live_${started += 1}` } }) }] }));
    const live = { ...sessionInput, action: "start" as const, modelRunId: "run_fixture", stdin: "{}\n" };
    await Promise.all([value.runtime.browserLive(live), value.runtime.browserLive({ ...live, modelRunId: "run_other" })]);
    expect(sdk.transports.length).toBe(transports + 1);
  });

  it("runs the live browser streamer on its own MCP connection, for its own run only, and never starts a guest", async () => {
    const value = fixture();
    const live = { ...sessionInput, modelRunId: "run_fixture" };
    // A guest this runner does not hold is never started for a view.
    await expect(value.runtime.browserLive({ ...live, action: "start", stdin: "" })).rejects.toMatchObject({ code: "workspace_session_lost" });
    expect(value.handle.connectOrStart).not.toHaveBeenCalled();
    await value.runtime.ensureSession(ensureInput);
    await value.runtime.callBoundTool(callInput);
    const transports = sdk.transports.length;
    const envelope = (data: unknown) => ({ content: [{ type: "text", text: JSON.stringify({ ok: true, data }, null, 2) }] });
    sdk.callTool.mockImplementation(async (params: { arguments: Record<string, unknown>; name: string }) => {
      if (params.name === "sandbox_exec_start") return envelope({ execSessionId: "live_exec" });
      if (params.name !== "sandbox_exec_poll") return envelope({});
      return envelope({ done: params.arguments.cursor === Number.MAX_SAFE_INTEGER, error: null, exitStatus: null, nextCursor: 2,
        events: [{ event: { data: "@2 {}\n", kind: "stdout" }, index: 0 }, { event: { data: "Traceback", kind: "stderr" }, index: 1 }] });
    });
    expect(await value.runtime.browserLive({ ...live, action: "start", stdin: "{}\n" })).toEqual({ action: "start", execSessionId: "live_exec" });
    expect(sdk.transports.length).toBe(transports + 1);
    const start = sdk.callTool.mock.calls.at(-1)![0] as { arguments: Record<string, unknown>; name: string };
    expect(start).toMatchObject({ name: "sandbox_exec_start", arguments: { args: ["-I", "-m", "aiqsa.browser.live"],
      command: "/opt/aiqsa-python/bin/python3", name: sandboxName, stdin: "{}\n" } });
    // No saved secret, run bearer or invocation id reaches the streamer.
    expect(start.arguments.env).toBeUndefined();
    expect(await value.runtime.browserLive({ ...live, action: "poll", cursor: 0, execSessionId: "live_exec" }))
      .toEqual({ action: "poll", chunks: ["@2 {}\n"], done: false, nextCursor: 2, truncated: false });
    expect((sdk.callTool.mock.calls.at(-1)![0] as { arguments: Record<string, unknown> }).arguments)
      .toMatchObject({ limit: 28, maxBytes: execPollEventMaxBytes(28, config.toolOutputMaxBytes) });
    const dispatched = sdk.callTool.mock.calls.length;
    await expect(value.runtime.browserLive({ ...live, action: "poll", cursor: 0, execSessionId: "live_exec", modelRunId: "other_run" }))
      .rejects.toMatchObject({ code: "workspace_runtime_incompatible" });
    await expect(value.runtime.browserLive({ ...live, action: "write", data: "{}\n", execSessionId: "synthetic_exec" }))
      .rejects.toMatchObject({ code: "workspace_runtime_incompatible" });
    expect(sdk.callTool.mock.calls.length).toBe(dispatched);
    expect(await value.runtime.browserLive({ ...live, action: "close", execSessionId: "live_exec" })).toEqual({ action: "close", exited: true });
    expect(sdk.callTool.mock.calls.slice(dispatched).map(([params]) => (params as { name: string }).name))
      .toEqual(["sandbox_exec_write_stdin", "sandbox_exec_poll", "sandbox_exec_close"]);
    await expect(value.runtime.browserLive({ ...live, action: "poll", cursor: 2, execSessionId: "live_exec" }))
      .rejects.toMatchObject({ code: "workspace_runtime_incompatible" });
  });

  it("creates a persistent VM detached from the creator handle", async () => {
    const value = fixture();
    value.setState("missing");
    await value.runtime.ensureSession({ ...ensureInput, runtimeSandboxId: null });
    expect(value.builder.detached).toHaveBeenCalledWith(true);
    expect(value.builder.connectOrCreate).toHaveBeenCalledTimes(1);
    // Microsandbox's own idle stop waits the longest turn and its hand-off, never the 30-minute idle time alone.
    expect(value.builder.idleTimeout).toHaveBeenCalledWith(workspaceRuntimeIdleTimeoutSeconds(getWorkspaceConfig({})));
    expect(workspaceRuntimeIdleTimeoutSeconds(getWorkspaceConfig({}))).toBeGreaterThan(3_600);
  });

  it.each([false, true])("resumes an exact stopped disk detached (cached=%s)", async (cached) => {
    const value = fixture();
    if (cached) await value.runtime.ensureSession(ensureInput);
    value.setState("stopped");
    value.handle.connectOrStart.mockClear();
    await value.runtime.ensureSession(ensureInput);
    expect(value.handle.connectOrStart).toHaveBeenCalledExactlyOnceWith({ detached: true });
    expect(sdk.builder).not.toHaveBeenCalled();
  });

  it.each(["stopped", "crashed"])("resumes %s before dispatch and executes only once", async (state) => {
    const value = fixture();
    await value.runtime.ensureSession(ensureInput);
    value.setState(state);
    value.handle.connectOrStart.mockClear();
    await expect(value.runtime.callBoundTool(callInput)).resolves.toMatchObject({ status: "complete" });
    expect(value.handle.connectOrStart).toHaveBeenCalledExactlyOnceWith({ detached: true });
    expect(sdk.callTool).toHaveBeenCalledTimes(1);
    expect(sdk.builder).not.toHaveBeenCalled();
  });

  it("treats stopping an already stopped disk as successful", async () => {
    const value = fixture();
    value.setState("stopped");
    value.handle.stopWithTimeout.mockRejectedValueOnce(new SandboxNotRunningError("already stopped"));
    await expect(value.runtime.stopSession({ ...sessionInput })).resolves.toBeUndefined();
    expect(value.handle.stopWithTimeout).toHaveBeenCalledOnce();
  });

  it("reattaches after losing the runner cache without declaring disk loss", async () => {
    const value = fixture();
    await expect(value.runtime.callBoundTool(callInput)).resolves.toMatchObject({ status: "complete" });
    expect(sdk.get).toHaveBeenCalledWith(sandboxName);
    expect(sdk.builder).not.toHaveBeenCalled();
    expect(sdk.callTool).toHaveBeenCalledTimes(1);
  });

  it.each(["missing", "replacement"])("refuses a %s disk, only actual absence permits recreation", async (reason) => {
    const value = fixture();
    await value.runtime.ensureSession(ensureInput);
    if (reason === "missing") value.setState("missing");
    else value.handle.id = "replacement_runtime";
    await expect(value.runtime.callBoundTool(callInput)).rejects.toMatchObject({
      code: reason === "missing" ? "workspace_session_lost_before_dispatch" : "workspace_runtime_incompatible"
    });
    expect(sdk.callTool).not.toHaveBeenCalled();
    if (reason === "missing") {
      await value.runtime.ensureSession({ ...ensureInput, runtimeSandboxId: null });
      expect(value.builder.connectOrCreate).toHaveBeenCalledTimes(1);
    } else {
      await expect(value.runtime.ensureSession(ensureInput)).rejects.toMatchObject({ code: "workspace_runtime_incompatible" });
      expect(sdk.builder).not.toHaveBeenCalled();
    }
  });

  it("never retries or promotes an error received after MCP dispatch", async () => {
    const value = fixture();
    await value.runtime.ensureSession(ensureInput);
    sdk.callTool.mockRejectedValueOnce(new WorkspaceRuntimeError("workspace_session_lost"));
    await expect(value.runtime.callBoundTool(callInput)).rejects.toMatchObject({ code: "workspace_session_lost" });
    expect(sdk.callTool).toHaveBeenCalledTimes(1);
  });

  describe("the MCP process that holds a guest's exec handles", () => {
    const start = { ...callInput, arguments: { command: "sleep 90" }, modelRunToolCallId: "call_start", originalName: "sandbox_exec_start" as const };
    const execCall = (originalName: "sandbox_exec_close" | "sandbox_exec_poll") => ({ ...callInput, arguments: { execSessionId: "synthetic_exec" },
      modelRunToolCallId: `call_${originalName}`, originalName });
    const answered = (data: unknown) => ({ content: [{ type: "text", text: JSON.stringify({ ok: true, data }) }] });
    /** The pinned MCP's whole answer for a handle it does not hold. */
    const refused = { isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false,
      error: { code: "operation_failed", message: "exec session not found: PRIVATE_ID_CANARY" } }) }] };

    it("opens one connection however many runs arrive at once, so a poll reaches the process that started its command", async () => {
      const value = fixture();
      await value.runtime.ensureSession(ensureInput);
      const opened = sdk.transports.length;
      await Promise.all(Array.from({ length: 5 }, () => value.runtime.loadBoundTools(sessionInput)));
      expect(sdk.transports).toHaveLength(opened + 1);
      await value.runtime.callBoundTool(callInput);
      expect(sdk.transports).toHaveLength(opened + 1);
      expect(sdk.closeMcp).not.toHaveBeenCalled();
    });

    it("opens again after a failed opening, for every caller that shared it", async () => {
      const value = fixture();
      await value.runtime.ensureSession(ensureInput);
      sdk.connect.mockRejectedValueOnce(new Error("private_open_failure"));
      const results = await Promise.allSettled([value.runtime.loadBoundTools(sessionInput), value.runtime.loadBoundTools(sessionInput)]);
      expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
      await expect(value.runtime.loadBoundTools(sessionInput)).resolves.toMatchObject({ mcpVersion: "0.6.16" });
    });

    it("closes a connection still opening when the guest stops, so no process outlives it", async () => {
      const value = fixture();
      await value.runtime.ensureSession(ensureInput);
      let open = () => undefined as void;
      sdk.connect.mockImplementationOnce(() => new Promise<void>((resolve) => { open = resolve; }));
      const loading = value.runtime.loadBoundTools(sessionInput);
      const stopping = value.runtime.stopSession(sessionInput);
      await new Promise((resolve) => setTimeout(resolve, 0));
      open();
      await Promise.all([loading, stopping]);
      expect(sdk.closeMcp).toHaveBeenCalledOnce();
    });

    it("keeps a handle for as long as the guest stays up, not the pinned MCP's 15 quiet minutes", async () => {
      const value = fixture();
      await value.runtime.ensureSession(ensureInput);
      await value.runtime.loadBoundTools(sessionInput);
      expect(sdk.transports.at(-1)!.options.env?.MICROSANDBOX_MCP_SESSION_TTL_MS).toBe(String(workspaceRuntimeIdleTimeoutSeconds(config) * 1_000));
    });

    it("answers a poll after the command ended as an ordinary result", async () => {
      const value = fixture();
      await value.runtime.ensureSession(ensureInput);
      sdk.callTool.mockResolvedValueOnce(answered({ execSessionId: "synthetic_exec" }))
        .mockResolvedValueOnce(answered({ done: true, error: null, events: [], exitStatus: { code: 0, success: true }, nextCursor: 3 }));
      await value.runtime.callBoundTool(start);
      await expect(value.runtime.callBoundTool(execCall("sandbox_exec_poll"))).resolves.toMatchObject({ status: "complete" });
    });

    it("names a poll after close from the close it saw, and keeps the MCP's text out", async () => {
      const value = fixture();
      await value.runtime.ensureSession(ensureInput);
      sdk.callTool.mockResolvedValueOnce(answered({ execSessionId: "synthetic_exec" }))
        .mockResolvedValueOnce(answered({ closed: true, execSessionId: "synthetic_exec" })).mockResolvedValueOnce(refused);
      await value.runtime.callBoundTool(start);
      await value.runtime.callBoundTool(execCall("sandbox_exec_close"));
      const polled = await value.runtime.callBoundTool(execCall("sandbox_exec_poll"));
      expect(polled).toMatchObject({ errorCode: "workspace_execution_handle_lost", status: "error" });
      expect(workspaceFailureCause(polled)).toBe("guest_process_failed");
      expect(JSON.stringify(polled)).not.toContain("PRIVATE_ID_CANARY");
    });

    it("keeps a failure on a handle this process still holds unspecific: only the held handles say more", async () => {
      const value = fixture();
      await value.runtime.ensureSession(ensureInput);
      sdk.callTool.mockResolvedValueOnce(answered({ execSessionId: "synthetic_exec" })).mockResolvedValueOnce(refused);
      await value.runtime.callBoundTool(start);
      await expect(value.runtime.callBoundTool(execCall("sandbox_exec_poll"))).resolves.toMatchObject({ errorCode: "workspace_operation_failed" });
    });

    it("names a handle lost with its MCP process, and one a restarted runner never held", async () => {
      const value = fixture();
      await value.runtime.ensureSession(ensureInput);
      sdk.callTool.mockResolvedValueOnce(answered({ execSessionId: "synthetic_exec" })).mockResolvedValueOnce(refused);
      await value.runtime.callBoundTool(start);
      sdk.transports.at(-1)!.transport.onclose?.();
      await expect(value.runtime.callBoundTool(execCall("sandbox_exec_poll"))).resolves.toMatchObject({ errorCode: "workspace_execution_handle_lost" });
      sdk.callTool.mockResolvedValueOnce(refused);
      await expect(new MicrosandboxWorkspaceRuntime(config).callBoundTool(execCall("sandbox_exec_poll")))
        .resolves.toMatchObject({ errorCode: "workspace_execution_handle_lost" });
    });
  });

  describe("MCP transport overflow", () => {
    const overflow = (() => {
      try {
        new ReadBuffer({ maxBufferSize: 4 }).append(Buffer.alloc(5));
      } catch (error) {
        return error as Error;
      }
      throw new Error("the pinned SDK no longer rejects an oversized line");
    })();
    /** What the pinned SDK does on overflow: report, close, then reject pending requests. */
    const overflowCurrentTransport = () => {
      const { transport } = sdk.transports.at(-1)!;
      transport.onerror?.(overflow);
      transport.onclose?.();
      return new McpError(ErrorCode.ConnectionClosed, "Connection closed");
    };

    it("names an unreadable oversized result and serves the next call from a fresh transport", async () => {
      const value = fixture();
      await value.runtime.ensureSession(ensureInput);
      vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      sdk.callTool.mockImplementationOnce(async () => { throw overflowCurrentTransport(); });
      await expect(value.runtime.callBoundTool(callInput)).rejects.toMatchObject({ code: "workspace_tool_output_limit_exceeded" });
      expect(sdk.closeMcp).toHaveBeenCalled();
      const opened = sdk.transports.length;
      await expect(value.runtime.callBoundTool({ ...callInput, modelRunToolCallId: "call_next" }))
        .resolves.toMatchObject({ status: "complete" });
      expect(sdk.transports).toHaveLength(opened + 1);
      expect(sdk.transports.at(-1)!.options.maxBufferSize).toBe(workspaceToolTransportMaxBytes(config.toolOutputMaxBytes));
      expect(sdk.callTool).toHaveBeenCalledTimes(2);
    });

    it("keeps concurrent calls lost with the same transport unknown", async () => {
      const value = fixture();
      await value.runtime.ensureSession(ensureInput);
      vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      // Share one open transport between the two pending requests.
      await value.runtime.callBoundTool({ ...callInput, modelRunToolCallId: "call_warm" });
      let release: (error: Error) => void = () => undefined;
      const lost = new Promise<never>((_resolve, reject) => { release = reject; });
      sdk.callTool.mockImplementationOnce(() => lost).mockImplementationOnce(async () => {
        release(overflowCurrentTransport());
        return lost;
      });
      const first = value.runtime.callBoundTool(callInput);
      const second = value.runtime.callBoundTool({ ...callInput, modelRunToolCallId: "call_parallel" });
      await expect(first).rejects.toMatchObject({ code: "workspace_tool_outcome_unknown" });
      await expect(second).rejects.toMatchObject({ code: "workspace_tool_outcome_unknown" });
      const opened = sdk.transports.length;
      await expect(value.runtime.callBoundTool({ ...callInput, modelRunToolCallId: "call_next" }))
        .resolves.toMatchObject({ status: "complete" });
      expect(sdk.transports).toHaveLength(opened + 1);
    });

    it("keeps Stop authoritative when the transport closes during cancellation", async () => {
      const value = fixture();
      await value.runtime.ensureSession(ensureInput);
      const controller = new AbortController();
      sdk.callTool.mockImplementationOnce(async (_params: unknown, _schema: unknown, options: { signal: AbortSignal }) => {
        controller.abort();
        expect(options.signal.aborted).toBe(true);
        throw overflowCurrentTransport();
      });
      await expect(value.runtime.callBoundTool({ ...callInput, signal: controller.signal }))
        .rejects.toMatchObject({ code: "workspace_tool_cancelled" });
      const opened = sdk.transports.length;
      await expect(value.runtime.callBoundTool({ ...callInput, modelRunToolCallId: "call_next" }))
        .resolves.toMatchObject({ status: "complete" });
      expect(sdk.transports).toHaveLength(opened + 1);
    });

    it.each([[undefined, 100], [1, 1], [1_000, 1_000], [5_000, 1_000]] as const)(
      "shares the stdout/stderr budget across a poll page (limit=%s)", async (limit, events) => {
        const value = fixture();
        await value.runtime.ensureSession(ensureInput);
        await value.runtime.callBoundTool({ ...callInput, originalName: "sandbox_exec_poll",
          arguments: { execSessionId: "synthetic_exec", ...(limit === undefined ? {} : { limit }) } });
        const maxBytes = sdk.callTool.mock.calls.at(-1)![0].arguments.maxBytes as number;
        expect(maxBytes).toBe(execPollEventMaxBytes(limit, config.toolOutputMaxBytes));
        expect(maxBytes * events).toBeLessThanOrEqual(2 * config.toolOutputMaxBytes);
      });
  });

  it("resumes a stopped disk for byte-exact output collection", async () => {
    const value = fixture();
    await value.runtime.ensureSession(ensureInput);
    value.setState("stopped");
    const bytes = new TextEncoder().encode("synthetic output");
    const outputDirectory = "/workspace/output/run_fixture";
    value.files.set(`${outputDirectory}/result.txt`, bytes);
    const outputs = await value.runtime.collectOutputs({
      ...sessionInput, modelRunId: "run_fixture", outputDirectory
    });
    expect(value.handle.connectOrStart).toHaveBeenLastCalledWith({ detached: true });
    expect(outputs).toHaveLength(1);
    expect(outputs[0]?.checksum).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(Buffer.from(await new Response(outputs[0]!.body).arrayBuffer())).toEqual(Buffer.from(bytes));
  });

  it.each([true, false])("ignores empty package markers while exporting available deliverables (%s)", async (withArchive) => {
    const value = fixture();
    const outputDirectory = "/workspace/output/run_fixture";
    const emptyPath = `${outputDirectory}/tests/__init__.py`;
    const archivePath = `${outputDirectory}/project.tar.gz`;
    const archive = Buffer.from("synthetic archive bytes");
    value.files.set(emptyPath, Buffer.alloc(0));
    if (withArchive) value.files.set(archivePath, archive);
    value.fs.list.mockImplementation(async (directory) => directory === outputDirectory ? [
      { kind: "directory", path: `${outputDirectory}/tests`, size: 4096 },
      ...(withArchive ? [{ kind: "file", path: archivePath, size: archive.length }] : [])
    ] : [{ kind: "file", path: emptyPath, size: 0 }]);
    const outputs = await value.runtime.collectOutputs({ ...sessionInput, modelRunId: "run_fixture", outputDirectory });
    expect(outputs.map((output) => output.relativePath)).toEqual(withArchive ? ["project.tar.gz"] : []);
    expect(value.fs.readStream).not.toHaveBeenCalledWith(emptyPath);
    if (withArchive) {
      expect(outputs[0]!.checksum).toBe(createHash("sha256").update(archive).digest("hex"));
      expect(Buffer.from(await new Response(outputs[0]!.body).arrayBuffer())).toEqual(archive);
    }
  });

  const linkedOutputs = (value: ReturnType<typeof fixture>, outputDirectory: string) => {
    const report = Buffer.from("synthetic report");
    value.files.set(`${outputDirectory}/report.txt`, report);
    // Link targets that must never be read through the links.
    value.files.set("/workspace/project/private.txt", Buffer.from("private target"));
    value.fs.list.mockImplementation(async (directory) => {
      if (directory !== outputDirectory) throw new Error("synthetic_unexpected_traversal");
      return [
        { kind: "file", path: `${outputDirectory}/report.txt`, size: report.length },
        { kind: "symlink", path: `${outputDirectory}/report-link.txt`, size: 29 },
        { kind: "symlink", path: `${outputDirectory}/project`, size: 18 },
        { kind: "other", path: `${outputDirectory}/pipe`, size: 0 }
      ];
    });
    return report;
  };

  it("skips file links, directory links and special files unread and still exports the regular file", async () => {
    const value = fixture();
    const outputDirectory = "/workspace/output/run_fixture";
    const report = linkedOutputs(value, outputDirectory);
    const outputs = await value.runtime.collectOutputs({ ...sessionInput, modelRunId: "run_fixture", outputDirectory });
    expect(outputs.map((output) => output.relativePath)).toEqual(["report.txt"]);
    expect(outputs.skipped).toEqual({ link: 2, special: 1 });
    expect(outputs[0]!.checksum).toBe(createHash("sha256").update(report).digest("hex"));
    expect(Buffer.from(await new Response(outputs[0]!.body).arrayBuffer())).toEqual(report);
    // The directory link is never traversed; nothing is hashed or read but the regular file.
    expect(value.fs.list.mock.calls).toEqual([[outputDirectory]]);
    expect(new Set(value.fs.readStream.mock.calls.map(([path]) => path))).toEqual(new Set([`${outputDirectory}/report.txt`]));
  });

  it("reports the same skips when a restarted receiver re-reads the capture", async () => {
    const value = fixture();
    const root = await mkdtemp(join(tmpdir(), "aiqsa-micro-skip-capture-")); skillDirectories.push(root);
    const runtime = new MicrosandboxWorkspaceRuntime(config, root);
    await runtime.ensureSession(ensureInput);
    const outputDirectory = "/workspace/output/run_fixture";
    linkedOutputs(value, outputDirectory);
    const request = { ...sessionInput, modelRunId: "run_fixture", outputDirectory, capture: { create: true, id: "c".repeat(32) } };
    const outputs = await runtime.collectOutputs(request);
    expect(outputs.skipped).toEqual({ link: 2, special: 1 });
    await outputs[0]!.body.cancel();
    const listed = value.fs.list.mock.calls.length;
    const recovered = await new MicrosandboxWorkspaceRuntime(config, root).collectOutputs({ ...request, capture: { ...request.capture, create: false } });
    expect(recovered.map((output) => output.relativePath)).toEqual(["report.txt"]);
    expect(recovered.skipped).toEqual({ link: 2, special: 1 });
    expect(await new Response(recovered[0]!.body).text()).toBe("synthetic report");
    expect(value.fs.list).toHaveBeenCalledTimes(listed);
  });

  it.each([
    ["a link outside the output folder", "symlink", "/workspace/project/escape", "workspace_output_export_failed"],
    ["a special file with an unsafe name", "other", "/workspace/output/run_fixture/bad\u0001name", "workspace_output_export_failed"],
    ["an unknown entry kind", "socket", "/workspace/output/run_fixture/unknown", "workspace_output_export_failed"]
  ] as const)("still fails closed on %s", async (_name, kind, path, code) => {
    const value = fixture();
    const outputDirectory = "/workspace/output/run_fixture";
    value.files.set(`${outputDirectory}/result.txt`, Buffer.from("result"));
    value.fs.list.mockResolvedValueOnce([{ kind: "file", path: `${outputDirectory}/result.txt`, size: 6 },
      { kind: kind as "symlink", path, size: 4 }]);
    await expect(value.runtime.collectOutputs({ ...sessionInput, modelRunId: "run_fixture", outputDirectory }))
      .rejects.toMatchObject({ code });
    expect(value.fs.readStream).not.toHaveBeenCalled();
  });

  it("counts skipped entries toward the traversal bound", async () => {
    const value = fixture();
    const outputDirectory = "/workspace/output/run_fixture";
    const bound = Math.max(256, config.outputMaxFiles * 16);
    value.files.set(`${outputDirectory}/result.txt`, Buffer.from("result"));
    value.fs.list.mockResolvedValueOnce(Array.from({ length: bound + 1 }, (_, index) => ({
      kind: index % 2 ? "other" as const : "symlink" as const, path: `${outputDirectory}/entry-${index}`, size: 0
    })));
    await expect(value.runtime.collectOutputs({ ...sessionInput, modelRunId: "run_fixture", outputDirectory }))
      .rejects.toMatchObject({ code: "workspace_output_limit_exceeded" });
    expect(value.fs.readStream).not.toHaveBeenCalled();
  });

  it.each([-1, Number.NaN, 1.5])("still rejects an invalid output size %s", async (size) => {
    const value = fixture();
    const outputDirectory = "/workspace/output/run_fixture";
    value.files.set(`${outputDirectory}/result.txt`, Buffer.from("result"));
    value.fs.list.mockResolvedValueOnce([{ kind: "file", path: `${outputDirectory}/result.txt`, size }]);
    await expect(value.runtime.collectOutputs({ ...sessionInput, modelRunId: "run_fixture", outputDirectory }))
      .rejects.toMatchObject({ code: "workspace_output_export_failed" });
    expect(value.fs.readStream).not.toHaveBeenCalled();
  });

  it.each(["same size", "short read", "long read", "unreadable", "symlink", "index checksum", "forged index", "replacement"] as const)(
    "rejects an indexed original with %s while reusing intact bytes", async (change) => {
      const value = fixture();
      await value.runtime.ensureSession(ensureInput);
      const bytes = Buffer.from("original bytes");
      const path = workspaceAttachmentPath({ attachmentId: "att_integrity", messageId: "msg_integrity", originalName: "input.bin" });
      const entry = { attachmentId: "att_integrity", byteSize: bytes.length, checksum: createHash("sha256").update(bytes).digest("hex"), sandboxPath: path };
      const index = "/workspace/inbox/index.json";
      value.files.set(path, bytes);
      value.files.set(index, Buffer.from(JSON.stringify({ version: 1, attachments: [entry], manifests: [] })));
      const listing = { ...sessionInput, attachments: [entry] };
      await expect(value.runtime.listStagedAttachments(listing)).resolves.toEqual([entry]);
      let stats = 0;
      value.fs.stat.mockImplementation(async (name) => ({
        kind: name === path && (change === "symlink" || change === "replacement" && ++stats > 1) ? "symlink" : "file",
        size: name === path ? entry.byteSize : value.files.get(name)!.length
      }));
      if (change === "same size") value.files.set(path, Buffer.from("tampered bytes"));
      if (change === "short read") value.files.set(path, bytes.subarray(1));
      if (change === "long read") value.files.set(path, Buffer.concat([bytes, Buffer.from("!")]));
      if (change === "unreadable") {
        const read = value.fs.readStream.getMockImplementation()!;
        value.fs.readStream.mockImplementation(async (name) => {
          if (name === path) throw new Error("synthetic_read_failure");
          return read(name);
        });
      }
      if (change === "index checksum") value.files.set(index, Buffer.from(JSON.stringify({ version: 1, attachments: [{ ...entry, checksum: "a".repeat(64) }], manifests: [] })));
      if (change === "forged index") {
        const changed = Buffer.from("tampered bytes");
        value.files.set(path, changed);
        value.files.set(index, Buffer.from(JSON.stringify({ version: 1, attachments: [{ ...entry, checksum: createHash("sha256").update(changed).digest("hex") }], manifests: [] })));
      }
      await expect(value.runtime.listStagedAttachments(listing)).resolves.toEqual([]);
    }
  );

  it("does not read guest-index files absent from canonical admission", async () => {
    const value = fixture();
    const bytes = Buffer.from("synthetic unrelated original");
    const path = workspaceAttachmentPath({ attachmentId: "att_unrelated", messageId: "msg_unrelated", originalName: "unrelated.bin" });
    value.files.set(path, bytes);
    value.files.set("/workspace/inbox/index.json", Buffer.from(JSON.stringify({ version: 1, attachments: [{
      attachmentId: "att_unrelated", byteSize: bytes.length, checksum: createHash("sha256").update(bytes).digest("hex"), sandboxPath: path
    }] })));
    await expect(value.runtime.listStagedAttachments({ ...sessionInput, attachments: [] })).resolves.toEqual([]);
    expect(value.fs.readStream).not.toHaveBeenCalled();
  });

  it("disposes an output opened after its pending read was cancelled", async () => {
    const value = fixture();
    const outputDirectory = "/workspace/output/run_fixture";
    const bytes = Buffer.from("synthetic output");
    value.files.set(`${outputDirectory}/result.txt`, bytes);
    let opened!: (stream: Awaited<ReturnType<typeof value.fs.readStream>>) => void;
    let opening!: () => void;
    const started = new Promise<void>((resolve) => { opening = resolve; });
    const held = new Promise<Awaited<ReturnType<typeof value.fs.readStream>>>((resolve) => { opened = resolve; });
    const dispose = vi.fn(async () => {});
    const stream = { async *[Symbol.asyncIterator]() { yield bytes; }, [Symbol.asyncDispose]: dispose };
    value.fs.readStream.mockResolvedValueOnce({ async *[Symbol.asyncIterator]() { yield bytes; }, async [Symbol.asyncDispose]() {} });
    value.fs.readStream.mockImplementationOnce(() => { opening(); return held; });
    const outputs = await value.runtime.collectOutputs({ ...sessionInput, modelRunId: "run_fixture", outputDirectory });
    const reader = outputs[0]!.body.getReader();
    const reading = reader.read();
    await started;
    await reader.cancel();
    opened(stream);
    await reading;
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
  });

  it.each(["paused", "draining"])("does not restart or dispatch against %s state", async (state) => {
    const value = fixture();
    await value.runtime.ensureSession(ensureInput);
    value.setState(state);
    value.handle.connectOrStart.mockClear();
    const writer = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const error = await value.runtime.callBoundTool(callInput).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ code: "workspace_runtime_unavailable" });
    expect(value.handle.connectOrStart).not.toHaveBeenCalled();
    expect(sdk.callTool).not.toHaveBeenCalled();
    // The refusal names the operation and the guest's state, here and to the app beside its code.
    expect(workspaceFailureCause(error)).toBe("state_sandbox_unavailable");
    const records = writer.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
    expect(records).toContainEqual(expect.objectContaining({ event: "tool_execution", stage: "admission", outcome: "failed",
      code: "workspace_runtime_unavailable", reason: "state_sandbox_unavailable", operation: "sandbox_shell" }));
  });

  it("bounds reconciliation to one start and never dispatches on resume failure", async () => {
    const value = fixture();
    await value.runtime.ensureSession(ensureInput);
    value.setState("stopped");
    value.handle.connectOrStart.mockClear().mockRejectedValueOnce(new Error("synthetic SDK failure"));
    await expect(value.runtime.callBoundTool(callInput)).rejects.toMatchObject({ code: "workspace_runtime_unavailable" });
    expect(value.handle.connectOrStart).toHaveBeenCalledTimes(1);
    expect(sdk.callTool).not.toHaveBeenCalled();
  });

  it("rejects a same-name replacement returned during connect", async () => {
    const value = fixture();
    await value.runtime.ensureSession(ensureInput);
    value.sandbox.id = "replacement_runtime";
    await expect(value.runtime.callBoundTool(callInput)).rejects.toMatchObject({ code: "workspace_runtime_incompatible" });
    expect(sdk.callTool).not.toHaveBeenCalled();
  });

  it("keeps official MCP errors opaque and does not turn text into a retry", async () => {
    const value = fixture();
    await value.runtime.ensureSession(ensureInput);
    const writer = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    sdk.callTool.mockResolvedValueOnce({ isError: true, content: [{
      type: "text", text: "status: Stopped; sandbox fixture-runtime; SDK details"
    }] });
    const result = await value.runtime.callBoundTool(callInput);
    expect(result).toMatchObject({ errorCode: "workspace_operation_failed", status: "error" });
    expect(JSON.stringify(result)).not.toContain("SDK details");
    expect(sdk.callTool).toHaveBeenCalledTimes(1);
    const records = writer.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
    // The runner names the opaque envelope's class and the operation, never its text.
    expect(records).toContainEqual(expect.objectContaining({ event: "tool_execution", stage: "request", outcome: "failed",
      code: "workspace_operation_failed", reason: "guest_unparsed", operation: "sandbox_shell" }));
    expect(JSON.stringify(records)).not.toContain("SDK details");
  });

  it("does not dispatch after cancellation during reconnect", async () => {
    const value = fixture();
    const controller = new AbortController();
    value.handle.connectWithTimeout.mockImplementationOnce(async () => {
      controller.abort();
      return value.sandbox;
    });
    await expect(value.runtime.callBoundTool({ ...callInput, signal: controller.signal }))
      .rejects.toMatchObject({ code: "workspace_tool_cancelled" });
    expect(sdk.callTool).not.toHaveBeenCalled();
  });

  it.each(["stopSession", "removeSession"] as const)("retains explicit %s authority", async (operation) => {
    const value = fixture();
    await value.runtime.ensureSession(ensureInput);
    await value.runtime[operation](sessionInput);
    if (operation === "stopSession") expect(value.handle.stopWithTimeout).toHaveBeenCalledWith(10_000);
    else expect(value.handle.destroy).toHaveBeenCalledWith({ timeoutMs: 10_000 });
  });

  it.each(["cancelled", "failed"])("stops the allocated VM when bootstrap is %s", async (outcome) => {
    const value = fixture();
    const controller = new AbortController();
    value.setState("missing");
    if (outcome === "cancelled") {
      value.builder.connectOrCreate.mockImplementationOnce(async () => {
        controller.abort();
        return value.sandbox;
      });
    } else value.sandbox.exec.mockResolvedValueOnce({ success: false });
    await expect(value.runtime.ensureSession({ ...ensureInput, runtimeSandboxId: null, signal: controller.signal }))
      .rejects.toMatchObject({ code: outcome === "cancelled" ? "workspace_tool_cancelled" : "workspace_session_create_failed" });
    expect(value.sandbox.stopWithTimeout).toHaveBeenCalledExactlyOnceWith(10_000);
  });

  it.each(["stopSession", "removeSession"] as const)("%s waits for an accepted bootstrap and then cleans its exact VM", async (operation) => {
    const value = fixture();
    value.setState("missing");
    let acquired!: () => void;
    const started = new Promise<void>((resolve) => { acquired = resolve; });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    value.builder.connectOrCreate.mockImplementationOnce(async () => {
      acquired();
      await blocked;
      value.setState("running");
      return value.sandbox;
    });
    const initializing = value.runtime.ensureSession({ ...ensureInput, runtimeSandboxId: null });
    await started;
    const cleanup = value.runtime[operation]({ sessionId, runtimeSandboxId: null });
    release();
    await initializing;
    await cleanup;
    if (operation === "stopSession") expect(value.handle.stopWithTimeout).toHaveBeenCalledExactlyOnceWith(10_000);
    else expect(value.handle.destroy).toHaveBeenCalledExactlyOnceWith({ timeoutMs: 10_000 });
  });

  it.each(["stopSession", "removeSession"] as const)("%s keeps cached identity after cleanup failure even without a persisted id", async (operation) => {
    const value = fixture();
    await value.runtime.ensureSession({ ...ensureInput, runtimeSandboxId: null });
    if (operation === "stopSession") value.handle.stopWithTimeout.mockRejectedValueOnce(new Error("unavailable"));
    else value.handle.destroy.mockRejectedValueOnce(new Error("unavailable"));
    await expect(value.runtime[operation]({ sessionId, runtimeSandboxId: null })).rejects.toMatchObject({ code: "workspace_runtime_unavailable" });
    value.handle.id = "replacement_runtime";
    await expect(value.runtime[operation]({ sessionId, runtimeSandboxId: null })).rejects.toMatchObject({ code: "workspace_session_lost" });
    expect(value.handle.stopWithTimeout).toHaveBeenCalledTimes(operation === "stopSession" ? 1 : 0);
    expect(value.handle.destroy).toHaveBeenCalledTimes(operation === "removeSession" ? 1 : 0);
  });

  it("bounds an unresolved bootstrap cleanup without claiming absence, then permits exact cleanup", async () => {
    vi.useFakeTimers();
    const value = fixture();
    value.setState("missing");
    let acquired!: () => void;
    const started = new Promise<void>((resolve) => { acquired = resolve; });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    value.builder.connectOrCreate.mockImplementationOnce(async () => {
      acquired();
      await blocked;
      value.setState("running");
      return value.sandbox;
    });
    const initializing = value.runtime.ensureSession({ ...ensureInput, runtimeSandboxId: null });
    try {
      await started;
      const cleanup = expect(value.runtime.stopSession({ sessionId, runtimeSandboxId: null }))
        .rejects.toMatchObject({ code: "workspace_execution_cleanup_failed" });
      await vi.advanceTimersByTimeAsync(10_000);
      await cleanup;
      expect(value.handle.stopWithTimeout).not.toHaveBeenCalled();
    } finally {
      release();
      await initializing;
      vi.useRealTimers();
    }
    await value.runtime.stopSession({ sessionId, runtimeSandboxId: null });
    expect(value.handle.stopWithTimeout).toHaveBeenCalledExactlyOnceWith(10_000);
  });

  function projectArchiveExec(value: ReturnType<typeof fixture>, codes: Partial<Record<string, number>>) {
    value.sandbox.exec.mockImplementation(async (...call: unknown[]) => {
      const [command, args] = call as [string, string[]];
      if (command === "bash") value.files.set(args[3]!, new Uint8Array([1, 2, 3]));
      const code = command === "python3" ? codes[args.at(-1)!] : undefined;
      const result = { success: code === undefined, code: code ?? 0 };
      return result;
    });
    return () => value.sandbox.exec.mock.calls.map((call: unknown[]) => call as [string, string[]])
      .filter(([command]) => command === "python3").map(([, args]) => args);
  }

  it.each([[67, "workspace_archive_limit_exceeded"], [65, "workspace_archive_invalid"], [68, "workspace_output_export_failed"]] as const)(
    "rejects a continuation archive the restore would refuse before returning it (exit %i)", async (code, expected) => {
      const value = fixture();
      await value.runtime.ensureSession(ensureInput);
      const verifyCalls = projectArchiveExec(value, { verify: code });
      await expect(value.runtime.createProjectArchive({ ...sessionInput, restorable: true })).rejects.toMatchObject({ code: expected });
      const limits = projectArchiveLimits(config);
      expect(verifyCalls()).toEqual([["-c", PROJECT_RESTORE_SCRIPT, expect.stringMatching(/\/workspace-export-[a-f0-9]{64}\.tar\.gz$/u),
        "/workspace/project", String(limits.maxBytes), String(limits.maxEntries), "verify"]]);
      expect([...value.files.keys()].filter((path) => path.includes("workspace-export-"))).toEqual([]);
    });

  it("returns a verified continuation archive and leaves download exports unbounded by restore rules", async () => {
    const value = fixture();
    await value.runtime.ensureSession(ensureInput);
    const verifyCalls = projectArchiveExec(value, {});
    const restorable = await value.runtime.createProjectArchive({ ...sessionInput, restorable: true });
    expect(restorable.checksum).toBe(createHash("sha256").update(new Uint8Array([1, 2, 3])).digest("hex"));
    expect(verifyCalls()).toHaveLength(1);
    await restorable.body.cancel();
    const download = await value.runtime.createProjectArchive(sessionInput);
    expect(verifyCalls()).toHaveLength(1);
    await download.body.cancel();
  });

  it.each([[false, "workspace_archive_invalid"], [true, "workspace_execution_cleanup_failed"]] as const)(
    "recovers only restore staging after a failed restore (recovery fails=%s)", async (recoveryFails, expected) => {
      const value = fixture();
      await value.runtime.ensureSession(ensureInput);
      const scriptCalls = projectArchiveExec(value, { restore: 65, ...(recoveryFails ? { recover: 69 } : {}) });
      const bytes = new TextEncoder().encode("archive bytes");
      await expect(value.runtime.restoreProjectArchive({ ...sessionInput, byteSize: bytes.byteLength,
        checksum: createHash("sha256").update(bytes).digest("hex"),
        archive: new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } }) })).rejects.toMatchObject({ code: expected });
      expect(scriptCalls().map((args) => args.at(-1))).toEqual(["restore", "recover"]);
      // No project-wide wipe: the removed `find … rm -rf` fallback must not return.
      expect(value.sandbox.exec.mock.calls.some((call: unknown[]) => call[0] === "bash")).toBe(false);
      expect([...value.files.keys()].filter((path) => path.includes("workspace-restore-"))).toEqual([]);
    });
});


describe("Microsandbox terminal process proof", () => {
  beforeEach(() => vi.clearAllMocks());

  it("saves the finished run's browser sign-in through settlement while another agent keeps the VM", async () => {
    vi.useFakeTimers();
    try {
      const value = fixture();
      await value.runtime.ensureSession(ensureInput);
      sdk.callTool.mockImplementation(async ({ name, arguments: args }) => ({ content: [{ type: "text", text: JSON.stringify({
        data: name === "sandbox_exec_start" ? { execSessionId: args.env.AIQSA_AGENT_ID === "main" ? "exec_main" : "exec_other" }
          : { done: true, exitStatus: { code: 0 }, error: null }
      }) }] }));
      await value.runtime.callBoundTool({ ...callInput, originalName: "sandbox_exec_start", agent: { kind: "main" } });
      await value.runtime.callBoundTool({ ...callInput, originalName: "sandbox_exec_start", modelRunId: "other_run",
        agent: { kind: "subagent", name: "researcher", threadId: "other_agent" } });
      const bytes = Buffer.from(JSON.stringify({ cookies: [], origins: [] }));
      value.files.set("/workspace/secrets/browser/shop.example.json", bytes);
      const listing = JSON.stringify({ entries: [{ file: true, name: "shop.example.json", size: bytes.length }] });
      value.sandbox.execWith.mockImplementation(async (_command, configure) => {
        const builder = { args: vi.fn().mockReturnThis(), timeout: vi.fn().mockReturnThis(), stdinBytes: vi.fn().mockReturnThis() };
        (configure as (input: typeof builder) => unknown)(builder);
        const stopping = builder.args.mock.calls[0]?.[0]?.[2] === WORKSPACE_AGENT_STOP_GUEST_SCRIPT;
        if (stopping) expect(JSON.parse(builder.stdinBytes.mock.calls[0]![0].toString())).toEqual({ agentId: "main" });
        const text = stopping ? '{"outcome":"closed"}' : listing;
        return { success: true, stdout: () => text, stdoutBytes: () => Buffer.from(text) };
      });
      const binding = { ...sessionInput, runId: "run_fixture", userId: "owner", chatId: "chat", guestUsed: true,
        operationOwner: "run:run_fixture", operationGeneration: 1, operationAttached: true } as unknown as WorkspaceExecutionBinding;
      const saved: unknown[] = [];
      const repository = {
        binding: async () => binding,
        attachedRuns: async () => [{ active: true, modelRunId: "other_run", subagentThreadId: "other_agent" }],
        runAgentIds: async () => ["main"],
        detachRun: vi.fn(async () => true),
        saveBrowserSessions: vi.fn<WorkspaceCoordinatorRepository["saveBrowserSessions"]>(async (input) => {
          expect(input.skipped).toEqual([]);
          for await (const file of input.files) saved.push(file);
          return { saved: saved.length, unchanged: 0, skipped: {} };
        })
      } satisfies Partial<WorkspaceCoordinatorRepository>;
      const registry = { listOpen: async () => [{ ...sessionInput, id: "execution", modelRunId: "run_fixture",
        modelRunToolCallId: "call_fixture", runtimeExecSessionId: "exec_main", state: "ACTIVE" }] } as unknown as WorkspaceExecutionRegistry;
      const coordinator = createWorkspaceCoordinator({ config, registry, runtime: value.runtime,
        repository: repository as unknown as WorkspaceCoordinatorRepository, storage: createMemoryStorageAdapter() });
      const settled = coordinator.settle({ outcome: "completed", runId: "run_fixture", userId: "owner" });
      await vi.advanceTimersByTimeAsync(3_000);
      await expect(settled).resolves.toMatchObject({ quiesced: true, sessionSettled: true, stoppedVm: false });
      expect(saved).toEqual([{ fileName: "shop.example.json", bytes }]);
      expect(repository.saveBrowserSessions).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ userId: "owner", runId: "run_fixture" }));
      expect(value.sandbox.stopWithTimeout).not.toHaveBeenCalled();
      // The stopped agent's proof must not erase another run's ownership.
      await expect(value.runtime.callBoundTool({ ...callInput, originalName: "sandbox_exec_poll", arguments: { execSessionId: "exec_other" } }))
        .rejects.toMatchObject({ code: "workspace_runtime_incompatible" });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["executions", "agent", "collection"] as const)(
    "collects a finished execution's browser sign-in after %s cleanup proves its descendants stopped", async (cleanup) => {
      vi.useFakeTimers();
      try {
        const value = fixture();
        await value.runtime.ensureSession(ensureInput);
        let closed = false;
        sdk.callTool.mockImplementation(async ({ name }) => {
          if (name === "sandbox_exec_poll" && closed) return { isError: true, content: [] };
          if (name === "sandbox_exec_close") closed = true;
          return { content: [{ type: "text", text: JSON.stringify({ data: name === "sandbox_exec_start"
            ? { execSessionId: "exec_fixture" } : { done: true, exitStatus: { code: 0 }, error: null } }) }] };
        });
        await value.runtime.callBoundTool({ ...callInput, agent: { kind: "main" }, originalName: "sandbox_exec_start" });
        await value.runtime.callBoundTool({ ...callInput, originalName: "sandbox_exec_poll", arguments: { execSessionId: "exec_fixture" } });
        const bytes = Buffer.from(JSON.stringify({ cookies: [], origins: [] }));
        value.files.set("/workspace/secrets/browser/shop.example.json", bytes);
        const listing = JSON.stringify({ entries: [{ file: true, name: "shop.example.json", size: bytes.length }] });
        value.sandbox.execWith.mockResolvedValueOnce({ success: true,
          stdout: () => '{"outcome":"closed"}', stdoutBytes: () => Buffer.from('{"outcome":"closed"}') })
          .mockResolvedValueOnce({ success: true, stdout: () => listing, stdoutBytes: () => Buffer.from(listing) });
        if (cleanup === "executions") {
          const terminated = value.runtime.terminateExecutions({ ...sessionInput,
            executions: [{ modelRunId: "run_fixture", runtimeExecSessionId: "exec_fixture" }] });
          await vi.advanceTimersByTimeAsync(3_000);
          await expect(terminated).resolves.toEqual([{ outcome: "closed", runtimeExecSessionId: "exec_fixture" }]);
        } else if (cleanup === "agent") {
          await expect(value.runtime.terminateAgentProcesses({ ...sessionInput, agentId: "main" })).resolves.toEqual({ outcome: "closed" });
        }
        const callsBeforeCollection = sdk.callTool.mock.calls.length;
        const collecting = value.runtime.collectBrowserSessions({ ...sessionInput, modelRunId: "run_fixture" });
        await vi.advanceTimersByTimeAsync(3_000);
        const collection = await collecting;
        expect(collection.skipped).toEqual([]);
        expect(collection.files).toHaveLength(1);
        expect(collection.files[0]).toMatchObject({ relativePath: "shop.example.json", byteSize: bytes.length });
        expect(Buffer.from(await new Response(collection.files[0]!.body).arrayBuffer())).toEqual(bytes);
        // The collector must not poll a disposed handle after the agent's stop proof.
        if (cleanup !== "collection") expect(sdk.callTool).toHaveBeenCalledTimes(callsBeforeCollection);
        await expect(value.runtime.collectOutputs({ ...sessionInput, modelRunId: "run_fixture", outputDirectory: "/workspace/output/fixture" }))
          .resolves.toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it.each([
    { name: "bare done after EOF", data: { done: true, exitStatus: null, error: null } },
    { name: "done after a broken reader", data: { done: true, exitStatus: null, error: "synthetic reader failure" } },
    { name: "ambiguous negative exit", data: { done: true, exitStatus: { code: -1 }, error: null } },
    { name: "leader exit with unobserved descendants", data: { done: true, exitStatus: { code: 0 }, error: null } },
    { name: "signal and close acknowledgements", data: { done: false, exitStatus: null, error: null } }
  ])("does not certify all processes from $name", async ({ data }) => {
    vi.useFakeTimers();
    try {
      const value = fixture();
      await value.runtime.ensureSession(ensureInput);
      sdk.callTool.mockImplementation(async ({ name }) => ({ content: [{ type: "text", text: JSON.stringify({
        data: name === "sandbox_exec_poll" ? data : { accepted: true, closed: true }
      }) }] }));
      const result = value.runtime.terminateExecutions({
        ...sessionInput, executions: [{ modelRunId: "run_fixture", runtimeExecSessionId: "exec_fixture" }]
      });
      await vi.advanceTimersByTimeAsync(3_000);
      await expect(result).resolves.toEqual([{ outcome: "unknown", runtimeExecSessionId: "exec_fixture" }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("observes again after KILL and never disposes an unobserved execution as proof", async () => {
    vi.useFakeTimers();
    try {
      const value = fixture();
      await value.runtime.ensureSession(ensureInput);
      sdk.callTool.mockImplementation(async () => ({ content: [{ type: "text", text: JSON.stringify({
        data: { done: false, exitStatus: null, error: null }
      }) }] }));
      const result = value.runtime.terminateExecutions({
        ...sessionInput, executions: [{ modelRunId: "run_fixture", runtimeExecSessionId: "exec_fixture" }]
      });
      await vi.advanceTimersByTimeAsync(3_000);
      await result;
      const actions = sdk.callTool.mock.calls.map(([call]) => `${call.name}:${call.arguments.signal ?? ""}`);
      expect(actions).toEqual([
        "sandbox_exec_signal:term", "sandbox_exec_poll:", "sandbox_exec_signal:kill", "sandbox_exec_poll:"
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});


it("keeps descendant cleanup authority after the model closes the MCP observation", async () => {
  vi.useFakeTimers();
  try {
    const value = fixture();
    await value.runtime.ensureSession(ensureInput);
    sdk.callTool.mockImplementation(async () => ({ content: [{ type: "text", text: JSON.stringify({
      data: { execSessionId: "exec_fixture", done: true, exitStatus: { code: 0 }, error: null }
    }) }] }));
    await value.runtime.callBoundTool({ ...callInput, originalName: "sandbox_exec_start" });
    await value.runtime.callBoundTool({ ...callInput, originalName: "sandbox_exec_close", arguments: { execSessionId: "exec_fixture" } });
    const checked = value.runtime.collectOutputs({ ...sessionInput, modelRunId: "run_fixture", outputDirectory: "/workspace/output/fixture" })
      .then(() => ({ status: "resolved" }), (error: WorkspaceRuntimeError) => ({ status: "rejected", code: error.code }));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await checked).toEqual({ status: "rejected", code: "workspace_execution_cleanup_failed" });
  } finally {
    vi.useRealTimers();
  }
});

describe("pinned MCP result envelope on the stdio line", () => {
  // Real microsandbox-mcp 0.6.16 builders: results carry JSON text only, no
  // structuredContent copy, so each byte is escaped by two JSON layers.
  const worst = (bytes: number) => "\u0001".repeat(bytes + 16);
  const decode = (line: string, maxBufferSize: number) => {
    const buffer = new ReadBuffer({ maxBufferSize });
    const bytes = Buffer.from(line);
    for (let offset = 0; offset < bytes.byteLength; offset += 64 * 1_024) {
      buffer.append(bytes.subarray(offset, offset + 64 * 1_024));
    }
    const message = buffer.readMessage() as unknown as { result: { content: Array<{ text: string }> } };
    return JSON.parse(message.result.content[0]!.text) as Record<string, unknown>;
  };
  const execOutput = (bytes: number) => ({ stdout: () => worst(bytes), stderr: () => worst(bytes), code: 255, success: false }) as
    unknown as Parameters<typeof formatExecOutput>[0];

  it.each([1_024, 128 * 1_024, 1_048_576])("carries worst-case results within the derived bound at %s bytes", (bound) => {
    const maxBufferSize = workspaceToolTransportMaxBytes(bound);
    const exec = formatExecOutput(execOutput(bound), bound);
    const read = limitText(worst(bound), "content", bound);
    const results = [
      ok(exec.data, { truncated: exec.truncated }),
      fail("exec_failed", "shell command exited with status 255", { details: exec.data }),
      ok({ path: `/workspace/project/${"p".repeat(4_000)}`, encoding: "utf8", content: read.text },
        { truncated: read.truncated ? [read.truncated] : undefined })
    ];
    for (const limit of [undefined, 1_000]) {
      const eventBytes = execPollEventMaxBytes(limit, bound);
      const truncated: Truncation[] = [];
      const events = Array.from({ length: limit ?? 100 }, (_value, index) => {
        const kind = index % 2 ? "stderr" : "stdout";
        const limited = limitText(worst(eventBytes), kind, eventBytes);
        if (limited.truncated) truncated.push(limited.truncated);
        return { index: 1_000_000_000 + index, event: { kind, data: limited.text } };
      });
      results.push(ok({ events, nextCursor: 1_000_000_000, done: true, exitStatus: { code: 255, success: false },
        error: "e".repeat(1_024) }, { truncated }));
    }
    for (const result of results) {
      const line = serializeMessage({ jsonrpc: "2.0", id: 2_147_483_647, result });
      // Leave room for one further pipe chunk buffered behind the line.
      expect(Buffer.byteLength(line)).toBeLessThanOrEqual(maxBufferSize - 64 * 1_024);
      expect(decode(line, maxBufferSize)).toEqual(JSON.parse(result.content[0]!.text));
    }
    const beyond = Math.ceil(maxBufferSize / 14);
    const oversized = formatExecOutput(execOutput(beyond), beyond);
    expect(() => decode(serializeMessage({ jsonrpc: "2.0", id: 1, result: ok(oversized.data) }), maxBufferSize))
      .toThrow("ReadBuffer exceeded maximum size");
  });
});

describe("attaching to a Workspace VM (production audit 2026-12-09)", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => { vi.restoreAllMocks(); });

  /** A connect failure as Node raises it, with an address and a port no record may carry. */
  const unreachable = () => Object.assign(new Error("connect ENETUNREACH 10.0.0.9:7070"),
    { code: "ENETUNREACH", syscall: "connect", address: "10.0.0.9", port: 7070 });

  /** The records written while `action` runs, and how it settled. */
  async function recorded(action: () => Promise<unknown>) {
    const writer = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const error = await action().then(() => undefined, (failure: unknown) => failure);
      return { error, records: writer.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>) };
    } finally { writer.mockRestore(); }
  }

  /** The runner's record of a request that failed with `error` (`runnerServer.ts`). */
  async function runnerRecord(error: unknown) {
    const { records } = await recorded(async () => {
      logEvent("runtime_lifecycle", { error, subsystem: "workspace", stage: "export", ...workspaceLifecycleFailure(error), httpStatus: 400,
        action: "stop" });
    });
    return records.at(-1)!;
  }

  const attachRetries = (records: readonly Record<string, unknown>[]) =>
    records.filter((record) => record.event === "runtime_lifecycle" && record.stage === "resume");

  it("keeps the cause of a failed start on the runner's record, and starts only once", async () => {
    const value = fixture();
    value.setState("stopped");
    value.handle.connectOrStart.mockRejectedValueOnce(unreachable());
    const { error, records } = await recorded(() => value.runtime.callBoundTool(callInput));
    expect(error).toMatchObject({ code: "workspace_runtime_unavailable" });
    expect((error as Error).cause).toBeUndefined();
    expect(describeFailureFacts(error)).toMatchObject({ cause_class: "Error", sys_code: "ENETUNREACH", syscall: "connect" });
    const record = await runnerRecord(error);
    expect(record).toMatchObject({ event: "runtime_lifecycle", level: "error", code: "workspace_runtime_unavailable",
      cause_class: "Error", cause_site: expect.stringMatching(/^lib\/server\/workspace\/microsandboxRuntime\.test\.ts:\d+/u),
      sys_code: "ENETUNREACH", syscall: "connect" });
    expect(JSON.stringify([record, ...records])).not.toMatch(/10\.0\.0\.9|7070/u);
    // A restart is never repeated.
    expect(value.handle.connectOrStart).toHaveBeenCalledOnce();
    expect(value.handle.connectWithTimeout).not.toHaveBeenCalled();
    expect(attachRetries(records)).toEqual([]);
    expect(sdk.callTool).not.toHaveBeenCalled();
  });

  it.each([["paused", "SandboxStatusPaused"], ["draining", "SandboxStatusDraining"]])(
    "names a %s VM's status as the cause, so the record tells it from a failed attach", async (state, causeClass) => {
      const value = fixture();
      value.setState(state);
      const { error } = await recorded(() => value.runtime.callBoundTool(callInput));
      expect(error).toMatchObject({ code: "workspace_runtime_unavailable" });
      const record = await runnerRecord(error);
      expect(record).toMatchObject({ code: "workspace_runtime_unavailable", cause_class: causeClass,
        cause_site: expect.stringMatching(/^lib\/server\/workspace\/microsandboxRuntime\.ts:\d+/u) });
      expect(record).not.toHaveProperty("sys_code");
      expect(value.handle.connectWithTimeout).not.toHaveBeenCalled();
      expect(value.handle.connectOrStart).not.toHaveBeenCalled();
    });

  it("attaches to a running VM once more after a failed connect, logging the first failure at warn with its cause", async () => {
    const value = fixture();
    value.handle.connectWithTimeout.mockRejectedValueOnce(unreachable());
    const startedAt = Date.now();
    const { error, records } = await recorded(() => value.runtime.callBoundTool(callInput));
    expect(error).toBeUndefined();
    expect(sdk.callTool).toHaveBeenCalledOnce();
    expect(value.handle.connectWithTimeout.mock.calls).toEqual([[WORKSPACE_ATTACH_TIMEOUT_MS], [WORKSPACE_ATTACH_TIMEOUT_MS]]);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(WORKSPACE_ATTACH_RETRY_DELAY_MS - 50);
    // The pause and the repeated connect add about 12 s at most.
    expect(WORKSPACE_ATTACH_RETRY_DELAY_MS + WORKSPACE_ATTACH_TIMEOUT_MS).toBeLessThanOrEqual(12_000);
    expect(attachRetries(records)).toEqual([expect.objectContaining({ level: "warn", subsystem: "workspace", outcome: "failed",
      action: "retry", attempt: 1, delay_ms: WORKSPACE_ATTACH_RETRY_DELAY_MS, code: "workspace_runtime_unavailable",
      cause_class: "Error", sys_code: "ENETUNREACH", syscall: "connect" })]);
    expect(JSON.stringify(records)).not.toMatch(/10\.0\.0\.9|7070/u);
  });

  it("fails with the second connect's cause when the repeat fails too", async () => {
    const value = fixture();
    value.handle.connectWithTimeout.mockRejectedValueOnce(unreachable())
      .mockRejectedValueOnce(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED", syscall: "connect" }));
    const { error, records } = await recorded(() => value.runtime.callBoundTool(callInput));
    expect(error).toMatchObject({ code: "workspace_runtime_unavailable" });
    expect(describeFailureFacts(error)).toMatchObject({ cause_class: "Error", sys_code: "ECONNREFUSED", syscall: "connect" });
    expect(value.handle.connectWithTimeout).toHaveBeenCalledTimes(2);
    expect(attachRetries(records)).toHaveLength(1);
    expect(sdk.callTool).not.toHaveBeenCalled();
  });

  it("does not attach again to a VM that is gone", async () => {
    const value = fixture();
    value.handle.connectWithTimeout.mockRejectedValueOnce(new SandboxNotFoundError(sandboxName));
    const { error, records } = await recorded(() => value.runtime.callBoundTool(callInput));
    expect(error).toMatchObject({ code: "workspace_session_lost_before_dispatch" });
    expect(value.handle.connectWithTimeout).toHaveBeenCalledOnce();
    expect(attachRetries(records)).toEqual([]);
  });

  it.each(["cached", "not yet cached"] as const)(
    "cancels a call by its id while its attach waits to try again, so nothing is dispatched (session %s; review 2026-12-09)", async (cache) => {
      const value = fixture();
      if (cache === "cached") await value.runtime.ensureSession(ensureInput);
      value.handle.connectWithTimeout.mockClear().mockRejectedValueOnce(unreachable());
      const writer = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      try {
        const pending = value.runtime.callBoundTool(callInput).then(() => undefined, (error: unknown) => error);
        await vi.waitFor(() => expect(value.handle.connectWithTimeout).toHaveBeenCalledOnce());
        // The runner's abort route (`runnerServer.ts`) while the attach pauses before its second connect.
        const cancelled = await value.runtime.cancelToolCall({ modelRunId: callInput.modelRunId,
          modelRunToolCallId: callInput.modelRunToolCallId, runtimeSandboxId, sessionId }).then(() => undefined, (error: unknown) => error);
        // A runner that holds no session for it still refuses the abort as before, after stopping the call.
        if (cache === "cached") expect(cancelled).toBeUndefined();
        else expect(cancelled).toMatchObject({ code: "workspace_session_lost" });
        expect(await pending).toMatchObject({ code: "workspace_tool_cancelled" });
      } finally { writer.mockRestore(); }
      expect(value.handle.connectWithTimeout).toHaveBeenCalledOnce();
      expect(sdk.callTool).not.toHaveBeenCalled();
    });

  it.each(["connect", "pause"] as const)("does not attach again once the caller stopped during the %s", async (moment) => {
    const value = fixture();
    const controller = new AbortController();
    value.handle.connectWithTimeout.mockImplementationOnce(async () => {
      if (moment === "connect") controller.abort();
      else setTimeout(() => controller.abort(), 20);
      throw unreachable();
    });
    const startedAt = Date.now();
    const { error } = await recorded(() => value.runtime.callBoundTool({ ...callInput, signal: controller.signal }));
    expect(error).toMatchObject({ code: "workspace_tool_cancelled" });
    expect(value.handle.connectWithTimeout).toHaveBeenCalledOnce();
    expect(Date.now() - startedAt).toBeLessThan(WORKSPACE_ATTACH_RETRY_DELAY_MS);
    expect(sdk.callTool).not.toHaveBeenCalled();
  });
});

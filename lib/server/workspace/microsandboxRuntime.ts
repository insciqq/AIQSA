import { access } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { readStreamWithAbort } from "../http/byteStream";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { logEvent } from "../observability";
import {
  beginWorkspaceToolStage, inheritWorkspaceFailureCause, observeWorkspaceAbort, retainWorkspaceFailureCause, workspaceFailureCause, workspaceToolFailure,
  type WorkspaceFailureCause
} from "./toolObservability";
import { workspaceMcpFailure, workspaceOperationFailureResult } from "./operationFailure";
import {
  Destination,
  Image,
  NetworkPolicy,
  Rule,
  Sandbox,
  SandboxNotFoundError,
  SandboxNotRunningError,
  isInstalled,
  type ExecHandle,
  type SandboxHandle,
  type DnsBuilder,
  type FsReadStream
} from "microsandbox";
import {
  WORKSPACE_EXEC_SESSION_TOOL_NAMES,
  WORKSPACE_INBOX_INDEX_MAX_BYTES,
  WORKSPACE_INBOX_INDEX_PATH,
  WORKSPACE_PROJECT_DIRECTORY,
  WORKSPACE_ROOT,
  WORKSPACE_TEMP_DIRECTORY,
  isSafeWorkspaceRelativePath,
  workspaceMessageDirectory,
  workspaceMessageManifestPath,
  workspaceAttachmentPath,
  workspaceSandboxName,
  workspaceToolIsAllowed,
  decodeWorkspaceInboxIndexAttachments,
  type WorkspaceMcpToolName,
  type WorkspaceStagedAttachmentEntry
} from "@/lib/domain/workspace";
import type { WorkspaceOutputSkipReason } from "@/lib/contracts/workspace";
import { mimeTypeForFileName } from "@/lib/domain/fileTypes";
import type { WorkspaceConfig } from "./config";
import { RUNNER_GATEWAY_PORT, RUNNER_GATEWAY_ORIGIN } from "./runnerGatewayRelay";
import { resolveRuntimeModulePath } from "../runtimeModulePath";
import { isReservedWorkspaceEnvName, isWorkspaceEnvName, WORKSPACE_AGENT_ENV_PREFIX, WORKSPACE_SECRET_ENV_MAX_BYTES, WORKSPACE_BROWSER_SESSION_MAX_BYTES, WORKSPACE_BROWSER_SESSION_MAX_COUNT, WORKSPACE_BROWSER_SESSION_TOTAL_MAX_BYTES, isWorkspaceBrowserSessionFilename, workspaceBrowserSessionPath } from "@/lib/contracts/workspaceSecrets";
import { INSTALL_WORKSPACE_SECRETS, READ_WORKSPACE_SECRET_ENV, WORKSPACE_SECRET_ENV_EXIT } from "./secrets/guest";
import { isWorkspaceCodeInvocationId, parseWorkspaceRunEnvironment, WORKSPACE_CODE_INVOCATION_ENV,
  WORKSPACE_RUN_ENVIRONMENT_MAX_BYTES } from "./codeMcp";
import { BOUND_WORKSPACE_UV_CACHE, parseWorkspaceUvCacheBoundOutcome, WORKSPACE_GUEST_COMMAND_DEFAULTS, WORKSPACE_UV_CACHE_BOUND_TIMEOUT_MS,
  type WorkspaceUvCacheBoundOutcome } from "./guestCache";
import { INSTALL_WORKSPACE_GUIDES } from "./guideGuest";
import { workspaceGuideInput } from "./guides";
import { LIST_WORKSPACE_BROWSER_SESSIONS } from "./secrets/browserGuest";
import type { WorkspaceBrowserSkipCode } from "./secrets/browserSession";
import { parseAcceptedWorkspaceSecrets, parseWorkspaceProxyPlan, workspaceSecretEnvironment, workspaceSecretsGuide,
  WORKSPACE_SECRETS_GUEST_INPUT_MAX_BYTES } from "./secrets/manifest";
import { workspaceAgentEnvironment, workspaceAgentId } from "../subagents/guestProtocol";
import { WorkspaceOutputCaptureStore } from "./outputCapture";
import { outputIdentities, selectedCaptureRequest, type WorkspaceFileSelection } from "./outputManifest";
import { SELECTED_FILE_CAPTURE_GUEST } from "./selectedFileGuest";
import { projectArchiveLimits, PROJECT_RESTORE_SCRIPT } from "./projectArchive";
import { WorkspaceSkillRunState } from "./skillRunState";
import { browserLiveMcpData, browserLivePollReply, WORKSPACE_BROWSER_LIVE_COMMAND, WORKSPACE_BROWSER_LIVE_LIMITS } from "./browserLiveChannel";
import { WORKSPACE_SKILL_GUEST_SCRIPT } from "./skillGuest";
import { parseWorkspaceAgentStopOutcome, WORKSPACE_AGENT_STOP_GUEST_SCRIPT, WORKSPACE_AGENT_STOP_TIMEOUT_MS, WORKSPACE_UNATTRIBUTED_AGENT_ID, workspaceAgentLaunchArguments,
  workspaceAgentStopRequest, type WorkspaceAgentProcessTermination } from "./agentProcessGuest";
import { parseSkillArchive, readSkillArchive, SKILL_RUNTIME_JSON_MAX_BYTES,
  skillOperationSignal, skillPreparationFailed, WORKSPACE_SKILLS_DIRECTORY } from "./skillBundles";
import { WORKSPACE_MCP_VERSION, WORKSPACE_RUNTIME_VERSION, workspaceRuntimeIdleTimeoutSeconds, workspaceToolOutputDataMaxBytes,
  workspaceToolTransportMaxBytes } from "./config";
import {
  bindOfficialWorkspaceTools,
  injectWorkspaceToolArguments,
  WORKSPACE_BOUND_TOOL_CATALOG_HASH,
  workspaceHiddenArgumentRefusal,
  type OfficialWorkspaceTool
} from "./toolCatalog";
import {
  WorkspaceRuntimeError,
  WORKSPACE_RUNTIME_INVENTORY_PAGE_SIZE,
  workspaceOutputCollection,
  type WorkspaceBrowserLiveReply,
  type WorkspaceBrowserLiveRequest,
  type WorkspaceRuntimeInventoryInput,
  type WorkspaceRuntimeInventoryPage,
  type WorkspaceExecutionTermination,
  type WorkspaceOutputCollection,
  type WorkspaceOutputStream,
  type WorkspaceRuntime,
  type WorkspaceRuntimeHealth,
  type WorkspaceRuntimeSession,
  type WorkspaceToolCatalog,
  type WorkspaceToolResult
} from "./runtime";

type McpConnection = Readonly<{
  catalog: WorkspaceToolCatalog;
  client: Client;
  /** The exec handles alive in this MCP process: a handle exists only in the process that started it. */
  execs: Set<string>;
  transport: StdioClientTransport;
  /** Transport facts: a closed connection is never reused. */
  state: { closed: boolean; inFlight: number; overflow: "sole" | "shared" | null };
}>;

/** Where a guest's connection lives; `mcpOpening` lets concurrent callers share the one being opened. */
type McpHolder = { mcp?: McpConnection; mcpOpening?: Promise<McpConnection> };

/** A guest's live browser streamers (exec id -> the run that started it) on their own MCP connection. */
type LiveChannel = McpHolder & { execs: Map<string, string>; idle?: ReturnType<typeof setTimeout> };

/** A tool call this runner is serving, from before its guest is looked up until it settles (`cancelToolCall`). */
type ToolCallCancellation = Readonly<{ controller: AbortController; modelRunId: string; runtimeSandboxId: string }>;

type LocalSession = McpHolder & {
  execOwners: Map<string, Readonly<{ agentId: string; modelRunId: string }>>;
  /** The live browser channel's own MCP connection and its streamers by run (`browserLive`). */
  live?: LiveChannel;
  runtimeSandboxId: string;
  sandbox: Sandbox;
  sandboxName: string;
  /** One release-guide installation per VM boot; its outcome is remembered. */
  guides?: GuideInstallation;
  /** The admitted guest image, which picks the browser guide's notice for sub-agents on an older image. */
  imageRef?: string;
  /** Each attached run's own exec environment (one shared Workspace serves several runs at once). */
  secretEnvironments?: Map<string, Record<string, string>>;
};

type GuideInstallation = { state: "installing" | "ready" | "failed"; promise: Promise<void> };
/** Guide delivery: "reuse" a known outcome, "refresh" a ready one per run, or install on a (re)started boot. */
type GuidePreparation = "reuse" | "refresh" | Readonly<{ boot: GuideInstallation | undefined }>;

const GUIDE_INSTALL_TIMEOUT_MS = 30_000;
const GUIDE_RETIRE_TIMEOUT_MS = 2_000;
/** Reading a run's saved environment back changes nothing in the guest, so a transient failure simply reads again. */
const SECRET_ENV_READ_TIMEOUT_MS = 10_000;
const SECRET_ENV_READ_ATTEMPTS = 3;
const SECRET_ENV_READ_RETRY_MS = 250;
const SECRET_ENV_TRANSIENT_FAILURES: ReadonlySet<string> = new Set(["workspace_secret_env_read_failed", "workspace_secret_env_read_timeout"]);

const EXEC_SESSION_TOOL_SET = new Set<WorkspaceMcpToolName>(WORKSPACE_EXEC_SESSION_TOOL_NAMES);
const EXEC_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/u;
const HASH_PATTERN = /^[a-f0-9]{64}$/u;
const MCP_BINARY = resolveRuntimeModulePath("microsandbox-mcp/bin/microsandbox-mcp.js");
/** Catalog-only connections carry no tool output. */
const CATALOG_MCP_BUFFER_BYTES = 2 * 1_024 * 1_024;
/** The pinned MCP's page default and schema maximum for sandbox_exec_poll. */
const EXEC_POLL_DEFAULT_LIMIT = 100;
const EXEC_POLL_MAX_LIMIT = 1_000;
const PROJECT_ARCHIVE_COMMAND =
  "set -o pipefail; cd \"$2\"; " +
  "if find . -xdev \\( -type b -o -type c -o -type s \\) -print -quit | IFS= read -r _; " +
  "then exit 66; fi; " +
  "find . -xdev -print0 | " +
  "tar --null --verbatim-files-from --no-recursion -czf \"$1\" -T -";

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** How long one connect to a VM observed running or starting may take. */
export const WORKSPACE_ATTACH_TIMEOUT_MS = 10_000;
/**
 * The pause before the one repeated connect. With that connect's own timeout a
 * retried attach waits at most about 12 s longer (production 2026-12-09: an
 * attach to a running VM failed now and then, and its turn's export with it).
 */
export const WORKSPACE_ATTACH_RETRY_DELAY_MS = 1_500;

function toolCallKey(sessionId: string, modelRunToolCallId: string): string {
  return `${sessionId}\u0000${modelRunToolCallId}`;
}

/** A pause the caller's stop ends at once, as a cancellation. */
function pause(milliseconds: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => { clearTimeout(timer); reject(new WorkspaceRuntimeError("workspace_tool_cancelled")); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, milliseconds);
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, { once: true });
  });
}

/*
 * The cause of an attach refused for the VM's status, one class per status `runningSession` neither attaches to nor
 * restarts: its literal name is the record's `cause_class`, so the log tells it from a failed attach.
 */
class SandboxStatusDraining extends Error {
  constructor() { super("workspace_sandbox_status"); this.name = "SandboxStatusDraining"; }
}
class SandboxStatusPaused extends Error {
  constructor() { super("workspace_sandbox_status"); this.name = "SandboxStatusPaused"; }
}
/** A status this SDK pin does not name. */
class SandboxStatusOther extends Error {
  constructor() { super("workspace_sandbox_status"); this.name = "SandboxStatusOther"; }
}

function unattachableSandboxStatus(status: string): Error {
  return status === "draining" ? new SandboxStatusDraining() : status === "paused" ? new SandboxStatusPaused() : new SandboxStatusOther();
}

/**
 * Connects to a VM observed running or starting, once more after a short pause
 * when the connect fails. A VM that is gone and a caller that stopped end the
 * attach at once, and a start is never repeated (`connectOrStart` is the
 * caller's). The first failure warns with its cause; the last one is the
 * caller's to report.
 */
async function attachRunning(handle: SandboxHandle, signal: AbortSignal | undefined): Promise<Sandbox> {
  try {
    return await handle.connectWithTimeout(WORKSPACE_ATTACH_TIMEOUT_MS);
  } catch (error) {
    if (error instanceof SandboxNotFoundError) throw error;
    if (signal?.aborted) throw new WorkspaceRuntimeError("workspace_tool_cancelled");
    logEvent("runtime_lifecycle", { error: new WorkspaceRuntimeError("workspace_runtime_unavailable", { factsOf: error }),
      subsystem: "workspace", stage: "resume", outcome: "failed", code: "workspace_runtime_unavailable", attempt: 1,
      delay_ms: WORKSPACE_ATTACH_RETRY_DELAY_MS, action: "retry" });
    await pause(WORKSPACE_ATTACH_RETRY_DELAY_MS, signal);
    return handle.connectWithTimeout(WORKSPACE_ATTACH_TIMEOUT_MS);
  }
}

/** The SDK's typed exec timeout, by its stable code. */
function isExecTimeout(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "execTimeout";
}

function contentFreeReason(error: unknown): string {
  if (error instanceof WorkspaceRuntimeError) return error.code;
  if (error instanceof SandboxNotFoundError) return "workspace_session_lost";
  return "workspace_runtime_unavailable";
}

function publicOnlyPolicy(agentGatewayEnabled = false) {
  return {
    defaultEgress: "deny" as const,
    defaultIngress: "deny" as const,
    rules: [
      Rule.allowDns(),
      Rule.allowEgress(Destination.group("public")),
      ...(agentGatewayEnabled ? [{ ...Rule.allowEgress(Destination.group("host")),
        protocols: ["tcp" as const], ports: [{ start: RUNNER_GATEWAY_PORT, end: RUNNER_GATEWAY_PORT }] }] : [])
    ]
  };
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const size = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const output = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function boundedBytes(value: Uint8Array, maximum: number): Readonly<{
  bytes: Uint8Array;
  originalByteCount: number;
  truncated: boolean;
}> {
  if (value.byteLength <= maximum) {
    return { bytes: value, originalByteCount: value.byteLength, truncated: false };
  }
  const marker = new TextEncoder().encode("\n… workspace output truncated …\n");
  const remaining = Math.max(0, maximum - marker.byteLength);
  const head = Math.ceil(remaining / 2);
  const tail = Math.floor(remaining / 2);
  return {
    bytes: concatBytes([
      value.subarray(0, head),
      marker.subarray(0, Math.min(marker.byteLength, maximum - head - tail)),
      value.subarray(value.byteLength - tail)
    ]),
    originalByteCount: value.byteLength,
    truncated: true
  };
}

/**
 * The pinned MCP bounds each polled event separately. Share one result's
 * stdout/stderr data budget across the requested page so any valid limit fits
 * the transport; a truncated event is reported and can be polled again alone.
 */
export function execPollEventMaxBytes(limit: unknown, toolOutputMaxBytes: number): number {
  const events = typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 1 && limit <= EXEC_POLL_MAX_LIMIT
    ? limit : typeof limit === "number" ? EXEC_POLL_MAX_LIMIT : EXEC_POLL_DEFAULT_LIMIT;
  return Math.max(1, Math.floor(workspaceToolOutputDataMaxBytes(toolOutputMaxBytes) / events));
}

function boundedMcpResult(value: unknown, maximum: number, tool: WorkspaceMcpToolName): WorkspaceToolResult {
  const record = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const failure = workspaceMcpFailure(value, maximum, tool);
  if (failure) return failure;
  const content = Array.isArray(record.content) ? record.content : [];
  const chunks: Uint8Array[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const candidate = item as Record<string, unknown>;
    if (candidate.type === "text" && typeof candidate.text === "string") {
      chunks.push(new TextEncoder().encode(candidate.text));
    } else if (candidate.type === "resource_link") {
      chunks.push(new TextEncoder().encode(JSON.stringify({
        mimeType: candidate.mimeType,
        name: candidate.name,
        type: "resource_link",
        uri: candidate.uri
      })));
    }
  }
  const bounded = boundedBytes(concatBytes(chunks), maximum);
  const text = new TextDecoder().decode(bounded.bytes);
  let exitCode: number | null | undefined;
  try {
    const parsed = JSON.parse(text) as { data?: { exitCode?: unknown } };
    if (typeof parsed.data?.exitCode === "number" || parsed.data?.exitCode === null) {
      exitCode = parsed.data.exitCode;
    }
  } catch {
    // Text remains the client-safe bounded result when the official tool did
    // not return its ordinary JSON envelope.
  }
  return {
    content: [{ text, type: "text" }],
    ...(exitCode === undefined ? {} : { exitCode }),
    originalByteCount: bounded.originalByteCount,
    status: "complete",
    truncated: bounded.truncated
  };
}

/**
 * What the connection knows about an exec-session call's answer. A handle this process no longer holds (closed, or
 * started by an MCP process that is gone) is named from that fact, never from the MCP's error text; the same failure on
 * a handle it does hold stays the unspecific one.
 */
function execHandleResult(mcp: McpConnection, tool: WorkspaceMcpToolName, execSessionId: string | null, result: WorkspaceToolResult): WorkspaceToolResult {
  if (!execSessionId || !EXEC_SESSION_TOOL_SET.has(tool)) return result;
  if (tool === "sandbox_exec_close" && result.status === "complete") mcp.execs.delete(execSessionId);
  return result.errorCode === "workspace_operation_failed" && !mcp.execs.has(execSessionId)
    ? inheritWorkspaceFailureCause(result, workspaceOperationFailureResult("workspace_execution_handle_lost")) : result;
}

function execPollReportsLeaderExit(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if ((value as { isError?: unknown }).isError === true) return false;
  const content = (value as { content?: unknown }).content;
  if (!Array.isArray(content)) return false;
  for (const item of content) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const text = (item as { text?: unknown }).text;
    if (typeof text !== "string") continue;
    try {
      const parsed = JSON.parse(text) as {
        data?: { done?: unknown; error?: unknown; exitStatus?: { code?: unknown } | null }
      };
      const code = parsed.data?.exitStatus?.code;
      // In the pinned SDK, -1 also represents lost reaper notification. EOF,
      // a reader error, and a signal acknowledgement provide no exit proof.
      if (parsed.data?.done === true && parsed.data.error == null &&
        typeof code === "number" && Number.isInteger(code) && code >= 0 && code <= 255) return true;
    } catch {
      // Ignore non-JSON content.
    }
  }
  return false;
}

function execSessionIdFrom(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const content = (value as { content?: unknown }).content;
  if (!Array.isArray(content)) return null;
  for (const item of content) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const text = (item as { text?: unknown }).text;
    if (typeof text !== "string") continue;
    try {
      const parsed = JSON.parse(text) as { data?: { execSessionId?: unknown } };
      const id = parsed.data?.execSessionId;
      if (typeof id === "string" && EXEC_SESSION_ID_PATTERN.test(id)) return id;
    } catch {
      // Ignore non-JSON content.
    }
  }
  return null;
}

function readStreamBody(
  open: () => Promise<FsReadStream>,
  onFinalize?: () => Promise<void>
): ReadableStream<Uint8Array> {
  let stream: FsReadStream | null = null;
  let iterator: AsyncIterator<Uint8Array> | null = null;
  let finalized = false;
  const finalize = async () => {
    if (finalized) return;
    finalized = true;
    if (stream) await stream[Symbol.asyncDispose]().catch(() => undefined);
    await onFinalize?.().catch(() => undefined);
  };
  return new ReadableStream<Uint8Array>({
    async cancel() {
      await finalize();
    },
    async pull(controller) {
      try {
        if (!stream) {
          stream = await open();
          if (finalized) {
            await stream[Symbol.asyncDispose]().catch(() => undefined);
            return;
          }
          iterator = stream[Symbol.asyncIterator]();
        }
        const next = await iterator!.next();
        if (finalized) return;
        if (next.done) {
          await finalize();
          controller.close();
        } else {
          controller.enqueue(next.value);
        }
      } catch (error) {
        if (finalized) return;
        await finalize();
        controller.error(error);
      }
    }
  }, { highWaterMark: 0 });
}

/** Keep guest read leases alive until the receiver has verified its private copy. */
async function openSelectedFiles(sandbox: Sandbox, selection: WorkspaceFileSelection,
  outputDirectory: string, config: WorkspaceConfig, signal: AbortSignal) {
  const failed = () => new WorkspaceRuntimeError("workspace_output_export_failed");
  const paths = selection.files.map(file => `${file.root === "output" ? outputDirectory : `${WORKSPACE_ROOT}/${file.root}`}/${file.relativePath}`);
  const request = Buffer.from(JSON.stringify({ paths, fileMaxBytes: config.outputFileMaxBytes, totalMaxBytes: config.outputTotalMaxBytes }) + "\n");
  if (request.byteLength > 65536) throw new WorkspaceRuntimeError("workspace_output_limit_exceeded");
  signal.throwIfAborted();
  const handle = await sandbox.execStreamWith("/usr/bin/python3", builder => builder
    .args(["-I", "-u", "-c", SELECTED_FILE_CAPTURE_GUEST]).stdinPipe().timeout(30_000));
  let sink: Awaited<ReturnType<ExecHandle["takeStdin"]>> = null;
  let closed = false, exited = false, received = 0, pending = "";
  let pid: number | undefined;
  const abort = () => { void handle.kill().catch(() => undefined); };
  signal.addEventListener("abort", abort, { once: true });
  const close = async () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener("abort", abort);
    await readStreamWithAbort(async () => {
      if (!exited) await handle.kill().catch(() => undefined);
      await sink?.[Symbol.asyncDispose]().catch(() => undefined);
      await handle[Symbol.asyncDispose]().catch(() => undefined);
    }, AbortSignal.timeout(2_000)).catch(() => undefined);
  };
  const reply = () => readStreamWithAbort(async (): Promise<Record<string, unknown>> => {
    for (;;) {
      const newline = pending.indexOf("\n");
      if (newline >= 0) {
        const line = pending.slice(0, newline); pending = pending.slice(newline + 1);
        let value: unknown;
        try { value = JSON.parse(line); } catch { throw failed(); }
        if (!value || typeof value !== "object" || Array.isArray(value)) throw failed();
        const record = value as Record<string, unknown>;
        if (record.error === "limit") throw new WorkspaceRuntimeError("workspace_output_limit_exceeded");
        if (record.error === "timeout") throw new WorkspaceRuntimeError("workspace_tool_timeout");
        if (record.error === "source_busy") throw new WorkspaceRuntimeError("workspace_capture_source_busy");
        if (record.error === "source_invalid") throw new WorkspaceRuntimeError("workspace_capture_source_invalid");
        if (record.error === "unsupported") throw new WorkspaceRuntimeError("workspace_capture_unsupported");
        if (record.error !== undefined) throw failed();
        return record;
      }
      const event = await handle.recv();
      if (!event || event.kind === "exited") throw failed();
      if (event.kind === "started") pid = event.pid;
      if (event.kind === "stderr") throw failed();
      if (event.kind === "stdout") {
        received += event.data.byteLength;
        if (received > 64 * 1024) throw failed();
        // The helper protocol is ASCII metadata, never file bytes or names.
        pending += Buffer.from(event.data).toString("utf8");
      }
    }
  }, signal);
  try {
    signal.throwIfAborted();
    sink = await handle.takeStdin();
    if (!sink) throw failed();
    await readStreamWithAbort(() => sink!.write(request), signal);
    const initial = await reply();
    if (!Number.isSafeInteger(pid) || !pid || pid < 1 || initial.pid !== pid ||
      !Array.isArray(initial.files) || initial.files.length !== selection.files.length) throw failed();
    const descriptors = new Set<number>();
    const outputs = initial.files.map((value: unknown, index): WorkspaceOutputStream => {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw failed();
      const file = value as Record<string, unknown>;
      if (!Number.isSafeInteger(file.fd) || (file.fd as number) < 3 || (file.fd as number) > 1_048_576 || descriptors.has(file.fd as number)) throw failed();
      descriptors.add(file.fd as number);
      const source = selection.files[index]!;
      const relativePath = `${source.root}/${source.relativePath}`;
      return { byteSize: file.byteSize as number, checksum: file.checksum as string,
        mimeType: mimeTypeForFileName(source.relativePath), relativePath,
        opaqueFileId: createHash("sha256").update(relativePath).digest("hex"),
        body: readStreamBody(() => sandbox.fs().readStream(`/proc/${pid}/fd/${file.fd}`)) };
    });
    outputIdentities(outputs, config, true);
    return { outputs, close, validate: async () => {
      signal.throwIfAborted();
      await readStreamWithAbort(() => sink!.write("finish\n"), signal);
      if ((await reply()).complete !== true) throw failed();
      const status = await readStreamWithAbort(() => handle.wait(), signal);
      if (status.code !== 0) throw failed();
      exited = true;
    } };
  } catch (error) {
    await close();
    throw error;
  }
}

/**
 * Install release guides with one bounded guest helper. Failure retires only
 * that helper, never the VM. The helper publishes each file atomically from a
 * complete request; a truncated request is invalid and publishes nothing, so
 * closing its pipe during retirement or a late native settlement is harmless.
 */
async function installWorkspaceGuides(sandbox: Sandbox, imageRef: string | undefined): Promise<void> {
  const deadline = AbortSignal.timeout(GUIDE_INSTALL_TIMEOUT_MS);
  // One guide per VM serves every agent: on an image without per-agent tabs it says only the main agent may browse.
  const input = workspaceGuideInput(imageRef ? { agentKind: "subagent", imageRef } : {});
  let handle: ExecHandle | undefined;
  let sink: Awaited<ReturnType<ExecHandle["takeStdin"]>> = null;
  let abandoned = false;
  const retire = () => {
    const current = handle;
    if (!current) return;
    void readStreamWithAbort(async () => {
      await current.kill().catch(() => undefined);
      await sink?.[Symbol.asyncDispose]().catch(() => undefined);
      await current[Symbol.asyncDispose]().catch(() => undefined);
    }, AbortSignal.timeout(GUIDE_RETIRE_TIMEOUT_MS)).catch(() => undefined);
  };
  // The SDK command timeout kills the helper but does not bound its native
  // promises; a launch that settles after the deadline is retired, never used.
  const launch = Promise.resolve().then(() => sandbox.execStreamWith("/usr/bin/python3", builder => builder
    .args(["-I", "-c", INSTALL_WORKSPACE_GUIDES]).timeout(GUIDE_INSTALL_TIMEOUT_MS).stdinPipe()));
  void launch.then(late => { if (abandoned && !handle) { handle = late; retire(); } }, () => undefined);
  try {
    handle = await readStreamWithAbort(() => launch, deadline);
    sink = await readStreamWithAbort(() => handle!.takeStdin(), deadline);
    if (!sink) throw new Error("guide_stdin_unavailable");
    await readStreamWithAbort(() => sink!.write(input), deadline);
    await readStreamWithAbort(() => sink!.close(), deadline);
    const status = await readStreamWithAbort(() => handle!.wait(), deadline);
    if (status.code !== 0) throw new Error("guide_install_failed");
  } catch (error) {
    abandoned = true;
    retire();
    throw error;
  }
}

async function consumeGuestFile(
  sandbox: Sandbox, path: string, byteSize: number, consume: (chunk: Uint8Array) => void, signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();
  const stream = await sandbox.fs().readStream(path);
  let bytes = 0;
  let disposal: Promise<void> | undefined;
  const dispose = () => disposal ??= stream[Symbol.asyncDispose]().catch(() => undefined);
  const onAbort = () => { void dispose(); };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await readStreamWithAbort(async () => {
      signal?.throwIfAborted();
      const iterator = stream[Symbol.asyncIterator]();
      while (true) {
        const next = await iterator.next();
        signal?.throwIfAborted();
        if (next.done) break;
        bytes += next.value.byteLength;
        if (bytes > byteSize) throw new Error("guest_file_size_mismatch");
        consume(next.value);
      }
      if (bytes !== byteSize) throw new Error("guest_file_size_mismatch");
    }, signal);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await dispose();
  }
}

async function hashGuestFile(sandbox: Sandbox, path: string, byteSize: number, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  await consumeGuestFile(sandbox, path, byteSize, (chunk) => { hash.update(chunk); }, signal);
  return hash.digest("hex");
}

function safeChildEnvironment(): Record<string, string> {
  return Object.fromEntries(
    ["HOME", "MSB_HOME", "PATH", "TMPDIR", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME"]
      .map((name) => [name, process.env[name]])
      .filter((entry): entry is [string, string] => typeof entry[1] === "string")
  );
}

/** The pinned SDK's ReadBuffer rejects a line above maxBufferSize, then closes the transport. */
function isStdioBufferOverflow(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("ReadBuffer exceeded maximum size");
}

/** Counts pending requests so an overflow is attributed only when unambiguous. */
async function trackedMcpRequest<T>(connection: McpConnection, request: () => Promise<T>): Promise<T> {
  connection.state.inFlight += 1;
  try {
    return await request();
  } finally {
    connection.state.inFlight -= 1;
  }
}

async function openPinnedOfficialMcp(mcpVersion: string, maxBufferSize = CATALOG_MCP_BUFFER_BYTES, execHandleTtlMs?: number): Promise<McpConnection> {
  const transport = new StdioClientTransport({
    args: [MCP_BINARY],
    command: process.execPath,
    env: { ...safeChildEnvironment(), ...(execHandleTtlMs ? { MICROSANDBOX_MCP_SESSION_TTL_MS: String(execHandleTtlMs) } : {}) },
    maxBufferSize,
    stderr: "pipe"
  });
  transport.stderr?.on("data", () => undefined);
  const state: McpConnection["state"] = { closed: false, inFlight: 0, overflow: null };
  // Client.connect chains these handlers. Overflow closes the transport, so
  // the pending response is lost although the tool finished executing.
  transport.onerror = (error) => {
    if (!isStdioBufferOverflow(error)) return;
    state.closed = true;
    state.overflow ??= state.inFlight <= 1 ? "sole" : "shared";
  };
  transport.onclose = () => { state.closed = true; };
  const client = new Client({ name: "aiqsa-workspace-runner", version: "1" });
  try {
    await client.connect(transport);
    const version = client.getServerVersion()?.version;
    if (version !== mcpVersion || version !== WORKSPACE_MCP_VERSION) {
      throw new WorkspaceRuntimeError("workspace_runtime_incompatible");
    }
    const official: OfficialWorkspaceTool[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined, { timeout: 10_000 });
      for (const tool of page.tools) {
        official.push({
          description: tool.description,
          inputSchema: tool.inputSchema as Record<string, unknown>,
          name: tool.name
        });
      }
      cursor = page.nextCursor;
    } while (cursor);
    const catalog = bindOfficialWorkspaceTools({
      mcpVersion: version,
      runtimeVersion: WORKSPACE_RUNTIME_VERSION,
      tools: official
    });
    if (catalog.hash !== WORKSPACE_BOUND_TOOL_CATALOG_HASH) {
      throw new WorkspaceRuntimeError("workspace_runtime_incompatible");
    }
    return { catalog, client, execs: new Set(), transport, state };
  } catch (error) {
    await transport.close().catch(() => undefined);
    if (error instanceof WorkspaceRuntimeError) throw error;
    throw new WorkspaceRuntimeError("workspace_runtime_incompatible");
  }
}

export async function loadPinnedOfficialWorkspaceToolCatalog(): Promise<WorkspaceToolCatalog> {
  const connection = await openPinnedOfficialMcp(WORKSPACE_MCP_VERSION);
  try {
    return connection.catalog;
  } finally {
    await connection.transport.close().catch(() => undefined);
  }
}

export class MicrosandboxWorkspaceRuntime implements WorkspaceRuntime {
  private readonly sessions = new Map<string, LocalSession>();
  /**
   * Calls by session and call id, registered before the guest is looked up: an abort that arrives while the attach
   * still waits stops the call there, before anything is dispatched (review 2026-12-09).
   */
  private readonly toolCalls = new Map<string, ToolCallCancellation>();
  private readonly initializing = new Map<string, Promise<WorkspaceRuntimeSession>>();
  private skills: WorkspaceSkillRunState | undefined;

  private captures: WorkspaceOutputCaptureStore | undefined;
  private inventoryRequest: { cursor: string | undefined; promise: Promise<WorkspaceRuntimeInventoryPage> } | null = null;

  constructor(private readonly config: WorkspaceConfig, private readonly captureDirectory?: string, private readonly skillDirectory?: string) {}

  private skillState(): WorkspaceSkillRunState {
    const directory = this.skillDirectory ?? (process.env.MSB_HOME?.trim() ? join(process.env.MSB_HOME.trim(), "workspace-skills") : null);
    if (!directory) return skillPreparationFailed();
    return this.skills ??= new WorkspaceSkillRunState(directory);
  }

  private async withGuestOperation<T>(session: LocalSession, signal: AbortSignal | undefined, action: () => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    // Native fs/exec calls have no AbortSignal API. Stop this exact guest on
    // cancellation so an interrupted upload cannot outlive its receiver claim.
    let stopping: Promise<void> | undefined;
    let cleanupFailed = false;
    const abort = () => { stopping ??= session.sandbox.stopWithTimeout(10_000).catch(() => { cleanupFailed = true; }); };
    signal?.addEventListener("abort", abort, { once: true });
    let result!: T; let failed = false; let failure: unknown;
    try { result = await action(); } catch (error) { failed = true; failure = error; } finally {
      signal?.removeEventListener("abort", abort);
      await stopping;
    }
    if (cleanupFailed) throw new WorkspaceRuntimeError("workspace_execution_cleanup_failed");
    if (failed) throw failure;
    return result;
  }

  private async skillGuest(session: LocalSession, data: Record<string, unknown>, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const payload = Buffer.from(JSON.stringify(data));
    if (payload.byteLength > SKILL_RUNTIME_JSON_MAX_BYTES) return skillPreparationFailed();
    const result = await session.sandbox.execWith("/usr/bin/python3", builder => builder
      .args(["-I", "-c", WORKSPACE_SKILL_GUEST_SCRIPT]).timeout(30_000).stdinBytes(payload));
    signal?.throwIfAborted();
    if (!result.success) throw new WorkspaceRuntimeError(result.code === 67 ? "workspace_skill_bundle_limit_exceeded" : "workspace_skill_bundle_invalid");
  }

  async prepareSkillRun(input: Parameters<WorkspaceRuntime["prepareSkillRun"]>[0]) {
    input = { ...input, signal: skillOperationSignal(input.signal) };
    this.session(input.sessionId, input.runtimeSandboxId);
    return this.skillState().prepare(input, async () => {
      const session = await this.runningSession(input);
      await this.withGuestOperation(session, input.signal, () => this.skillGuest(session, { action: "reset" }, input.signal));
    }, async () => { this.session(input.sessionId, input.runtimeSandboxId); });
  }

  async installSkillBundle(input: Parameters<WorkspaceRuntime["installSkillBundle"]>[0]) {
    input = { ...input, signal: skillOperationSignal(input.signal) };
    return this.skillState().install(input, input.bundle, async present => {
      if (present) {
        // The guest already holds these bytes and other runs work in it: only the upload is drained, so a cancellation stops no VM.
        await readSkillArchive(input);
        return { workspacePath: `${WORKSPACE_SKILLS_DIRECTORY}/${input.bundle.alias}` };
      }
      const session = await this.runningSession(input);
      return this.withGuestOperation(session, input.signal, async () => {
        const archive = await readSkillArchive(input);
        parseSkillArchive(archive);
        const archivePath = `/tmp/aiqsa-skill-${randomUUID()}.tar.gz`;
        const fs = session.sandbox.fs();
        try {
          await this.skillGuest(session, { action: "stage", archivePath }, input.signal);
          const sink = await fs.writeStream(archivePath);
          try { await sink.write(archive); await sink.close(); } finally { await sink[Symbol.asyncDispose]().catch(() => undefined); }
          await this.skillGuest(session, { action: "install", alias: input.bundle.alias, archivePath,
            byteSize: input.byteSize, checksum: input.checksum }, input.signal);
          return { workspacePath: `${WORKSPACE_SKILLS_DIRECTORY}/${input.bundle.alias}` };
        } finally { await fs.remove(archivePath).catch(() => undefined); }
      });
    });
  }

  async completeSkillRunPreparation(input: Parameters<WorkspaceRuntime["completeSkillRunPreparation"]>[0]): Promise<void> {
    input = { ...input, signal: skillOperationSignal(input.signal) };
    await this.skillState().complete(input, async refs => {
      const session = await this.runningSession(input);
      await this.withGuestOperation(session, input.signal, () => this.skillGuest(session, { action: "links", aliases: refs.map(ref => ref.alias) }, input.signal));
    });
  }

  async listSessions(input: WorkspaceRuntimeInventoryInput): Promise<WorkspaceRuntimeInventoryPage> {
    if (input.signal?.aborted) throw new WorkspaceRuntimeError("workspace_tool_cancelled");
    if (this.inventoryRequest) {
      const current = this.inventoryRequest;
      const page = await current.promise;
      if (input.signal?.aborted) throw new WorkspaceRuntimeError("workspace_tool_cancelled");
      return current.cursor === input.cursor ? page : this.listSessions(input);
    }
    const promise = this.readInventoryPage(input.cursor);
    this.inventoryRequest = { cursor: input.cursor, promise };
    try {
      const page = await promise;
      if (input.signal?.aborted) throw new WorkspaceRuntimeError("workspace_tool_cancelled");
      return page;
    } finally {
      if (this.inventoryRequest?.promise === promise) this.inventoryRequest = null;
    }
  }

  private async readInventoryPage(cursor: string | undefined): Promise<WorkspaceRuntimeInventoryPage> {
    try {
      const page = await Sandbox.listWith((list) => {
        list.label("aiqsa.workspace", "true").limit(WORKSPACE_RUNTIME_INVENTORY_PAGE_SIZE);
        return cursor ? list.cursor(cursor) : list;
      });
      return {
        entries: page.sandboxes.map((sandbox) => ({
          runtimeSandboxId: sandbox.id,
          sandboxName: sandbox.name,
          state: sandbox.status
        })),
        nextCursor: page.nextCursor ?? null
      };
    } catch (error) {
      if (error instanceof WorkspaceRuntimeError) throw error;
      throw new WorkspaceRuntimeError("workspace_runtime_unavailable");
    }
  }

  private outputCaptures(): WorkspaceOutputCaptureStore {
    const directory = this.captureDirectory ?? (process.env.MSB_HOME?.trim() ? join(process.env.MSB_HOME.trim(), "workspace-outputs") : null);
    if (!directory) throw new WorkspaceRuntimeError("workspace_runtime_unavailable");
    return this.captures ??= new WorkspaceOutputCaptureStore(directory, this.config);
  }

  async health(): Promise<WorkspaceRuntimeHealth> {
    try {
      if (!isInstalled()) throw new Error("runtime_missing");
      await access("/dev/kvm", fsConstants.R_OK | fsConstants.W_OK);
      await Sandbox.list();
      let imageReady = false;
      try {
        await Image.get(this.config.imageRef);
        imageReady = true;
      } catch {
        imageReady = false;
      }
      const mcp = await this.openMcpConnection();
      await mcp.transport.close();
      return {
        agentReady: imageReady && this.config.agentGatewayEnabled === true,
        imageReady,
        mcpVersion: WORKSPACE_MCP_VERSION,
        ...(imageReady ? {} : { reasonCode: "workspace_image_unavailable" }),
        runtimeVersion: WORKSPACE_RUNTIME_VERSION,
        state: imageReady ? "ready" : "unavailable",
        virtualizationReady: true
      };
    } catch (error) {
      return {
        imageReady: false,
        mcpVersion: WORKSPACE_MCP_VERSION,
        reasonCode: contentFreeReason(error),
        runtimeVersion: WORKSPACE_RUNTIME_VERSION,
        state: "unavailable",
        virtualizationReady: false
      };
    }
  }

  async ensureSession(input: Parameters<WorkspaceRuntime["ensureSession"]>[0]): Promise<WorkspaceRuntimeSession> {
    const pending = this.initializing.get(input.sessionId);
    if (pending) {
      await pending.catch(() => undefined);
      return this.ensureSession(input);
    }
    const operation = this.initializeSession(input).finally(() => {
      if (this.initializing.get(input.sessionId) === operation) this.initializing.delete(input.sessionId);
    });
    this.initializing.set(input.sessionId, operation);
    return operation;
  }

  /**
   * Release guides are reference material, not an execution precondition. A
   * failed, late or cancelled installation never stops the guest or fails the
   * caller's tool call; concurrent operations share one installation, and a
   * failure is remembered until the VM boots again.
   */
  private async prepareGuides(session: LocalSession, signal: AbortSignal | undefined, mode: GuidePreparation): Promise<void> {
    const current = session.guides;
    const install = !current ? true
      : current.state === "installing" ? false
        : mode === "reuse" ? false
          : mode === "refresh" ? current.state === "ready"
            // Any installation begun after the observed stop ran on this boot.
            : current === mode.boot;
    const installation = install ? this.startGuideInstallation(session) : current!;
    try {
      await readStreamWithAbort(() => installation.promise, signal);
    } catch {
      // The shared installation continues and is bounded by its own deadline.
      throw new WorkspaceRuntimeError("workspace_tool_cancelled");
    }
  }

  private startGuideInstallation(session: LocalSession): GuideInstallation {
    const startedAt = Date.now();
    const installation: GuideInstallation = { state: "installing", promise: Promise.resolve() };
    installation.promise = installWorkspaceGuides(session.sandbox, session.imageRef).then(() => { installation.state = "ready"; }, () => {
      installation.state = "failed";
      logEvent("runtime_lifecycle", { subsystem: "workspace", stage: "prepare", outcome: "degraded", action: "degrade",
        code: "workspace_guides_unavailable", duration_ms: Date.now() - startedAt });
    });
    session.guides = installation;
    return installation;
  }

  private async initializeSession(input: Parameters<WorkspaceRuntime["ensureSession"]>[0]): Promise<WorkspaceRuntimeSession> {
    if (input.signal?.aborted) throw new WorkspaceRuntimeError("workspace_tool_cancelled");
    const existing = this.sessions.get(input.sessionId);
    if (existing) {
      if (
        existing.sandboxName !== input.sandboxName ||
        (input.runtimeSandboxId !== null && existing.runtimeSandboxId !== input.runtimeSandboxId)
      ) {
        throw new WorkspaceRuntimeError("workspace_runtime_incompatible");
      }
      try {
        const handle = await Sandbox.get(existing.sandboxName);
        if (handle.id !== existing.runtimeSandboxId) {
          throw new WorkspaceRuntimeError("workspace_runtime_incompatible");
        }
        const booting = ["created", "stopped", "crashed"].includes(handle.status);
        const observedGuides = existing.guides;
        const reconnected = await handle.connectOrStart({ detached: true });
        if (reconnected.id !== existing.runtimeSandboxId || reconnected.name !== existing.sandboxName) {
          throw new WorkspaceRuntimeError("workspace_runtime_incompatible");
        }
        existing.sandbox = reconnected;
        existing.imageRef ??= input.imageRef;
        await this.prepareGuides(existing, input.signal, booting ? { boot: observedGuides } : "refresh");
        return {
          runtimeSandboxId: existing.runtimeSandboxId,
          sandboxName: existing.sandboxName,
          state: "ready"
        };
      } catch (error) {
        if (error instanceof WorkspaceRuntimeError) throw error;
        if (error instanceof SandboxNotFoundError) {
          await this.closeMcp(existing);
          if (this.sessions.get(input.sessionId) === existing) this.sessions.delete(input.sessionId);
          throw new WorkspaceRuntimeError("workspace_session_lost");
        }
        throw new WorkspaceRuntimeError("workspace_session_create_failed");
      }
    }

    let sandbox: Sandbox;
    let acquired: LocalSession | undefined;
    try {
      const handle = await Sandbox.get(input.sandboxName).catch((error: unknown) => {
        if (error instanceof SandboxNotFoundError) return null;
        throw error;
      });
      if (handle) {
        if (input.runtimeSandboxId !== null && handle.id !== input.runtimeSandboxId) {
          throw new WorkspaceRuntimeError("workspace_runtime_incompatible");
        }
        sandbox = await handle.connectOrStart({ detached: true });
      } else {
        if (input.runtimeSandboxId !== null) {
          throw new WorkspaceRuntimeError("workspace_session_lost");
        }
        let builder = Sandbox.builder(input.sandboxName)
          .detached(true)
          .image(input.imageRef)
          .rootDisk(input.diskMiB)
          .cpus(input.cpus)
          .memory(input.memoryMiB)
          .workdir(WORKSPACE_PROJECT_DIRECTORY)
          // The SDK's multi-tenant floor forbids even a single host gateway.
          // Gateway-capable sessions use our fixed policy below, never guest input.
          .deploymentProfile(input.internetEnabled && this.config.agentGatewayEnabled ? "single-tenant" : "multi-tenant")
          .security("restricted")
          .idleTimeout(workspaceRuntimeIdleTimeoutSeconds(this.config))
          .labels({ "aiqsa.workspace": "true" });
        builder = input.internetEnabled
          ? builder.network((network) => network.policy(publicOnlyPolicy(this.config.agentGatewayEnabled))
            .dns((dns: InstanceType<typeof DnsBuilder>) => dns.rebindProtection(true)).trustHostCAs(false).maxConnections(256))
          : builder.network((network) => network.policy(NetworkPolicy.none()));
        sandbox = await builder.connectOrCreate();
      }
      if (sandbox.name !== input.sandboxName || (input.runtimeSandboxId !== null && sandbox.id !== input.runtimeSandboxId)) {
        throw new WorkspaceRuntimeError("workspace_runtime_incompatible");
      }
      // Retain exact cleanup authority before any fallible initialization.
      // A failed stop must not discard the only acquired runtime identity.
      acquired = {
        execOwners: new Map(),
        imageRef: input.imageRef, runtimeSandboxId: sandbox.id, sandbox, sandboxName: input.sandboxName
      };
      this.sessions.set(input.sessionId, acquired);
      if (input.signal?.aborted) throw new WorkspaceRuntimeError("workspace_tool_cancelled");
      const initialized = await sandbox.exec("mkdir", [
        "-p",
        `${WORKSPACE_ROOT}/inbox/messages`,
        WORKSPACE_PROJECT_DIRECTORY,
        `${WORKSPACE_ROOT}/output`,
        WORKSPACE_TEMP_DIRECTORY
      ]);
      if (!initialized.success) throw new Error("workspace_init_failed");
    } catch (error) {
      if (acquired) {
        try {
          await acquired.sandbox.stopWithTimeout(10_000);
        } catch (stopError) {
          // Preserve the original failure when this stop observes an exited VM.
          if (!(stopError instanceof SandboxNotRunningError)) {
            throw new WorkspaceRuntimeError("workspace_execution_cleanup_failed");
          }
        }
      }
      if (error instanceof WorkspaceRuntimeError) throw error;
      if (error instanceof SandboxNotFoundError && input.runtimeSandboxId !== null) {
        throw new WorkspaceRuntimeError("workspace_session_lost");
      }
      throw new WorkspaceRuntimeError("workspace_session_create_failed");
    }
    // Outside initialization cleanup: guides never stop the new guest.
    await this.prepareGuides(acquired!, input.signal, "reuse");
    return { runtimeSandboxId: sandbox.id, sandboxName: sandbox.name, state: "ready" };
  }

  private session(sessionId: string, runtimeSandboxId: string): LocalSession {
    const session = this.sessions.get(sessionId);
    if (!session || session.runtimeSandboxId !== runtimeSandboxId) {
      throw new WorkspaceRuntimeError("workspace_session_lost");
    }
    return session;
  }

  private async runningSession(input: Readonly<{
    runtimeSandboxId: string;
    sessionId: string;
    signal?: AbortSignal;
  }>): Promise<LocalSession> {
    if (input.signal?.aborted) throw new WorkspaceRuntimeError("workspace_tool_cancelled");
    const cached = this.sessions.get(input.sessionId);
    if (cached && cached.runtimeSandboxId !== input.runtimeSandboxId) {
      throw new WorkspaceRuntimeError("workspace_runtime_incompatible");
    }
    const sandboxName = cached?.sandboxName ?? workspaceSandboxName(input.sessionId);
    try {
      const handle = await Sandbox.get(sandboxName);
      if (handle.id !== input.runtimeSandboxId) {
        throw new WorkspaceRuntimeError("workspace_runtime_incompatible");
      }
      // One structured observation and at most one start. Never infer loss
      // from an MCP error or restart a draining/paused VM. Connecting has an
      // explicit timeout rather than an unbounded wait-for-status loop.
      const observedState = handle.status;
      const restarting = ["created", "stopped", "crashed"].includes(observedState);
      const observedGuides = this.sessions.get(input.sessionId)?.guides;
      const sandbox = observedState === "running" || observedState === "starting"
        ? await attachRunning(handle, input.signal)
        : restarting
          ? await handle.connectOrStart({ detached: true })
          : null;
      if (!sandbox) {
        throw new WorkspaceRuntimeError("workspace_runtime_unavailable", { factsOf: unattachableSandboxStatus(observedState) });
      }
      if (sandbox.id !== input.runtimeSandboxId || sandbox.name !== sandboxName) {
        throw new WorkspaceRuntimeError("workspace_runtime_incompatible");
      }
      if (input.signal?.aborted) throw new WorkspaceRuntimeError("workspace_tool_cancelled");
      // A concurrent operation may have registered this exact guest while we
      // connected; share its calls, owners and guide installation.
      const current = this.sessions.get(input.sessionId);
      const session: LocalSession = (current?.runtimeSandboxId === input.runtimeSandboxId ? current : cached) ?? {
        execOwners: new Map(),
        runtimeSandboxId: input.runtimeSandboxId,
        sandbox,
        sandboxName
      };
      session.sandbox = sandbox;
      this.sessions.set(input.sessionId, session);
      await this.prepareGuides(session, input.signal, restarting ? { boot: observedGuides } : "reuse");
      return session;
    } catch (error) {
      if (error instanceof SandboxNotFoundError) {
        if (cached) await this.closeMcp(cached);
        if (this.sessions.get(input.sessionId) === cached) this.sessions.delete(input.sessionId);
        throw new WorkspaceRuntimeError("workspace_session_lost");
      }
      if (error instanceof WorkspaceRuntimeError) throw error;
      // The runner's record of the failed request names this cause (production 2026-12-09: it was dropped here).
      throw new WorkspaceRuntimeError("workspace_runtime_unavailable", { factsOf: error });
    }
  }

  private async mcp(session: LocalSession): Promise<McpConnection> {
    if (session.mcp && !session.mcp.state.closed) return session.mcp;
    // A transport closed by overflow or process exit rejects every later
    // request with "Not connected"; replace it instead of caching it.
    this.discardClosedMcp(session, session.mcp);
    return this.openMcpOnce(session);
  }

  /**
   * One connection per holder, however many callers arrive at once. An exec handle exists only in the process that
   * started it: a second opener would replace the first, and every later poll of its commands would reach a process
   * that never heard of them, while the first process lived on unclosed.
   */
  private openMcpOnce(holder: McpHolder): Promise<McpConnection> {
    return holder.mcpOpening ??= this.openMcpConnection().then((connection) => {
      holder.mcp = connection;
      return connection;
    }).finally(() => { holder.mcpOpening = undefined; });
  }

  private discardClosedMcp(session: LocalSession, connection: McpConnection | undefined): void {
    if (!connection?.state.closed) return;
    if (session.mcp === connection) session.mcp = undefined;
    void connection.transport.close().catch(() => undefined);
  }

  private async openMcpConnection(): Promise<McpConnection> {
    // The pinned MCP forgets a quiet exec handle after 15 minutes, well inside a turn: a finished command's exit status
    // has to stay readable for as long as the guest stays up.
    return openPinnedOfficialMcp(this.config.mcpVersion, workspaceToolTransportMaxBytes(this.config.toolOutputMaxBytes),
      workspaceRuntimeIdleTimeoutSeconds(this.config) * 1_000);
  }

  async listStagedAttachments(
    input: Parameters<WorkspaceRuntime["listStagedAttachments"]>[0]
  ): Promise<readonly WorkspaceStagedAttachmentEntry[]> {
    const session = await this.runningSession(input);
    const fs = session.sandbox.fs();
    try {
      if (!input.attachments.length) return [];
      if (!(await fs.exists(WORKSPACE_INBOX_INDEX_PATH))) return [];
      const metadata = await fs.stat(WORKSPACE_INBOX_INDEX_PATH);
      if (metadata.kind !== "file" || !Number.isSafeInteger(metadata.size) || metadata.size < 1 || metadata.size > WORKSPACE_INBOX_INDEX_MAX_BYTES) return [];
      const index = new Uint8Array(metadata.size);
      let offset = 0;
      await consumeGuestFile(session.sandbox, WORKSPACE_INBOX_INDEX_PATH, metadata.size, (chunk) => {
        index.set(chunk, offset); offset += chunk.byteLength;
      }, input.signal);
      const entries = decodeWorkspaceInboxIndexAttachments(
        JSON.parse(new TextDecoder().decode(index))
      );
      if (!entries) return [];
      const staged: WorkspaceStagedAttachmentEntry[] = [];
      const indexed = new Map(entries.map((entry) => [entry.attachmentId, entry]));
      for (const entry of input.attachments) {
        input.signal?.throwIfAborted();
        const hint = indexed.get(entry.attachmentId);
        if (!hint || hint.sandboxPath !== entry.sandboxPath || hint.byteSize !== entry.byteSize || hint.checksum !== entry.checksum) continue;
        // Guest index checksums are hints. Read the actual bytes before
        // canonical application metadata can authorize reuse.
        const stat = await fs.stat(entry.sandboxPath).catch(() => null);
        if (!stat || stat.kind !== "file" || stat.size !== entry.byteSize) continue;
        try {
          const checksum = await hashGuestFile(session.sandbox, entry.sandboxPath, entry.byteSize, input.signal);
          const after = await fs.stat(entry.sandboxPath);
          if (after.kind === "file" && after.size === entry.byteSize && checksum === entry.checksum) staged.push(entry);
        } catch {
          input.signal?.throwIfAborted();
          // Restage an unreadable, replaced or changed original.
        }
      }
      return staged;
    } catch {
      input.signal?.throwIfAborted();
      return [];
    }
  }

  async stageAttachments(input: Parameters<WorkspaceRuntime["stageAttachments"]>[0]): Promise<void> {
    const session = await this.runningSession(input);
    const fs = session.sandbox.fs();
    try {
      if (input.attachments.length) {
        input.signal?.throwIfAborted();
        const capacity = await session.sandbox.execWith("/usr/bin/python3", builder => builder
          .args(["-I", "-c", "import os; s=os.statvfs('/workspace'); print(s.f_bavail*s.f_frsize)"])
          .timeout(10_000));
        input.signal?.throwIfAborted();
        const free = capacity.stdout().trim();
        if (!capacity.success || !/^\d{1,16}$/u.test(free) || !Number.isSafeInteger(Number(free))) {
          throw new Error("workspace_disk_check_failed");
        }
        const required = input.attachments.reduce((sum, attachment) => sum + attachment.byteSize, 0);
        if (required + 16 * 1024 * 1024 > Number(free)) throw new WorkspaceRuntimeError("workspace_storage_full");
      }
      if (input.outputDirectory) {
        const outputDirectory = input.outputDirectory;
        if (!outputDirectory.startsWith(`${WORKSPACE_ROOT}/output/`) ||
          outputDirectory.includes("..") || outputDirectory.includes("\\")) {
          throw new Error("output_directory_invalid");
        }
        const made = await session.sandbox.exec("mkdir", ["-p", outputDirectory]);
        if (!made.success) throw new Error("mkdir_failed");
      }
      for (const attachment of input.attachments) {
        const expectedDirectory = workspaceMessageDirectory(attachment.messageId);
        if (attachment.sandboxPath !== workspaceAttachmentPath({
          attachmentId: attachment.attachmentId,
          messageId: attachment.messageId,
          originalName: attachment.originalName
        })) {
          throw new WorkspaceRuntimeError("workspace_attachment_unavailable");
        }
        const made = await session.sandbox.exec("mkdir", ["-p", expectedDirectory]);
        if (!made.success) throw new Error("mkdir_failed");
        const temporaryPath = `${expectedDirectory}/.upload-${randomUUID()}`;
        try {
          const sink = await fs.writeStream(temporaryPath);
          const reader = attachment.body.getReader();
          const hash = createHash("sha256");
          let bytes = 0;
          try {
            while (true) {
              input.signal?.throwIfAborted();
              const chunk = await reader.read();
              if (chunk.done) break;
              bytes += chunk.value.byteLength;
              if (bytes > attachment.byteSize) throw new Error("attachment_size_mismatch");
              hash.update(chunk.value);
              await sink.write(chunk.value);
            }
            await sink.close();
          } finally {
            await reader.cancel().catch(() => undefined);
            reader.releaseLock();
            await sink[Symbol.asyncDispose]().catch(() => undefined);
          }
          if (bytes !== attachment.byteSize || !HASH_PATTERN.test(attachment.checksum) || hash.digest("hex") !== attachment.checksum) {
            throw new Error("attachment_checksum_mismatch");
          }
          input.signal?.throwIfAborted();
          await fs.rename(temporaryPath, attachment.sandboxPath);
        } finally {
          // A short transfer, disk failure or cancellation never overwrites an
          // already verified original and never leaves a partial final file.
          await fs.remove(temporaryPath).catch(() => undefined);
        }
      }
      // A Stop that won during the last transfer leaves the guest index unchanged.
      input.signal?.throwIfAborted();
      for (const manifest of input.manifests) {
        const encoded = JSON.stringify(manifest.body);
        if (new TextEncoder().encode(encoded).byteLength > 256 * 1_024) {
          throw new Error("manifest_too_large");
        }
        const directory = workspaceMessageDirectory(manifest.messageId);
        const made = await session.sandbox.exec("mkdir", ["-p", directory]);
        if (!made.success) throw new Error("mkdir_failed");
        await fs.write(workspaceMessageManifestPath(manifest.messageId), encoded);
      }
      const index = JSON.stringify(input.inboxIndex);
      if (new TextEncoder().encode(index).byteLength > 2 * 1_024 * 1_024) {
        throw new Error("index_too_large");
      }
      await fs.write(WORKSPACE_INBOX_INDEX_PATH, index);
    } catch (error) {
      if (error instanceof WorkspaceRuntimeError) throw error;
      throw new WorkspaceRuntimeError("workspace_attachment_unavailable");
    }
  }

  async syncPersonalSecrets(input: Parameters<WorkspaceRuntime["syncPersonalSecrets"]>[0]): Promise<void> {
    const session = await this.runningSession(input);
    session.secretEnvironments?.delete(input.modelRunId);
    try {
      const secrets = parseAcceptedWorkspaceSecrets(input.secrets);
      // Server-owned run values win over a saved variable of the same name.
      const environment = { ...workspaceSecretEnvironment(secrets),
        ...parseWorkspaceRunEnvironment(input.runEnvironment, RUNNER_GATEWAY_ORIGIN) };
      // The guest keeps the newest admission's plan, and the forwarder rereads the file it renames into place.
      const proxyPlan = parseWorkspaceProxyPlan(input.proxyPlan);
      const bundle = Buffer.from(JSON.stringify({ secrets, environment, guide: workspaceSecretsGuide(secrets), runId: input.modelRunId,
        ...(proxyPlan ? { proxyPlan } : {}) }));
      if (bundle.byteLength > WORKSPACE_SECRETS_GUEST_INPUT_MAX_BYTES) throw new Error("prepare_input_too_large");
      const deadline = AbortSignal.timeout(90_000);
      const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
      await this.withGuestOperation(session, signal, async () => {
        let handle: ExecHandle | undefined;
        let sink: Awaited<ReturnType<ExecHandle["takeStdin"]>> = null;
        let exited = false;
        try {
          handle = await session.sandbox.execStreamWith("/usr/bin/python3", builder => builder
            .args(["-I", "-c", INSTALL_WORKSPACE_SECRETS]).timeout(90_000).stdinPipe());
          signal.throwIfAborted();
          sink = await handle.takeStdin();
          if (!sink) throw new Error("prepare_stdin_unavailable");
          // Native stdinBytes truncates large initial payloads. Await each
          // bounded pipe write; secret bytes never enter args or output capture.
          for (let offset = 0; offset < bundle.byteLength; offset += 1024 * 1024) {
            signal.throwIfAborted();
            await sink.write(bundle.subarray(offset, offset + 1024 * 1024));
          }
          signal.throwIfAborted();
          await sink.close();
          const status = await handle.wait();
          exited = true;
          signal.throwIfAborted();
          if (status.code !== 0) throw new Error("prepare_failed");
        } finally {
          let cleanupFailed = false;
          if (handle && !exited) await handle.kill().catch(async () => {
            // Fence a failed upload before releasing its pipe: EOF could let
            // a surviving installer mutate the managed secret files.
            await session.sandbox.stopWithTimeout(10_000).catch(() => { cleanupFailed = true; });
          });
          await sink?.[Symbol.asyncDispose]().catch(() => undefined);
          await handle?.[Symbol.asyncDispose]().catch(() => undefined);
          if (cleanupFailed) throw new WorkspaceRuntimeError("workspace_execution_cleanup_failed");
        }
      });
      input.signal?.throwIfAborted();
      (session.secretEnvironments ??= new Map()).set(input.modelRunId, environment);
      if (input.boundUvCache) {
        await this.boundUvCache(session, input.signal);
        input.signal?.throwIfAborted();
      }
    } catch (error) {
      if (error instanceof WorkspaceRuntimeError && error.code === "workspace_execution_cleanup_failed") throw error;
      if (input.signal?.aborted) throw new WorkspaceRuntimeError("workspace_tool_cancelled");
      throw new WorkspaceRuntimeError("workspace_secrets_prepare_failed");
    }
  }

  /**
   * One bounded run of the fixed cache helper. Every failure is logged
   * content-free and ignored; only an unproven guest stop after cancellation
   * propagates, like every other fenced guest operation.
   */
  private async boundUvCache(session: LocalSession, signal: AbortSignal | undefined): Promise<void> {
    const startedAt = Date.now();
    let outcome: WorkspaceUvCacheBoundOutcome = "failed";
    try {
      // The SDK timeout kills the helper but does not bound its native promise.
      const result = await this.withGuestOperation(session, signal, () => readStreamWithAbort(() => session.sandbox.execWith("/bin/sh",
        builder => builder.args(["-c", BOUND_WORKSPACE_UV_CACHE]).timeout(WORKSPACE_UV_CACHE_BOUND_TIMEOUT_MS)),
      AbortSignal.timeout(WORKSPACE_UV_CACHE_BOUND_TIMEOUT_MS + 5_000)));
      if (result.success) outcome = parseWorkspaceUvCacheBoundOutcome(result.stdout());
    } catch (error) {
      if (error instanceof WorkspaceRuntimeError && error.code === "workspace_execution_cleanup_failed") throw error;
      if (signal?.aborted) return;
    }
    if (outcome === "pruned") {
      logEvent("runtime_lifecycle", { subsystem: "workspace", stage: "cleanup", outcome: "completed",
        code: "workspace_uv_cache_pruned", duration_ms: Date.now() - startedAt });
    } else if (outcome === "failed") {
      logEvent("runtime_lifecycle", { subsystem: "workspace", stage: "cleanup", outcome: "degraded", action: "skip",
        code: "workspace_uv_cache_prune_failed", duration_ms: Date.now() - startedAt });
    }
  }

  private async secretEnvironment(session: LocalSession, modelRunId: string, signal: AbortSignal): Promise<Record<string, string>> {
    const cached = session.secretEnvironments?.get(modelRunId);
    if (cached) return cached;
    for (let attempt = 1; ; attempt += 1) {
      try {
        const values = await this.readSecretEnvironment(session, modelRunId, signal);
        (session.secretEnvironments ??= new Map()).set(modelRunId, values);
        return values;
      } catch (error) {
        if (!(error instanceof WorkspaceRuntimeError) || !SECRET_ENV_TRANSIENT_FAILURES.has(error.code) || attempt >= SECRET_ENV_READ_ATTEMPTS) throw error;
        logEvent("tool_execution", { tool_kind: "workspace", stage: "admission", outcome: "degraded", action: "retry", attempt, code: error.code });
        await delay(SECRET_ENV_READ_RETRY_MS);
      }
    }
  }

  /** One read of the run's own environment. Every failure is one content-free code: no value or name leaves here. */
  private async readSecretEnvironment(session: LocalSession, modelRunId: string, signal: AbortSignal): Promise<Record<string, string>> {
    const deadline = AbortSignal.timeout(SECRET_ENV_READ_TIMEOUT_MS + 2_000);
    let result: Awaited<ReturnType<Sandbox["execWith"]>>;
    try {
      // The SDK timeout kills the helper but does not bound its native promise.
      result = await readStreamWithAbort(() => session.sandbox.execWith("/usr/bin/python3", (builder) => builder
        .args(["-I", "-c", READ_WORKSPACE_SECRET_ENV, modelRunId]).timeout(SECRET_ENV_READ_TIMEOUT_MS)), AbortSignal.any([signal, deadline]));
    } catch (error) {
      if (signal.aborted) throw new WorkspaceRuntimeError("workspace_tool_cancelled");
      throw new WorkspaceRuntimeError(deadline.aborted || isExecTimeout(error) ? "workspace_secret_env_read_timeout" : "workspace_secret_env_read_failed");
    }
    if (!result.success) {
      throw new WorkspaceRuntimeError(result.code === WORKSPACE_SECRET_ENV_EXIT.missing ? "workspace_secret_env_missing"
        : result.code === WORKSPACE_SECRET_ENV_EXIT.unreadable ? "workspace_secret_env_unreadable" : "workspace_secret_env_read_failed");
    }
    const maximum = WORKSPACE_SECRET_ENV_MAX_BYTES + WORKSPACE_RUN_ENVIRONMENT_MAX_BYTES;
    if (result.stdoutBytes().byteLength > maximum * 2) throw new WorkspaceRuntimeError("workspace_secret_env_output_limit");
    let values: unknown;
    try { values = JSON.parse(result.stdout()); } catch { throw new WorkspaceRuntimeError("workspace_secret_env_invalid"); }
    if (!values || typeof values !== "object" || Array.isArray(values) ||
      Object.entries(values).some(([name, value]) => !isWorkspaceEnvName(name) || typeof value !== "string" || value.includes("\0"))) {
      throw new WorkspaceRuntimeError("workspace_secret_env_invalid");
    }
    if (Buffer.byteLength(JSON.stringify(values), "utf8") > maximum) throw new WorkspaceRuntimeError("workspace_secret_env_output_limit");
    return Object.fromEntries(Object.entries(values).filter(([name]) => !name.startsWith(WORKSPACE_AGENT_ENV_PREFIX))) as Record<string, string>;
  }

  async loadBoundTools(input: Parameters<WorkspaceRuntime["loadBoundTools"]>[0]): Promise<WorkspaceToolCatalog> {
    return (await this.mcp(this.session(input.sessionId, input.runtimeSandboxId))).catalog;
  }

  async callBoundTool(input: Parameters<WorkspaceRuntime["callBoundTool"]>[0]): Promise<WorkspaceToolResult> {
    // The call can be cancelled by its id (`cancelToolCall`) from now on, its attach included.
    const controller = new AbortController();
    const abort = () => controller.abort(input.signal?.reason);
    if (input.signal?.aborted) abort();
    else input.signal?.addEventListener("abort", abort, { once: true });
    const key = toolCallKey(input.sessionId, input.modelRunToolCallId);
    const call: ToolCallCancellation = { controller, modelRunId: input.modelRunId, runtimeSandboxId: input.runtimeSandboxId };
    this.toolCalls.set(key, call);
    try {
      return await this.callRegisteredTool(input, controller);
    } finally {
      input.signal?.removeEventListener("abort", abort);
      if (this.toolCalls.get(key) === call) this.toolCalls.delete(key);
    }
  }

  private async callRegisteredTool(input: Parameters<WorkspaceRuntime["callBoundTool"]>[0], controller: AbortController): Promise<WorkspaceToolResult> {
    if (!workspaceToolIsAllowed(input.originalName)) {
      throw new WorkspaceRuntimeError("workspace_runtime_incompatible");
    }
    // An argument the catalog hides is refused before the guest is even looked up, as an error the model can correct.
    const hiddenArgument = workspaceHiddenArgumentRefusal(input.originalName, input.arguments);
    if (hiddenArgument) {
      logEvent("tool_execution", { tool_kind: "workspace", stage: "admission", outcome: "failed",
        code: hiddenArgument.errorCode, operation: input.originalName });
      return hiddenArgument;
    }
    // A call refused before dispatch: one runner record of its operation and
    // state cause, which the app also receives beside the error's code.
    const refused = (error: unknown, cause: WorkspaceFailureCause | undefined): never => {
      if (cause !== undefined && typeof error === "object" && error !== null) retainWorkspaceFailureCause(error, cause);
      const facts = workspaceToolFailure(error);
      logEvent("tool_execution", { error, tool_kind: "workspace", stage: "admission",
        outcome: facts.reason === "cancelled" ? "cancelled" : "failed", ...facts, operation: input.originalName });
      throw error;
    };
    // Only this preflight can mint a retryable no-dispatch proof. Anything
    // thrown by callTool below is an ambiguous dispatch and never upgraded.
    const session = await this.runningSession({ ...input, signal: controller.signal }).catch((error: unknown) => {
      // The guest is gone, or could not be reached or started.
      if (error instanceof WorkspaceRuntimeError && error.code === "workspace_session_lost") {
        return refused(new WorkspaceRuntimeError("workspace_session_lost_before_dispatch"), "state_sandbox_unavailable");
      }
      return refused(error, error instanceof WorkspaceRuntimeError && error.code === "workspace_runtime_unavailable"
        ? "state_sandbox_unavailable" : undefined);
    });
    // The pinned MCP process could not be opened.
    const mcp = await this.mcp(session).catch((error: unknown) => refused(error, "state_mcp_unavailable"));
    const execSessionId = typeof input.arguments.execSessionId === "string"
      ? input.arguments.execSessionId
      : null;
    if (EXEC_SESSION_TOOL_SET.has(input.originalName)) {
      // The process-local owner map is a cache; the application's durable
      // registry is the authority and may legitimately address an execution
      // this runner process never started (after a restart).
      const cachedOwner = execSessionId ? session.execOwners.get(execSessionId) : undefined;
      if (!execSessionId || (cachedOwner !== undefined && cachedOwner.modelRunId !== input.modelRunId)) {
        throw new WorkspaceRuntimeError("workspace_runtime_incompatible");
      }
    }

    const observeAbort = observeWorkspaceAbort();
    const requestTimeoutMs = this.config.syncToolTimeoutSeconds * 1_000 + 5_000;
    const onAbort = () => observeAbort({ stage: "delivery", deadline_kind: "sdk_request", timeout_ms: requestTimeoutMs,
      abort_source: input.signal?.aborted && controller.signal.reason === input.signal.reason ? "parent_signal" : "unknown" });
    controller.signal.addEventListener("abort", onAbort, { once: true });
    if (input.signal?.aborted) observeAbort({ stage: "before_start", abort_source: "unknown", deadline_kind: "sdk_request", timeout_ms: requestTimeoutMs });
    let finishRequest: ReturnType<typeof beginWorkspaceToolStage> | undefined;
    try {
      const argumentsWithIdentity = injectWorkspaceToolArguments({
        arguments: input.arguments,
        originalName: input.originalName,
        sandboxName: session.sandboxName
      });
      if (["sandbox_shell", "sandbox_exec", "sandbox_exec_start"].includes(input.originalName)) {
        const environment = await this.secretEnvironment(session, input.modelRunId, controller.signal);
        const requested = argumentsWithIdentity.env;
        if (requested !== undefined && (!requested || typeof requested !== "object" || Array.isArray(requested) ||
          Object.keys(requested).some(isReservedWorkspaceEnvName))) {
          // The coordinator refuses reserved names visibly; any other caller is refused here, before dispatch.
          throw new WorkspaceRuntimeError("workspace_runtime_incompatible");
        }
        if (input.invocationId !== undefined && !isWorkspaceCodeInvocationId(input.invocationId)) {
          throw new WorkspaceRuntimeError("workspace_runtime_incompatible");
        }
        // The invocation id reaches this command alone, never the saved environment file.
        const invocation = input.invocationId ? { [WORKSPACE_CODE_INVOCATION_ENV]: input.invocationId } : {};
        argumentsWithIdentity.env = { ...WORKSPACE_GUEST_COMMAND_DEFAULTS, ...environment,
          ...(requested as Record<string, unknown> | undefined), ...invocation,
          ...(input.agent ? workspaceAgentEnvironment(input.agent) : {}) };
        // Every command runs inside its agent's cgroup, so a run's end can stop exactly its processes.
        Object.assign(argumentsWithIdentity, workspaceAgentLaunchArguments(input.originalName, argumentsWithIdentity,
          input.agent ? workspaceAgentId(input.agent) : WORKSPACE_UNATTRIBUTED_AGENT_ID));
      }
      const boundedArguments = input.originalName === "sandbox_shell" || input.originalName === "sandbox_exec"
        ? {
            ...argumentsWithIdentity,
            maxBytes: this.config.toolOutputMaxBytes,
            timeoutMs: this.config.syncToolTimeoutSeconds * 1_000
          }
        : input.originalName === "sandbox_exec_start"
          ? {
              ...argumentsWithIdentity,
              maxBytes: this.config.toolOutputMaxBytes,
              timeoutMs: this.config.turnTimeoutSeconds * 1_000
            }
          : input.originalName === "sandbox_exec_poll"
            ? { ...argumentsWithIdentity, maxBytes: execPollEventMaxBytes(argumentsWithIdentity.limit, this.config.toolOutputMaxBytes) }
            : input.originalName === "sandbox_fs_read"
              ? { ...argumentsWithIdentity, maxBytes: this.config.toolOutputMaxBytes }
              : argumentsWithIdentity;
      if (input.signal?.aborted || controller.signal.aborted) {
        throw new WorkspaceRuntimeError("workspace_tool_cancelled");
      }
      const toolTimeoutMs = input.originalName === "sandbox_shell" || input.originalName === "sandbox_exec"
        ? this.config.syncToolTimeoutSeconds * 1_000 : input.originalName === "sandbox_exec_start" ? this.config.turnTimeoutSeconds * 1_000 : undefined;
      logEvent("tool_deadline", { tool_kind: "workspace", configured_timeout_ms: toolTimeoutMs, effective_timeout_ms: toolTimeoutMs,
        request_timeout_ms: requestTimeoutMs });
      finishRequest = beginWorkspaceToolStage("request", input.originalName);
      const result = await trackedMcpRequest(mcp, () => mcp.client.callTool({
        arguments: boundedArguments,
        name: input.originalName
      }, undefined, {
        maxTotalTimeout: requestTimeoutMs,
        signal: controller.signal,
        timeout: requestTimeoutMs
      }));
      if (input.originalName === "sandbox_exec_start") {
        const failure = workspaceMcpFailure(result, this.config.toolOutputMaxBytes, input.originalName);
        if (failure) {
          finishRequest({ outcome: "failed", code: failure.errorCode, reason: workspaceFailureCause(failure) });
          return failure;
        }
        const id = execSessionIdFrom(result);
        if (!id) throw new WorkspaceRuntimeError("workspace_runtime_incompatible");
        session.execOwners.set(id, { agentId: input.agent ? workspaceAgentId(input.agent) : WORKSPACE_UNATTRIBUTED_AGENT_ID,
          modelRunId: input.modelRunId });
        mcp.execs.add(id);
        const normalized = { ...boundedMcpResult(result, this.config.toolOutputMaxBytes, input.originalName), execSessionId: id };
        finishRequest({ outcome: normalized.status === "error" ? "failed" : "completed", code: normalized.errorCode });
        return normalized;
      }
      // Closing an MCP observation cannot discharge descendant ownership.
      const normalized = execHandleResult(mcp, input.originalName, execSessionId,
        boundedMcpResult(result, this.config.toolOutputMaxBytes, input.originalName));
      finishRequest({ outcome: normalized.status === "error" ? "failed" : "completed", code: normalized.errorCode,
        reason: normalized.status === "error" ? workspaceFailureCause(normalized) : undefined });
      return normalized;
    } catch (error) {
      const timedOut = error instanceof McpError && error.code === ErrorCode.RequestTimeout;
      if (timedOut) observeAbort({ stage: "delivery", abort_source: "workspace_deadline", deadline_kind: "sdk_request", timeout_ms: requestTimeoutMs });
      // Only the sole in-flight request can own the oversized line. Concurrent
      // calls lost with the same transport keep an unknown outcome.
      const overflowed = !controller.signal.aborted && !(error instanceof WorkspaceRuntimeError) &&
        mcp.state.overflow === "sole";
      // How the channel to the pinned MCP failed, from the SDK's typed codes only.
      const cause: WorkspaceFailureCause | undefined = error instanceof WorkspaceRuntimeError || controller.signal.aborted ? undefined
        : timedOut ? "transport_timeout" : overflowed ? "transport_output_limit"
          : error instanceof McpError && error.code === ErrorCode.ConnectionClosed ? "transport_closed"
            : error instanceof McpError && error.code === ErrorCode.InvalidParams ? "transport_invalid_request" : "transport_other";
      const facts = timedOut ? { code: "workspace_tool_timeout", reason: "deadline" as const }
        : overflowed ? { code: "workspace_tool_output_limit_exceeded", reason: "safety_limit" as const } : workspaceToolFailure(error);
      const reason = facts.reason === undefined || facts.reason === "unknown" ? cause ?? facts.reason : facts.reason;
      const outcome = controller.signal.aborted || facts.reason === "cancelled" ? "cancelled" : "failed";
      if (finishRequest) finishRequest({ outcome, ...facts, reason });
      else logEvent("tool_execution", { error, tool_kind: "workspace", stage: "admission", outcome, ...facts, reason,
        operation: input.originalName });
      this.discardClosedMcp(session, mcp);
      if (error instanceof WorkspaceRuntimeError) throw error;
      if (controller.signal.aborted) throw new WorkspaceRuntimeError("workspace_tool_cancelled");
      if (overflowed) throw retainWorkspaceFailureCause(new WorkspaceRuntimeError("workspace_tool_output_limit_exceeded"), cause);
      if (timedOut) throw retainWorkspaceFailureCause(new WorkspaceRuntimeError("workspace_tool_timeout"), cause);
      if (error instanceof McpError && error.code === ErrorCode.InvalidParams) {
        throw retainWorkspaceFailureCause(new WorkspaceRuntimeError("workspace_request_invalid"), cause);
      }
      throw retainWorkspaceFailureCause(new WorkspaceRuntimeError("workspace_tool_outcome_unknown"), cause);
    } finally {
      controller.signal.removeEventListener("abort", onAbort);
    }
  }

  async cancelToolCall(input: Parameters<WorkspaceRuntime["cancelToolCall"]>[0]): Promise<void> {
    // First, before the session lookup: a call still attaching may run where this runner holds no session yet.
    const call = this.toolCalls.get(toolCallKey(input.sessionId, input.modelRunToolCallId));
    if (call?.modelRunId === input.modelRunId && call.runtimeSandboxId === input.runtimeSandboxId) call.controller.abort();
    const session = this.session(input.sessionId, input.runtimeSandboxId);
    // Best effort only: the application's terminal settlement proves
    // quiescence through the durable registry and falls back to a VM stop.
    await this.terminateExecutionIds(session, this.cachedExecutionIds(session, input.modelRunId))
      .catch(() => undefined);
  }

  /**
   * The live browser channel (`browserLiveChannel.ts`): the guest's streamer on its own MCP connection, so a frame
   * stream neither shares the agent's transport nor stays in that MCP's memory, and the connection closes a minute
   * after the last streamer. Only a guest this runner holds: nothing here starts, resumes or reconnects one, and a
   * streamer answers only the run that started it. No request is logged; failures surface as codes.
   */
  async browserLive(input: WorkspaceBrowserLiveRequest): Promise<WorkspaceBrowserLiveReply> {
    const session = this.sessions.get(input.sessionId);
    if (!session || session.runtimeSandboxId !== input.runtimeSandboxId) throw new WorkspaceRuntimeError("workspace_session_lost");
    if (input.signal?.aborted) throw new WorkspaceRuntimeError("workspace_tool_cancelled");
    const live: LiveChannel = session.live ??= { execs: new Map<string, string>() };
    if (input.action !== "start" && live.execs.get(input.execSessionId) !== input.modelRunId) {
      throw new WorkspaceRuntimeError("workspace_runtime_incompatible");
    }
    if (live.idle) {
      clearTimeout(live.idle);
      live.idle = undefined;
    }
    try {
      const open = live.mcp;
      if (open?.state.closed) void open.transport.close().catch(() => undefined);
      const mcp = open && !open.state.closed ? open : await this.openMcpOnce(live);
      const deadline = AbortSignal.timeout(WORKSPACE_BROWSER_LIVE_LIMITS.requestTimeoutMs);
      const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
      const call = async (name: WorkspaceMcpToolName, args: Record<string, unknown>) => {
        try {
          return browserLiveMcpData(await trackedMcpRequest(mcp, () => mcp.client.callTool({ arguments: args, name }, undefined,
            { maxTotalTimeout: WORKSPACE_BROWSER_LIVE_LIMITS.requestTimeoutMs, signal, timeout: WORKSPACE_BROWSER_LIVE_LIMITS.requestTimeoutMs })));
        } catch {
          if (input.signal?.aborted) throw new WorkspaceRuntimeError("workspace_tool_cancelled");
          throw new WorkspaceRuntimeError(deadline.aborted ? "workspace_tool_timeout" : "workspace_runtime_unavailable");
        }
      };
      switch (input.action) {
        case "start": {
          const data = await call("sandbox_exec_start", { name: session.sandboxName, command: WORKSPACE_BROWSER_LIVE_COMMAND.command,
            args: [...WORKSPACE_BROWSER_LIVE_COMMAND.args], stdin: input.stdin, timeoutMs: this.config.turnTimeoutSeconds * 1_000 });
          const id = typeof data?.execSessionId === "string" && EXEC_SESSION_ID_PATTERN.test(data.execSessionId) ? data.execSessionId : null;
          if (!id) throw new WorkspaceRuntimeError("workspace_runtime_unavailable");
          live.execs.set(id, input.modelRunId);
          return { action: "start", execSessionId: id };
        }
        case "poll": {
          const limit = WORKSPACE_BROWSER_LIVE_LIMITS.pollEvents;
          const data = await call("sandbox_exec_poll", { execSessionId: input.execSessionId, cursor: input.cursor, limit,
            maxBytes: execPollEventMaxBytes(limit, this.config.toolOutputMaxBytes) });
          if (!data) throw new WorkspaceRuntimeError("workspace_runtime_unavailable");
          return browserLivePollReply(data, input.cursor);
        }
        case "write": {
          if (!await call("sandbox_exec_write_stdin", { execSessionId: input.execSessionId, data: input.data })) {
            throw new WorkspaceRuntimeError("workspace_runtime_unavailable");
          }
          return { action: "write" };
        }
        case "close": {
          const id = input.execSessionId;
          // Its stdin closes: the streamer ends by itself; one that lingers is killed. Its output goes with the handle.
          await call("sandbox_exec_write_stdin", { execSessionId: id, data: "", close: true }).catch(() => null);
          const ended = async () => (await call("sandbox_exec_poll", { execSessionId: id, cursor: Number.MAX_SAFE_INTEGER, limit: 1,
            maxBytes: 1 }).catch(() => null))?.done === true;
          let exited = false;
          for (const until = Date.now() + WORKSPACE_BROWSER_LIVE_LIMITS.closeGraceMs; !exited && Date.now() < until;) {
            exited = await ended();
            if (!exited) await delay(100);
          }
          if (!exited) {
            await call("sandbox_exec_signal", { execSessionId: id, signal: "kill" }).catch(() => null);
            await delay(200);
            exited = await ended();
          }
          await call("sandbox_exec_close", { execSessionId: id }).catch(() => null);
          live.execs.delete(id);
          return { action: "close", exited };
        }
        default:
          throw new WorkspaceRuntimeError("workspace_runtime_incompatible");
      }
    } finally {
      if (live.execs.size === 0 && session.live === live) {
        live.idle = setTimeout(() => {
          if (session.live !== live || live.execs.size > 0) return;
          session.live = undefined;
          void live.mcp?.transport.close().catch(() => undefined);
        }, 60_000);
        live.idle.unref?.();
      }
    }
  }

  private cachedExecutionIds(session: LocalSession, modelRunId: string): string[] {
    return [...session.execOwners.entries()]
      .filter(([, owner]) => owner.modelRunId === modelRunId)
      .map(([id]) => id);
  }

  /**
   * Observe the leader after TERM and KILL before releasing its handle.
   * The pinned MCP cannot certify escaped/background descendants even after
   * leader exit. Only the agent's process proof can discharge that ownership;
   * without it the durable owner still requires an exact VM stop.
   */
  private async terminateExecutionIds(
    session: LocalSession,
    ids: readonly string[],
    signal?: AbortSignal
  ): Promise<readonly WorkspaceExecutionTermination[]> {
    if (ids.length === 0) return [];
    const unknown = ids.map((runtimeExecSessionId) => ({ outcome: "unknown" as const, runtimeExecSessionId }));
    // Do not turn a large registry into minutes of sequential signal timeouts.
    // The VM fallback covers all commands regardless of batch size.
    if (ids.length > 32 || signal?.aborted) return unknown;
    const mcp = await this.mcp(session);
    const deadline = AbortSignal.timeout(10_000);
    const operationSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const call = (name: WorkspaceMcpToolName, args: Record<string, unknown>) =>
      operationSignal.aborted ? Promise.resolve(null) :
        trackedMcpRequest(mcp, () => mcp.client.callTool({ arguments: args, name }, undefined, { signal: operationSignal, timeout: 2_000 }))
        .then((result) => result.isError !== true ? result : null)
        .catch(() => null);
    await Promise.all(ids.map((execSessionId) => call("sandbox_exec_signal", { execSessionId, signal: "term" })));
    await delay(1_000);
    // Exit proof needs only status; output bytes would only consume the transport budget.
    const poll = (execSessionId: string) => call("sandbox_exec_poll", { execSessionId, limit: 1, maxBytes: 1 });
    await Promise.all(ids.map(async (execSessionId) => {
      let exited = execPollReportsLeaderExit(await poll(execSessionId));
      if (!exited) {
        await call("sandbox_exec_signal", { execSessionId, signal: "kill" });
        await delay(1_000);
        exited = execPollReportsLeaderExit(await poll(execSessionId));
      }
      if (exited && await call("sandbox_exec_close", { execSessionId })) mcp.execs.delete(execSessionId);
    }));
    const owners = new Map(ids.map((id) => [id, session.execOwners.get(id)]));
    const agents = new Set([...owners.values()].flatMap((owner) => owner ? [owner.agentId] : []));
    const closedAgents = new Set<string>();
    await Promise.all([...agents].map(async (agentId) => {
      const result = await this.stopAgentProcesses(session, agentId, signal);
      if (result.outcome === "closed") closedAgents.add(agentId);
    }));
    return ids.map<WorkspaceExecutionTermination>((runtimeExecSessionId) => ({ runtimeExecSessionId,
      outcome: closedAgents.has(owners.get(runtimeExecSessionId)?.agentId ?? "") ? "closed" : "unknown" }));
  }

  async terminateExecutions(input: Parameters<WorkspaceRuntime["terminateExecutions"]>[0]) {
    const session = this.session(input.sessionId, input.runtimeSandboxId);
    return this.terminateExecutionIds(
      session,
      input.executions.map((execution) => execution.runtimeExecSessionId),
      input.signal
    );
  }

  /**
   * One bounded run of the fixed agent stop helper (`agentProcessGuest.ts`) on a guest that already runs. A
   * cancellation abandons the wait, never the VM: any failure proves nothing and the caller stops the VM itself.
   */
  async terminateAgentProcesses(
    input: Parameters<NonNullable<WorkspaceRuntime["terminateAgentProcesses"]>>[0]
  ): Promise<WorkspaceAgentProcessTermination> {
    const session = this.session(input.sessionId, input.runtimeSandboxId);
    return this.stopAgentProcesses(session, input.agentId, input.signal);
  }

  private async stopAgentProcesses(session: LocalSession, agentId: string, signal?: AbortSignal): Promise<WorkspaceAgentProcessTermination> {
    const request = workspaceAgentStopRequest(agentId);
    signal?.throwIfAborted();
    try {
      const deadline = AbortSignal.timeout(WORKSPACE_AGENT_STOP_TIMEOUT_MS + 2_000);
      const result = await readStreamWithAbort(() => session.sandbox.execWith("/usr/bin/python3", (builder) => builder
        .args(["-I", "-c", WORKSPACE_AGENT_STOP_GUEST_SCRIPT]).timeout(WORKSPACE_AGENT_STOP_TIMEOUT_MS).stdinBytes(request)),
      signal ? AbortSignal.any([signal, deadline]) : deadline);
      if (!result.success || result.stdoutBytes().byteLength > 256) return { outcome: "unknown" };
      const stopped = parseWorkspaceAgentStopOutcome(result.stdout());
      if (stopped.outcome === "closed") {
        for (const [id, owner] of session.execOwners) {
          if (owner.agentId === agentId) session.execOwners.delete(id);
        }
      }
      // A leader exit or handle disposal cannot discharge an unproven descendant.
      return stopped;
    } catch {
      return { outcome: "unknown" };
    }
  }

  async collectOutputs(input: Parameters<WorkspaceRuntime["collectOutputs"]>[0]): Promise<WorkspaceOutputCollection> {
    const selection = selectedCaptureRequest(input, this.config.outputMaxFiles);
    if (selection) {
      const deadline = AbortSignal.timeout(30_000);
      const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
      let source: Awaited<ReturnType<typeof openSelectedFiles>> | undefined;
      try {
        return await this.outputCaptures().collect({ ...input, selection, signal }, async () => {
          // Lookup never restarts the VM or reopens a mutable source path.
          const session = await this.runningSession({ ...input, signal });
          source = await openSelectedFiles(session.sandbox, selection, input.outputDirectory, this.config, signal);
          return source.outputs;
        }, () => source!.validate(), input.signal ?? null);
      } catch (error) {
        if (input.signal?.aborted) throw new WorkspaceRuntimeError("workspace_tool_cancelled");
        if (deadline.aborted) throw new WorkspaceRuntimeError("workspace_tool_timeout");
        if (error instanceof WorkspaceRuntimeError) throw error;
        throw new WorkspaceRuntimeError("workspace_output_export_failed", { factsOf: error });
      } finally { await source?.close(); }
    }
    if (input.capture) {
      await this.runningSession(input);
      return this.outputCaptures().collect(input, () => this.collectCurrentOutputs(input));
    }
    return this.collectCurrentOutputs(input);
  }

  async collectBrowserSessions(input: Parameters<WorkspaceRuntime["collectBrowserSessions"]>[0]): ReturnType<WorkspaceRuntime["collectBrowserSessions"]> {
    const session = await this.runningSession(input);
    const terminated = await this.terminateExecutionIds(session, this.cachedExecutionIds(session, input.modelRunId), input.signal);
    if (terminated.some((entry) => entry.outcome === "unknown")) throw new WorkspaceRuntimeError("workspace_execution_cleanup_failed");
    const files: WorkspaceOutputStream[] = [];
    const skipped: WorkspaceBrowserSkipCode[] = [];
    let offeredBytes = 0;
    const listed = await session.sandbox.execWith("/usr/bin/python3", (builder) => builder.args(["-I", "-c", LIST_WORKSPACE_BROWSER_SESSIONS]).timeout(10_000));
    input.signal?.throwIfAborted();
    if (!listed.success || listed.stdoutBytes().byteLength > 256 * 1024) return { files, skipped: ["browser_session_read_failed"] };
    let listing: { invalid?: boolean; failed?: boolean; overflow?: boolean; entries?: Array<{ name: string; size: number; file: boolean }> };
    try { listing = JSON.parse(listed.stdout()); } catch { return { files, skipped: ["browser_session_read_failed"] }; }
    if (!listing || !Array.isArray(listing.entries) || listing.entries.length > 128 || listing.failed) return { files, skipped: ["browser_session_read_failed"] };
    if (listing.invalid) return { files, skipped: ["browser_session_invalid"] };
    if (listing.overflow) skipped.push("browser_session_limit");
    for (const entry of listing.entries.sort((a, b) => String(a?.name).localeCompare(String(b?.name)))) {
      input.signal?.throwIfAborted();
      if (!entry || !entry.file || !isWorkspaceBrowserSessionFilename(entry.name) || !Number.isSafeInteger(entry.size) || entry.size < 1) {
        skipped.push("browser_session_invalid"); continue;
      }
      if (entry.size > WORKSPACE_BROWSER_SESSION_MAX_BYTES) { skipped.push("browser_session_too_large"); continue; }
      if (files.length >= WORKSPACE_BROWSER_SESSION_MAX_COUNT) { skipped.push("browser_session_limit"); continue; }
      // Hash and offer no more than one save can store.
      if (offeredBytes + entry.size > WORKSPACE_BROWSER_SESSION_TOTAL_MAX_BYTES) { skipped.push("browser_session_total_limit"); continue; }
      const path = workspaceBrowserSessionPath(entry.name);
      try {
        const checksum = await hashGuestFile(session.sandbox, path, entry.size, input.signal);
        files.push({ byteSize: entry.size, checksum, body: readStreamBody(() => session.sandbox.fs().readStream(path)),
          mimeType: "application/json", relativePath: entry.name,
          opaqueFileId: createHash("sha256").update(`${session.runtimeSandboxId}\0${input.modelRunId}\0browser\0${entry.name}`).digest("hex") });
        offeredBytes += entry.size;
      } catch {
        input.signal?.throwIfAborted();
        skipped.push("browser_session_read_failed");
      }
    }
    return { files, skipped };
  }

  async releaseOutputCapture(input: Parameters<NonNullable<WorkspaceRuntime["releaseOutputCapture"]>>[0]): Promise<void> {
    await this.outputCaptures().release(input);
  }

  private async collectCurrentOutputs(input: Parameters<WorkspaceRuntime["collectOutputs"]>[0]): Promise<WorkspaceOutputCollection> {
    const session = await this.runningSession(input);
    const quiesced = await this.terminateExecutionIds(
      session,
      this.cachedExecutionIds(session, input.modelRunId),
      input.signal
    ).catch(() => null);
    if (!quiesced || quiesced.some((result) => result.outcome === "unknown")) {
      throw new WorkspaceRuntimeError("workspace_execution_cleanup_failed");
    }
    const fs = session.sandbox.fs();
    const files: Array<{ byteSize: number; path: string; relativePath: string }> = [];
    const outputPrefix = `${input.outputDirectory.replace(/\/+$/u, "")}/`;
    const maximumTraversedEntries = Math.max(256, this.config.outputMaxFiles * 16);
    let traversedEntries = 0;
    const skipped: Partial<Record<WorkspaceOutputSkipReason, number>> = {};
    const visit = async (directory: string) => {
      for (const entry of await fs.list(directory)) {
        traversedEntries += 1;
        if (traversedEntries > maximumTraversedEntries) {
          throw new WorkspaceRuntimeError("workspace_output_limit_exceeded");
        }
        if (files.length > this.config.outputMaxFiles) {
          throw new WorkspaceRuntimeError("workspace_output_limit_exceeded");
        }
        const path = entry.path.startsWith("/") ? entry.path : `${directory}/${entry.path}`;
        if (!path.startsWith(outputPrefix)) {
          throw new WorkspaceRuntimeError("workspace_output_export_failed");
        }
        const relativePath = path.slice(outputPrefix.length);
        if (!isSafeWorkspaceRelativePath(relativePath)) {
          throw new WorkspaceRuntimeError("workspace_output_export_failed");
        }
        if (entry.kind === "directory") {
          await visit(path);
          continue;
        }
        // A link (to a file or a directory) or a socket, FIFO or device is
        // never followed, traversed, hashed or read. It is counted by reason
        // so the run says what it left out; the other files still export.
        if (entry.kind === "symlink" || entry.kind === "other") {
          const reason = entry.kind === "symlink" ? "link" : "special";
          skipped[reason] = (skipped[reason] ?? 0) + 1;
          continue;
        }
        if (entry.kind !== "file") {
          throw new WorkspaceRuntimeError("workspace_output_export_failed");
        }
        if (!Number.isSafeInteger(entry.size) || entry.size < 0) {
          throw new WorkspaceRuntimeError("workspace_output_export_failed");
        }
        // Empty regular files (for example Python package markers) have no
        // attachment payload. Keep exporting the other files; archives retain
        // any empty members they contain.
        if (entry.size === 0) continue;
        files.push({ byteSize: entry.size, path, relativePath });
      }
    };
    try {
      if (!(await fs.exists(input.outputDirectory))) return [];
      await visit(input.outputDirectory);
      const total = files.reduce((sum, file) => sum + file.byteSize, 0);
      if (
        files.length > this.config.outputMaxFiles ||
        total > this.config.outputTotalMaxBytes ||
        files.some((file) => file.byteSize > this.config.outputFileMaxBytes)
      ) {
        throw new WorkspaceRuntimeError("workspace_output_limit_exceeded");
      }
      const outputs: WorkspaceOutputStream[] = [];
      for (const file of files.sort((a, b) => a.relativePath.localeCompare(b.relativePath))) outputs.push({
        byteSize: file.byteSize,
        checksum: await hashGuestFile(session.sandbox, file.path, file.byteSize, input.signal),
        body: readStreamBody(() => fs.readStream(file.path)),
        mimeType: mimeTypeForFileName(file.relativePath),
        opaqueFileId: createHash("sha256")
          .update(`${session.runtimeSandboxId}\0${input.modelRunId}\0${file.relativePath}`)
          .digest("hex"),
        relativePath: file.relativePath
      });
      return workspaceOutputCollection(outputs, skipped);
    } catch (error) {
      if (error instanceof WorkspaceRuntimeError) throw error;
      throw new WorkspaceRuntimeError("workspace_output_export_failed", { factsOf: error });
    }
  }

  async createProjectArchive(input: Parameters<WorkspaceRuntime["createProjectArchive"]>[0]): Promise<WorkspaceOutputStream> {
    const session = await this.runningSession(input);
    const archivePath = `${WORKSPACE_TEMP_DIRECTORY}/workspace-export-${createHash("sha256")
      .update(`${input.sessionId}\0${Date.now()}`)
      .digest("hex")}.tar.gz`;
    const output = await session.sandbox.exec("bash", [
      "-c",
      PROJECT_ARCHIVE_COMMAND,
      "aiqsa-workspace-archive",
      archivePath,
      WORKSPACE_PROJECT_DIRECTORY
    ]).catch(() => null);
    if (!output?.success) {
      // Exit 66 is reserved by PROJECT_ARCHIVE_COMMAND for device/socket
      // entries; keep that distinction for the client-safe status.
      throw new WorkspaceRuntimeError(output?.code === 66 ? "workspace_archive_invalid" : "workspace_output_export_failed");
    }
    const metadata = await session.sandbox.fs().stat(archivePath);
    if (
      metadata.kind !== "file" ||
      metadata.size <= 0 ||
      metadata.size > this.config.outputTotalMaxBytes
    ) {
      await session.sandbox.fs().remove(archivePath).catch(() => undefined);
      throw new WorkspaceRuntimeError("workspace_archive_limit_exceeded");
    }
    if (input.restorable) {
      // A continuation seed must be restorable: prove the restore bounds and
      // structure in the guest before any stored checkpoint can become READY.
      const limits = projectArchiveLimits(this.config);
      const verified = await session.sandbox.exec("python3", ["-c", PROJECT_RESTORE_SCRIPT, archivePath, WORKSPACE_PROJECT_DIRECTORY,
        String(limits.maxBytes), String(limits.maxEntries), "verify"]).catch(() => null);
      if (!verified?.success) {
        await session.sandbox.fs().remove(archivePath).catch(() => undefined);
        throw new WorkspaceRuntimeError(verified?.code === 67 ? "workspace_archive_limit_exceeded" :
          verified?.code === 65 ? "workspace_archive_invalid" : "workspace_output_export_failed");
      }
    }
    return {
      body: readStreamBody(
        () => session.sandbox.fs().readStream(archivePath),
        () => session.sandbox.fs().remove(archivePath)
      ),
      byteSize: metadata.size,
      checksum: await hashGuestFile(session.sandbox, archivePath, metadata.size, input.signal),
      mimeType: "application/gzip",
      opaqueFileId: createHash("sha256").update(archivePath).digest("hex"),
      relativePath: "workspace.tar.gz"
    };
  }

  async restoreProjectArchive(input: Parameters<NonNullable<WorkspaceRuntime["restoreProjectArchive"]>>[0]): Promise<void> {
    const session = await this.runningSession(input);
    if (!Number.isSafeInteger(input.byteSize) || input.byteSize <= 0 || input.byteSize > this.config.outputTotalMaxBytes || !HASH_PATTERN.test(input.checksum)) {
      throw new WorkspaceRuntimeError("workspace_archive_invalid");
    }
    const archivePath = `${WORKSPACE_TEMP_DIRECTORY}/workspace-restore-${createHash("sha256")
      .update(`${input.sessionId}\0${Date.now()}\0${input.checksum}`)
      .digest("hex")}.tar.gz`;
    const fs = session.sandbox.fs();
    const sink = await fs.writeStream(archivePath);
    const reader = input.archive.getReader();
    const checksum = createHash("sha256");
    let bytes = 0;
    let uploaded = false;
    try {
      while (true) {
        input.signal?.throwIfAborted();
        const next = await reader.read();
        if (next.done) break;
        bytes += next.value.byteLength;
        if (bytes > input.byteSize) throw new WorkspaceRuntimeError("workspace_archive_limit_exceeded");
        checksum.update(next.value);
        await sink.write(next.value);
      }
      await sink.close();
      uploaded = true;
    } finally {
      if (!uploaded) await reader.cancel().catch(() => undefined);
      reader.releaseLock();
      await sink[Symbol.asyncDispose]().catch(() => undefined);
      if (!uploaded) await fs.remove(archivePath).catch(() => undefined);
    }
    if (bytes !== input.byteSize || checksum.digest("hex") !== input.checksum) {
      await fs.remove(archivePath).catch(() => undefined);
      throw new WorkspaceRuntimeError("workspace_archive_invalid");
    }
    const limits = projectArchiveLimits(this.config);
    const script = (mode: "recover" | "restore") => session.sandbox.exec("python3", ["-c", PROJECT_RESTORE_SCRIPT, archivePath,
      WORKSPACE_PROJECT_DIRECTORY, String(limits.maxBytes), String(limits.maxEntries), mode]);
    try {
      const result = await script("restore");
      if (!result.success) throw new WorkspaceRuntimeError(result.code === 65 ? "workspace_archive_invalid" :
        result.code === 67 ? "workspace_archive_limit_exceeded" : result.code === 69 ? "workspace_execution_cleanup_failed" : "workspace_archive_restore_failed");
    } catch (error) {
      // The script keeps /project in place and journals its content replacement.
      // Recovery restores an interrupted replacement from the unchanged backup;
      // a committed journal keeps the new tree. Unproven recovery fences reuse.
      const recovered = await script("recover").catch(() => null);
      if (!recovered?.success) throw new WorkspaceRuntimeError("workspace_execution_cleanup_failed");
      if (error instanceof WorkspaceRuntimeError) throw error;
      throw new WorkspaceRuntimeError("workspace_archive_restore_failed");
    } finally {
      await fs.remove(archivePath).catch(() => undefined);
    }
  }

  private async closeMcp(session: LocalSession): Promise<void> {
    const mcp = session.mcp;
    session.mcp = undefined;
    const live = session.live;
    session.live = undefined;
    if (live?.idle) clearTimeout(live.idle);
    const close = (connection: McpConnection | undefined) => connection?.transport.close().catch(() => undefined);
    // A connection still opening lands after this and would outlive the guest.
    await Promise.all([close(mcp), close(live?.mcp), session.mcpOpening?.then(close, () => undefined), live?.mcpOpening?.then(close, () => undefined)]);
  }

  private async waitForInitialization(sessionId: string): Promise<void> {
    const pending = this.initializing.get(sessionId);
    if (!pending) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        pending.catch(() => undefined),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new WorkspaceRuntimeError("workspace_execution_cleanup_failed")), 10_000);
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async touchSession(input: Parameters<NonNullable<WorkspaceRuntime["touchSession"]>>[0]): Promise<void> {
    const session = this.sessions.get(input.sessionId);
    try {
      const handle = await Sandbox.get(session?.sandboxName ?? workspaceSandboxName(input.sessionId));
      // Only the session's own guest, and only while it runs: a touch never starts a stopped one or keeps another.
      if (session && handle.id !== session.runtimeSandboxId) return;
      if (handle.status !== "running") return;
      await handle.touch();
    } catch (error) {
      // Stopped or removed meanwhile: there is nothing to keep awake.
      if (error instanceof SandboxNotFoundError || error instanceof SandboxNotRunningError) return;
      throw error;
    }
  }

  async stopSession(input: Parameters<WorkspaceRuntime["stopSession"]>[0]): Promise<void> {
    // A cancelled remote ensure may still be creating its VM. Absence before
    // that accepted initializer finishes is not proof of a stopped session.
    await this.waitForInitialization(input.sessionId);
    const session = this.sessions.get(input.sessionId);
    if (session && input.runtimeSandboxId && session.runtimeSandboxId !== input.runtimeSandboxId) {
      throw new WorkspaceRuntimeError("workspace_session_lost");
    }
    const expectedId = input.runtimeSandboxId ?? session?.runtimeSandboxId;
    await (session ? this.closeMcp(session) : Promise.resolve());
    let stopped = false;
    try {
      const handle = await Sandbox.get(session?.sandboxName ?? workspaceSandboxName(input.sessionId));
      if (expectedId && handle.id !== expectedId) {
        throw new WorkspaceRuntimeError("workspace_session_lost");
      }
      await handle.stopWithTimeout(10_000);
      stopped = true;
    } catch (error) {
      // Stopping an already-stopped persistent disk is idempotent. This is
      // expected when a new operation claims a session after run cleanup (or
      // when the runtime idle timeout stopped it between two fence calls).
      if (error instanceof SandboxNotFoundError || error instanceof SandboxNotRunningError) {
        stopped = true;
        return;
      }
      if (error instanceof WorkspaceRuntimeError) throw error;
      throw new WorkspaceRuntimeError("workspace_runtime_unavailable");
    } finally {
      if (stopped && this.sessions.get(input.sessionId) === session) this.sessions.delete(input.sessionId);
    }
  }

  async removeSession(input: Parameters<WorkspaceRuntime["removeSession"]>[0]): Promise<void> {
    await this.waitForInitialization(input.sessionId);
    const session = this.sessions.get(input.sessionId);
    if (session && input.runtimeSandboxId && session.runtimeSandboxId !== input.runtimeSandboxId) {
      throw new WorkspaceRuntimeError("workspace_session_lost");
    }
    let expectedId = input.runtimeSandboxId ?? session?.runtimeSandboxId;
    if (session) await this.closeMcp(session);
    let removed = false;
    try {
      const handle = await Sandbox.get(session?.sandboxName ?? workspaceSandboxName(input.sessionId));
      if (expectedId && handle.id !== expectedId) {
        throw new WorkspaceRuntimeError("workspace_session_lost");
      }
      expectedId = handle.id;
      await handle.destroy({ timeoutMs: 10_000 });
      removed = true;
    } catch (error) {
      if (error instanceof SandboxNotFoundError) {
        removed = true;
        return;
      }
      if (error instanceof WorkspaceRuntimeError) throw error;
      throw new WorkspaceRuntimeError("workspace_runtime_unavailable");
    } finally {
      if (removed) {
        if (this.sessions.get(input.sessionId) === session) this.sessions.delete(input.sessionId);
        if (this.skills || this.skillDirectory || process.env.MSB_HOME?.trim()) {
          await this.skillState().removeSession({ ...input, runtimeSandboxId: expectedId ?? null });
        }
        if (this.captures || this.captureDirectory || process.env.MSB_HOME?.trim()) {
          await this.outputCaptures().removeSession({ ...input, runtimeSandboxId: expectedId ?? null });
        }
      }
    }
  }
}

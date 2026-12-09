import { describe, expect, it, vi } from "vitest";
import { McpClientSessionError } from "../mcp/clientSession";
import type { McpRunPlanSnapshot } from "../mcp/runPlan";
import { mcpApprovalAdmission } from "../mcp/writeApproval";
import type { ProviderRunRequest } from "../providers/types";
import { WORKSPACE_MCP_TOOL_ALLOWLIST } from "../../domain/workspace";
import type { WorkspaceCoordinator } from "../workspace/coordinator";
import { namespacedWorkspaceToolName } from "../workspace/toolCatalog";
import {
  MANAGE_MEMORY_RUN_SCOPED_NOTE, PAST_CHATS_RUN_SCOPED_NOTE, WORKSPACE_RESOURCE_KEY, buildToolRegistry, engineMcpBindings, engineSnapshotMcpBindings, mcpResourceKey,
  type EngineMcpBinding, type ToolRegistryInput
} from "./toolRegistry";
import { mixedToolsImagePlan } from "@/tests/support/openRouterTools";
import type { GeneratedImageView } from "../images/service";
import type { ModelToolCall } from "../tools/types";
import { transcriptRecord } from "./toolBatch";
import { READ_TOOL_RESULT_NAME } from "./toolResults";

const snapshot: McpRunPlanSnapshot = {
  servers: [{ fingerprint: "fp-1", revisionId: "rev-1", serverId: "jira", serverName: "Jira" }],
  tools: [
    { annotations: { readOnlyHint: true }, definitionHash: "a".repeat(64), description: "Read an issue", inputSchema: { type: "object" },
      name: "get_issue", namespacedName: "mcp_jira_get_issue", originalName: "get_issue", serverId: "jira", serverName: "Jira" },
    { definitionHash: "b".repeat(64), description: "Create an issue", inputSchema: { type: "object" },
      name: "create_issue", namespacedName: "mcp_jira_create_issue", originalName: "create_issue", serverId: "jira", serverName: "Jira" }
  ],
  version: 1
};

function request(extra: Partial<ProviderRunRequest> = {}): ProviderRunRequest {
  return {
    attachmentIds: [], attachments: [], chatId: "chat", content: { blocks: [] },
    modelCapabilities: { nativePdfInput: false, nativeSearch: false, pdf: false, reasoning: true, toolCalling: true, vision: false },
    modelId: "gpt-6-astra", params: {}, prompt: { developer: null, system: null }, provider: "codex", searchPlan: { mode: "all_selected", options: [] },
    toolMode: "auto", ...extra
  };
}

function input(extra: Partial<ToolRegistryInput> & { request: ProviderRunRequest }): ToolRegistryInput {
  return {
    chatId: "chat", mcpBindings: new Map<string, EngineMcpBinding>(), onEvent: vi.fn(async () => undefined),
    onUsage: vi.fn(), onWorkspaceActivity: vi.fn(async () => undefined), runId: "run", userId: "user",
    services: { repository: { createSearchRun: vi.fn() } as never, savedResults: { read: vi.fn(async () => null) } },
    ...extra
  };
}

describe("native tool registry", () => {
  it("always offers the saved-result reader, and the plan wherever tools are on", async () => {
    const registry = await buildToolRegistry(input({ request: request() }));
    expect(registry.definitions().map((tool) => tool.name)).toEqual(["read_chat_file", READ_TOOL_RESULT_NAME, "update_plan"]);
    expect(registry.resolve(READ_TOOL_RESULT_NAME)?.effects).toBe("none");
    const off = await buildToolRegistry(input({ request: request({ toolMode: "none" }) }));
    expect(off.definitions().map((tool) => tool.name)).toEqual(["read_chat_file", READ_TOOL_RESULT_NAME]);
  });

  it("keeps file-reading definitions byte-identical as files arrive and leaves Workspace tools unchanged", async () => {
    const first = await buildToolRegistry(input({ request: request() }));
    const second = await buildToolRegistry(input({ request: request({ attachmentIds: ["doc"], content: { blocks: [
      { type: "file", attachmentId: "doc", fileName: "report.docx" }
    ] } }) }));
    expect(JSON.stringify(first.definitions())).toBe(JSON.stringify(second.definitions()));
    expect(second.resolve("read_chat_file")?.effects).toBe("none");
    const workspace = await buildToolRegistry(input({ request: request({ workspace: { enabled: true } as unknown as ProviderRunRequest["workspace"] }) }));
    expect(workspace.resolve("read_chat_file")).toBeUndefined();
  });

  it("shares the answer's page-reader session with a sub-agent's registry, so its cache covers every agent", async () => {
    const fetchRequest = request({ fetchUrl: { version: 1 } });
    const main = await buildToolRegistry(input({ request: fetchRequest }));
    expect(main.fetchUrlSession).toBeDefined();
    const execute = vi.spyOn(main.fetchUrlSession!, "execute").mockResolvedValue({ callId: "c1", content: [], name: "fetch_url",
      status: "complete" });
    const sub = await buildToolRegistry(input({ fetchUrlSession: main.fetchUrlSession!, request: fetchRequest }));
    expect(sub.fetchUrlSession).toBe(main.fetchUrlSession);
    await sub.resolve("fetch_url")!.execute({ call: { arguments: { url: "https://news.example/" }, id: "c1", name: "fetch_url" },
      ordinal: 0, persistedToolCallId: "row-1", round: 1, signal: new AbortController().signal });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("lets a background sub-agent read any public link through the answer's session, a link nobody wrote included", async () => {
    const fetchRequest = request({ fetchUrl: { version: 1 } });
    const fetchPage = vi.fn(async () => ({ body: new TextEncoder().encode("<p>Found it.</p>"), contentType: "text/html",
      finalUrl: "https://found.example/page", status: 200 }));
    const services = { extractPage: async () => ({ kind: "html" as const, text: "Found it.", title: null, truncated: false }), fetchPage,
      repository: { createSearchRun: vi.fn() } as never, savedResults: { read: vi.fn(async () => null) } };
    const main = await buildToolRegistry(input({ request: fetchRequest, runId: "run-main", services }));
    const background = await buildToolRegistry(input({ fetchUrlSession: main.fetchUrlSession!, request: fetchRequest, runId: "run-background", services }));
    const result = await background.resolve("fetch_url")!.execute({ call: { arguments: { url: "https://found.example/page" }, id: "c1", name: "fetch_url" },
      ordinal: 0, persistedToolCallId: "row-1", round: 1, signal: new AbortController().signal });
    expect(result.status).toBe("complete");
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it("offers past-chat search where admission froze it, keeps its results within the run, and counts one budget per run", async () => {
    const memory = { changes: true, offers: true, pastChats: true, version: 1 } as const;
    const search = vi.fn(async (call: { id: string; name: string }, context: { budget?: { take(tool: "search" | "read"): boolean } }) => ({
      callId: call.id, content: [{ type: "json" as const, value: { took: context.budget?.take("search") } }], name: call.name, status: "complete" as const }));
    const read = vi.fn(async (call: { id: string; name: string }) => ({ callId: call.id, content: [], name: call.name, status: "complete" as const }));
    const services = { pastChats: { read, search } as never, repository: { createSearchRun: vi.fn() } as never,
      savedResults: { read: vi.fn(async () => null) } };
    const registry = await buildToolRegistry(input({ request: request({ memory }), services }));
    expect(registry.resolve("search_past_chats")).toMatchObject({ effects: "none", runScopedResult: true });
    expect(registry.resolve("read_past_chat")).toMatchObject({ effects: "none", runScopedResult: true });
    // Later turns read a note of their own in place of the excerpts, which asks for no repeat (production audit 2026-12-09).
    for (const name of ["search_past_chats", "read_past_chat"]) {
      expect(registry.resolve(name)?.runScopedNote).toBe(PAST_CHATS_RUN_SCOPED_NOTE);
      const found = { callId: "c1", id: "item-1", kind: "tool_result" as const, name, outcome: "complete" as const, output: "PAST_EXCERPT" };
      expect(transcriptRecord(registry, found)).toEqual({ ...found, output: PAST_CHATS_RUN_SCOPED_NOTE });
    }
    expect(PAST_CHATS_RUN_SCOPED_NOTE).toContain("are not kept");
    expect(PAST_CHATS_RUN_SCOPED_NOTE).toContain("only when the user's new message needs something from an earlier chat that this " +
      "conversation does not already hold");
    expect(PAST_CHATS_RUN_SCOPED_NOTE).not.toMatch(/still needed|if needed/u);
    expect(registry.resolve("memory_search")).toBeUndefined();
    expect(registry.resolve(READ_TOOL_RESULT_NAME)?.runScopedResult).toBeUndefined();
    const execution = (id: string) => ({ call: { arguments: { after: null, before: null, limit: null, query: "rollback" }, id,
      name: "search_past_chats" }, ordinal: 0, persistedToolCallId: `row-${id}`, round: 1, signal: new AbortController().signal });
    const took: boolean[] = [];
    for (const id of ["1", "2", "3", "4"]) {
      const result = await registry.resolve("search_past_chats")!.execute(execution(id));
      took.push((result.content[0] as unknown as { value: { took: boolean } }).value.took);
    }
    // Three searches per answer (`PAST_CHATS_CALL_LIMITS`), counted across the run's calls.
    expect(took).toEqual([true, true, true, false]);
    expect(search.mock.calls[0]![1]).toMatchObject({ chatId: "chat", runId: "run", userId: "user" });

    for (const frozen of [{ ...memory, pastChats: false }, undefined]) {
      const without = await buildToolRegistry(input({ request: request(frozen ? { memory: frozen } : {}), services }));
      expect(without.resolve("search_past_chats")).toBeUndefined();
      expect(without.resolve("read_past_chat")).toBeUndefined();
    }
    // A run admitted with `memory_search` before past-chat search offers neither.
    const legacy = await buildToolRegistry(input({ request: request({ memorySearch: { version: "memory-search-v1" } } as unknown as Partial<ProviderRunRequest>), services }));
    expect(legacy.resolve("memory_search")).toBeUndefined();
  });

  it("reports a write refused before it was sent as not sent, and leaves a failure after dispatch unknown to the batch", async () => {
    const mcpBindings = new Map([["jira", { fingerprint: "fp-1", mcpRunBindingId: "binding-1", runtimeGenerationId: "gen-1" }]]);
    const services = (runtime: unknown) => ({ mcpRuntime: (() => runtime) as never, repository: { createSearchRun: vi.fn() } as never,
      savedResults: { read: vi.fn(async () => null) } });
    const execution = { call: { arguments: { summary: "x" }, id: "c1", name: "mcp_jira_create_issue" }, ordinal: 0,
      persistedToolCallId: "row-1", round: 1, signal: new AbortController().signal };
    const refusing = await buildToolRegistry(input({ mcpBindings, request: request({ mcp: snapshot }),
      services: services({ callTool: vi.fn(), ensureAcceptedGeneration: async () => false }) }));
    await expect(refusing.resolve("mcp_jira_create_issue")!.execute(execution)).resolves.toMatchObject({ status: "error",
      content: [{ type: "json", value: { error: "mcp_runtime_unavailable", reason: "unavailable",
        message: "The MCP server is unavailable or not ready. Nothing was sent, so nothing changed. Do not retry its tools in " +
          "this answer; continue without them and tell the user." } }] });
    // A runtime not running yet refuses with its own code, so the model reads the same cause.
    const notReady = await buildToolRegistry(input({ mcpBindings, request: request({ mcp: snapshot }), services: services({
      callTool: vi.fn(async () => { throw Object.assign(new Error("mcp_runtime_not_ready"), { code: "mcp_runtime_not_ready" }); }),
      ensureAcceptedGeneration: async () => true }) }));
    await expect(notReady.resolve("mcp_jira_create_issue")!.execute(execution)).resolves.toMatchObject({ status: "error",
      content: [{ type: "json", value: { error: "mcp_runtime_not_ready", reason: "unavailable" } }] });
    // A read-only tool explains its own failures to the batch.
    expect(refusing.resolve("mcp_jira_get_issue")!.failureGuidance?.(new McpClientSessionError({ code: "mcp_call_result_too_large",
      maxBytes: 16 * 1_048_576, operation: "call_tool" }))).toMatchObject({ reason: "result_too_large",
      message: expect.stringContaining("larger than the 16 MB limit") });
    const callTool = vi.fn(async (call: { beforeDispatch(): Promise<void> }) => {
      await call.beforeDispatch();
      throw new TypeError("fetch failed");
    });
    const failing = await buildToolRegistry(input({ mcpBindings, request: request({ mcp: snapshot }),
      services: services({ callTool, ensureAcceptedGeneration: async () => true }) }));
    await expect(failing.resolve("mcp_jira_create_issue")!.execute(execution)).rejects.toThrow("fetch failed");
  });

  it("declares MCP effects from annotations and asks approval only for a tool that may change data", async () => {
    const registry = await buildToolRegistry(input({
      mcpBindings: new Map([["jira", { fingerprint: "fp-1", mcpRunBindingId: "binding-1", runtimeGenerationId: "gen-1" }]]),
      request: request({ mcp: snapshot, mcpApproval: mcpApprovalAdmission([]) })
    }));
    const read = registry.resolve("mcp_jira_get_issue")!;
    const create = registry.resolve("mcp_jira_create_issue")!;
    expect(read.effects).toBe("none");
    expect(create.effects).toBe("external");
    const call = (name: string) => ({ arguments: { summary: "x" }, id: "c1", name });
    expect(read.approval?.(call(read.definition.name))).toBeUndefined();
    expect(create.approval?.(call(create.definition.name))).toMatchObject({ serverId: "jira", toolName: "mcp_jira_create_issue" });
    expect(create.links?.(call(create.definition.name))).toEqual({ mcpRunBindingId: "binding-1" });
    expect(create.activity(call(create.definition.name))).toMatchObject({ origin: "mcp", serverName: "Jira", toolName: "create_issue" });
    // A long result is saved bound to the accepted server, revision and runtime, which the store rechecks (issue #50).
    const result = { callId: "c1", content: [], name: create.definition.name, status: "complete" as const };
    expect(create.observationBinding?.(call(create.definition.name), result)).toEqual({ fingerprint: "fp-1",
      originalName: "create_issue", revisionId: "rev-1", serverId: "jira", source: "mcp", version: 1 });
  });

  it("asks no approval once the user always allows the server, and refuses a call without its runtime binding", async () => {
    const registry = await buildToolRegistry(input({ request: request({ mcp: snapshot, mcpApproval: mcpApprovalAdmission(["jira"]) }) }));
    const create = registry.resolve("mcp_jira_create_issue")!;
    expect(create.approval?.({ arguments: {}, id: "c1", name: create.definition.name })).toBeUndefined();
    expect(create.links?.({ arguments: {}, id: "c1", name: create.definition.name })).toBeNull();
    expect(create.observationBinding?.({ arguments: {}, id: "c1", name: create.definition.name },
      { callId: "c1", content: [], name: create.definition.name, status: "complete" })).toBeUndefined();
  });

  it("sends an MCP call through the accepted runtime, starting it on demand", async () => {
    const callTool = vi.fn(async () => ({ isError: false, structuredContent: undefined, text: ["ISSUE-1"], unsupportedContentTypes: [] }));
    const ensureAcceptedGeneration = vi.fn(async () => true);
    const registry = await buildToolRegistry(input({
      mcpBindings: new Map([["jira", { fingerprint: "fp-1", mcpRunBindingId: "binding-1", runtimeGenerationId: "gen-1" }]]),
      request: request({ mcp: snapshot }),
      services: { mcpRuntime: () => ({ callTool, ensureAcceptedGeneration }) as never, repository: {} as never,
        savedResults: { read: vi.fn(async () => null) } }
    }));
    const result = await registry.resolve("mcp_jira_get_issue")!.execute({
      call: { arguments: { key: "A-1" }, id: "c1", name: "mcp_jira_get_issue" }, ordinal: 0, persistedToolCallId: "row-1", round: 1,
      signal: new AbortController().signal
    });
    expect(result).toMatchObject({ status: "complete", content: [{ text: "ISSUE-1", type: "text" }] });
    expect(ensureAcceptedGeneration).toHaveBeenCalledWith("gen-1");
    expect(callTool).toHaveBeenCalledWith(expect.objectContaining({ generationId: "gen-1", name: "get_issue" }));
  });

  it("registers Workspace tools as external effects bound to the run, without starting the VM", async () => {
    const coordinator = {
      accepts: () => true,
      execute: vi.fn(),
      tools: vi.fn(async () => [{ capability: "workspace" as const, description: "Run a command", inputSchema: { type: "object" },
        name: "workspace_shell" }])
    } as unknown as WorkspaceCoordinator;
    const registry = await buildToolRegistry(input({
      request: request({ workspace: { enabled: true } as ProviderRunRequest["workspace"] }),
      services: { repository: {} as never, savedResults: { read: vi.fn(async () => null) }, workspace: coordinator }
    }));
    const shell = registry.resolve("workspace_shell")!;
    expect(shell.effects).toBe("external");
    expect(shell.links?.({ arguments: {}, id: "c1", name: "workspace_shell" })).toEqual({ workspaceRunBindingId: "run" });
    expect(coordinator.execute).not.toHaveBeenCalled();
  });

  it("orders calls by the resource they touch: one Workspace with its reads, and one queue per MCP server", async () => {
    const coordinator = { accepts: () => true, execute: vi.fn(),
      tools: vi.fn(async () => WORKSPACE_MCP_TOOL_ALLOWLIST.map((name) => ({ capability: "workspace" as const, description: name,
        inputSchema: { type: "object" }, name: namespacedWorkspaceToolName(name) }))) } as unknown as WorkspaceCoordinator;
    const servers: McpRunPlanSnapshot = { ...snapshot,
      servers: [...snapshot.servers, { fingerprint: "fp-2", revisionId: "rev-2", serverId: "wiki", serverName: "Wiki" }],
      tools: [...snapshot.tools,
        { annotations: { readOnlyHint: true }, definitionHash: "c".repeat(64), description: "Read a page", inputSchema: { type: "object" },
          name: "read_page", namespacedName: "mcp_wiki_read_page", originalName: "read_page", serverId: "wiki", serverName: "Wiki" },
        { annotations: { destructiveHint: true, readOnlyHint: true }, definitionHash: "d".repeat(64), description: "Purge a page",
          inputSchema: { type: "object" }, name: "purge_page", namespacedName: "mcp_wiki_purge_page", originalName: "purge_page",
          serverId: "wiki", serverName: "Wiki" }] };
    const registry = await buildToolRegistry(input({ browserHandoff: { kind: "unattended" },
      request: request({ mcp: servers, workspace: { enabled: true, outputDirectory: "/workspace/output/run" } as ProviderRunRequest["workspace"],
        workspaceCheckpoints: true, workspaceImageView: true }),
      services: { repository: {} as never, savedResults: { read: vi.fn(async () => null) }, workspace: coordinator,
        workspaceImageCaptures: vi.fn(async () => { throw new Error("not_called"); }) } }));
    const resource = (name: string) => registry.resolve(name)?.resource?.({ arguments: {}, id: "c1", name });
    const reads = new Set(["sandbox_exec_poll", "sandbox_fs_exists", "sandbox_fs_list", "sandbox_fs_read", "sandbox_fs_stat"]);
    for (const name of WORKSPACE_MCP_TOOL_ALLOWLIST) {
      // Commands and exec sessions change the Workspace whatever they run; their effects stay external either way.
      expect(resource(namespacedWorkspaceToolName(name)), name).toEqual({ key: WORKSPACE_RESOURCE_KEY, reads: reads.has(name) });
      expect(registry.resolve(namespacedWorkspaceToolName(name))?.effects).toBe("external");
    }
    for (const name of ["apply_patch", "browser_handoff", "checkpoint_outputs"]) {
      expect(resource(name), name).toEqual({ key: WORKSPACE_RESOURCE_KEY, reads: false });
    }
    expect(resource("view_workspace_image")).toEqual({ key: WORKSPACE_RESOURCE_KEY, reads: true });
    // Each server its own queue; only a tool annotated read-only and not destructive reads it.
    expect(resource("mcp_jira_get_issue")).toEqual({ key: mcpResourceKey("jira"), reads: true });
    expect(resource("mcp_jira_create_issue")).toEqual({ key: mcpResourceKey("jira"), reads: false });
    expect(resource("mcp_wiki_read_page")).toEqual({ key: mcpResourceKey("wiki"), reads: true });
    expect(resource("mcp_wiki_purge_page")).toEqual({ key: mcpResourceKey("wiki"), reads: false });
    expect(mcpResourceKey("jira")).not.toBe(mcpResourceKey("wiki"));
    // Tools that touch none of them order with nothing.
    expect(resource("read_tool_result")).toBeUndefined();
    expect(resource("update_plan")).toBeUndefined();
  });

  it("orders System Vision and the Skill tools with the Workspace only in a run that has one", async () => {
    const coordinator = { accepts: () => true, execute: vi.fn(), tools: vi.fn(async () => []) } as unknown as WorkspaceCoordinator;
    const build = (workspace: ProviderRunRequest["workspace"]) => buildToolRegistry(input({
      request: request({ skills: { available: [], mode: "auto", pinned: [], tools: "load_and_read", version: 2 },
        visionAnalysis: {} as NonNullable<ProviderRunRequest["visionAnalysis"]>, ...(workspace ? { workspace } : {}) }),
      services: { repository: {} as never, savedResults: { read: vi.fn(async () => null) }, skillTools: { execute: vi.fn() },
        vision: { execute: vi.fn() }, ...(workspace ? { workspace: coordinator } : {}) } }));
    const resources = (registry: Awaited<ReturnType<typeof build>>) => Object.fromEntries(["analyze_image", "load_skill", "read_skill_file"]
      .map((name) => [name, registry.resolve(name)!.resource?.({ arguments: {}, id: "c1", name })]));
    const withWorkspace = await build({ enabled: true } as ProviderRunRequest["workspace"]);
    // `analyze_image` reads a Workspace file, `load_skill` installs its bundle there and `read_skill_file` may read it back.
    expect(withWorkspace.resolve("analyze_image")!.definition.capability).toBe("workspace");
    expect(resources(withWorkspace)).toEqual({ analyze_image: { key: WORKSPACE_RESOURCE_KEY, reads: true },
      load_skill: { key: WORKSPACE_RESOURCE_KEY, reads: false }, read_skill_file: { key: WORKSPACE_RESOURCE_KEY, reads: true } });
    // Without one, the conversation form and the Skill tools touch no Workspace and order with nothing.
    const without = await build(undefined);
    expect(without.resolve("analyze_image")!.definition.capability).toBe("vision");
    expect(resources(without)).toEqual({ analyze_image: undefined, load_skill: undefined, read_skill_file: undefined });
  });

  it("runs each agent's Workspace calls as that agent, and refuses a sub-agent's browser on an older image", async () => {
    const execute = vi.fn(async () => ({ callId: "c1", content: [], name: "workspace_shell", status: "complete" as const }));
    const coordinator = { accepts: () => true, execute,
      tools: vi.fn(async () => [{ capability: "workspace" as const, description: "Run a command", inputSchema: { type: "object" },
        name: "workspace_shell" }]) } as unknown as WorkspaceCoordinator;
    const build = (agent: ToolRegistryInput["agent"], imageRef: string) => buildToolRegistry(input({ ...(agent ? { agent } : {}),
      request: request({ workspace: { enabled: true, imageRef } as ProviderRunRequest["workspace"] }),
      services: { repository: {} as never, savedResults: { read: vi.fn(async () => null) }, workspace: coordinator } }));
    const execution = (command: string) => ({ call: { arguments: { command }, id: "c1", name: "workspace_shell" }, ordinal: 0,
      persistedToolCallId: "row-1", round: 1, signal: new AbortController().signal });
    const subagent = { kind: "subagent" as const, name: "shop", threadId: "thread-1" };
    await (await build(subagent, "aiqsa-workspace:0.1.42")).resolve("workspace_shell")!.execute(execution("aiqsa-browser open https://shop.example"));
    expect(execute).toHaveBeenLastCalledWith(expect.objectContaining({ agent: subagent, runId: "run" }));
    await (await build({ kind: "main" }, "aiqsa-workspace:0.1.39")).resolve("workspace_shell")!.execute(execution("aiqsa-browser open x"));
    expect(execute).toHaveBeenLastCalledWith(expect.objectContaining({ agent: { kind: "main" } }));
    execute.mockClear();
    const old = await build(subagent, "aiqsa-workspace:0.1.39");
    const refused = await old.resolve("workspace_shell")!.execute(execution("aiqsa-browser open https://shop.example"));
    expect(refused).toMatchObject({ status: "error", content: [{ value: { error: "browser_unavailable_for_subagents" } }] });
    await old.resolve("workspace_shell")!.execute(execution("ls /workspace/project"));
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("offers the custom sub-agent management tools with the self-service owners the chat takes", async () => {
    const selfService = { assistants: {} as never, db: {} as never, storage: {} as never,
      subagents: { db: {} as never, models: vi.fn(async () => []) } };
    const secrets = { list: vi.fn(async () => []), read: vi.fn() } as never;
    const names = async (tools?: readonly string[]) => (await buildToolRegistry(input({ request: request(), services: {
      repository: {} as never, savedResults: { read: vi.fn(async () => null) }, secrets,
      selfService: { ...selfService, ...(tools ? { tools } : {}) } } }))).definitions().map((tool) => tool.name);
    expect(await names()).toEqual(expect.arrayContaining(["create_subagent", "edit_subagent", "delete_subagent"]));
    expect(await names(["read_aiqsa_guide"])).not.toContain("create_subagent");
  });

  it("keeps a manage_memory result within its run, with a note that asks for no repeat, and its card", async () => {
    const selfService = { assistants: {} as never, db: {} as never, storage: {} as never };
    const secrets = { list: vi.fn(async () => []), read: vi.fn() } as never;
    const registry = await buildToolRegistry(input({ request: request(), services: { repository: {} as never,
      savedResults: { read: vi.fn(async () => null) }, secrets, selfService: { ...selfService, tools: ["manage_memory", "manage_secret"] } } }));
    expect(registry.resolve("manage_memory")).toMatchObject({ runScopedNote: MANAGE_MEMORY_RUN_SCOPED_NOTE, runScopedResult: true });
    expect(registry.resolve("manage_secret")?.runScopedResult).toBeUndefined();
    // A refused change carries the note as it is now: later turns, compactions and saved results never read it.
    const refused = { callId: "c1", id: "item-1", kind: "tool_result" as const, name: "manage_memory", outcome: "error" as const,
      output: JSON.stringify({ code: "memory_note_passage_not_found", current: "PRIVATE_NOTE_TEXT" }) };
    expect(transcriptRecord(registry, refused)).toEqual({ ...refused, output: MANAGE_MEMORY_RUN_SCOPED_NOTE });
    expect(MANAGE_MEMORY_RUN_SCOPED_NOTE).toContain("Do not repeat the change");
  });

  it("offers direct view only where admission froze it, the same tool list every turn of a fixed model", async () => {
    const coordinator = { accepts: () => true, execute: vi.fn(), tools: vi.fn(async () => []) } as unknown as WorkspaceCoordinator;
    const workspace = { enabled: true, outputDirectory: "/workspace/output/run" } as ProviderRunRequest["workspace"];
    const captures = vi.fn(async () => { throw new Error("not_called"); });
    const registry = (extra: Partial<ProviderRunRequest>) => buildToolRegistry(input({ request: request({ workspace, ...extra }),
      services: { repository: {} as never, savedResults: { read: vi.fn(async () => null) }, workspace: coordinator,
        workspaceImageCaptures: captures } }));
    const direct = await registry({ workspaceImageView: true });
    expect(direct.resolve("view_workspace_image")).toMatchObject({ effects: "none", definition: { name: "view_workspace_image" } });
    expect(direct.resolve("view_workspace_image")!.activity({ arguments: {}, id: "c1", name: "view_workspace_image" }))
      .toMatchObject({ origin: "workspace", serverName: "Workspace" });
    expect(direct.images).toBeDefined();
    // Another turn of the same chat and model (its own input, an image of its own): byte-identical tools for the prompt cache.
    const later = await registry({ attachments: [{ byteSize: 4, dataUrl: "data:image/png;base64,AAAA", extractedText: null, fileName: "a.png",
      id: "a", kind: "image", metadata: {}, mimeType: "image/png", status: "ready" }], content: { blocks: [{ text: "Next", type: "text" }] },
    workspaceImageView: true });
    expect(JSON.stringify(later.definitions())).toBe(JSON.stringify(direct.definitions()));
    // Not admitted (vision unverified), or tools off: neither the tool nor held previews.
    for (const off of [await registry({}), await registry({ toolMode: "none", workspaceImageView: true })]) {
      expect(off.resolve("view_workspace_image")).toBeUndefined();
      expect(off.images).toBeUndefined();
    }
    expect(captures).not.toHaveBeenCalled();
  });

  it("hands generate_image the run's holder only for a vision model on a route that renders result images, chained into the images", async () => {
    const preview = { bytes: Buffer.from("synthetic generated preview"), height: 768, mimeType: "image/png" as const, width: 1024 };
    const output = JSON.stringify({ image_id: "made", pixels_attached: true });
    const execute = vi.fn(async (call: ModelToolCall, _context: unknown, _signal?: AbortSignal, options?: { view?: GeneratedImageView }) => {
      const held = options?.view?.held.hold(call, options.view.round, preview, output) === true;
      return { callId: call.id, content: [{ type: "json" as const, value: { image_id: "made", pixels_attached: held } }],
        name: call.name, status: "complete" as const };
    });
    const vision = { ...request().modelCapabilities, vision: true };
    const workspace = { enabled: true } as unknown as ProviderRunRequest["workspace"];
    const registry = (extra: Partial<ProviderRunRequest>, resultImages: boolean) => buildToolRegistry(input({
      request: request({ imagePlan: mixedToolsImagePlan, ...extra }), ...(resultImages ? { resultImages: true as const } : {}),
      services: { images: { execute, withConversationPixels: vi.fn() }, repository: {} as never, savedResults: { read: vi.fn(async () => null) } } }));
    const run = async (tools: Awaited<ReturnType<typeof buildToolRegistry>>, id: string) => {
      const call = { arguments: { image_ids: [], prompt: "A cat" }, id, name: "generate_image" };
      const result = await tools.resolve("generate_image")!.execute({ call, ordinal: 0, persistedToolCallId: `row-${id}`, round: 2,
        signal: new AbortController().signal });
      const item = { callId: id, id: `item-${id}`, kind: "tool_result" as const, name: "generate_image", outcome: "complete" as const, output };
      return { item, options: execute.mock.calls.at(-1)![3], result };
    };

    // A Workspace run with no other image tool: generate_image's holder alone makes the run's images.
    const seen = await registry({ modelCapabilities: vision, workspace }, true);
    const shown = await run(seen, "c1");
    expect(shown.options).toEqual({ view: { held: expect.objectContaining({ hold: expect.any(Function), prepare: expect.any(Function) }), round: 2 } });
    expect(shown.result.content).toEqual([{ type: "json", value: { image_id: "made", pixels_attached: true } }]);
    expect(seen.images?.attached(shown.item)).toMatchObject({ image: { data: preview.bytes.toString("base64"), mimeType: "image/png" } });
    // Chained after read_chat_file without a Workspace: both previews resolve through the one chain.
    const chat = await registry({ modelCapabilities: vision }, true);
    expect(chat.images?.attached((await run(chat, "c2")).item)).toBeDefined();

    // No vision, or a route that renders no result image: no holder, nothing held, and no images where nothing else holds any.
    for (const tools of [await registry({ workspace }, true), await registry({ modelCapabilities: vision, workspace }, false)]) {
      const plain = await run(tools, "c3");
      expect(plain.options).toBeUndefined();
      expect(plain.result.content).toEqual([{ type: "json", value: { image_id: "made", pixels_attached: false } }]);
      expect(tools.images).toBeUndefined();
    }
  });

  it("maps the run's accepted bindings to their rows by server", () => {
    expect(engineMcpBindings([{ fingerprint: "fp-1", runtimeGenerationId: "gen-1", serverId: "jira" },
      { fingerprint: "fp-2", runtimeGenerationId: "gen-2", serverId: "gitlab" }],
    [{ id: "binding-1", runtimeGenerationFingerprint: "fp-1", runtimeGenerationId: "gen-1" },
      { id: "binding-2", runtimeGenerationFingerprint: "fp-2", runtimeGenerationId: null }]))
      .toEqual(new Map([["jira", { fingerprint: "fp-1", mcpRunBindingId: "binding-1", runtimeGenerationId: "gen-1" }]]));
  });

  it("binds the servers Auto loaded from the rows their discovery epoch wrote, matched by fingerprint", () => {
    const loaded: McpRunPlanSnapshot = { servers: [{ fingerprint: "fp-1", revisionId: "rev-1", serverId: "jira", serverName: "Jira" },
      { fingerprint: "fp-2", revisionId: "rev-2", serverId: "gitlab", serverName: "GitLab" },
      { fingerprint: "fp-3", revisionId: "rev-3", serverId: "wiki", serverName: "Wiki" }], tools: [], version: 1 };
    expect(engineSnapshotMcpBindings(loaded, [{ id: "binding-1", runtimeGenerationFingerprint: "fp-1", runtimeGenerationId: "gen-1" },
      { id: "binding-2", runtimeGenerationFingerprint: "fp-2", runtimeGenerationId: null }]))
      .toEqual(new Map([["jira", { fingerprint: "fp-1", mcpRunBindingId: "binding-1", runtimeGenerationId: "gen-1" }]]));
    expect(engineSnapshotMcpBindings(undefined, [])).toEqual(new Map());
  });

  it("keeps a Search result over the durable row bound whole, with its sources and usage settled", async () => {
    const findings = `${"Long verified finding. ".repeat(13_100)}TAIL_OF_FINDINGS`;
    expect(Buffer.byteLength(findings)).toBeGreaterThan(300_000);
    const searchOption = {
      adapterKind: "provider_model_client" as const,
      config: { queryMaxCharacters: 100, timeoutMs: 5_000 },
      credentialMode: "provider_model" as const, displayName: "Engine", executionModes: ["all_selected" as const],
      modelId: "engine-model", optionId: "engine", protocol: "openai_responses_web_search" as const, provider: "openai",
      providerModelId: "provider-model", revisionId: "revision", searchStrategyRowId: "integration"
    };
    const createSearchRun = vi.fn(async () => undefined);
    const onUsage = vi.fn();
    const registry = await buildToolRegistry(input({ onUsage, request: request({
      searchPlan: { mode: "all_selected", options: [searchOption] } as ProviderRunRequest["searchPlan"]
    }), services: {
      repository: { createSearchRun } as never, savedResults: { read: vi.fn(async () => null) },
      searchRuntimes: { engine: {
        adapter: { buildRequestPreview: () => ({}), async *stream() { throw new Error("unexpected_answer_dispatch"); } },
        responseTimeoutMs: 300_000,
        searchAdapter: { buildRequestPreview: () => ({}), search: async () => ({
          artifacts: [], findings, finalProviderResponsePreview: {}, requestPreview: {},
          sources: [{ rank: 1, title: "Source", url: "https://example.com/source" }],
          usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 }
        }) }
      } }
    } }));
    const search = registry.resolve("web_search")!;
    const execution = { call: { arguments: { query: "long query" }, id: "c1", name: "web_search" }, ordinal: 0,
      persistedToolCallId: "row-1", round: 1, signal: new AbortController().signal };
    const result = await search.execute(execution);
    expect(result.status).toBe("complete");
    expect(JSON.stringify(result.content)).toContain("TAIL_OF_FINDINGS");
    expect(JSON.stringify(result.content)).not.toContain("search_result_too_large");
    await search.settled!(execution, result);
    expect(createSearchRun).toHaveBeenCalledWith(expect.objectContaining({ status: "complete",
      artifacts: { sources: [expect.objectContaining({ url: "https://example.com/source" })] } }));
    expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({ purpose: "web_search",
      usage: expect.objectContaining({ inputTokens: 2, outputTokens: 3 }) }));
  });
});

it("wires the frozen guard into MCP writes without standing consent, with no effect on reads", async () => {
  const guard = { plan: { version: 1, available: false, code: "mcp_guard_model_unavailable" }, userMessages: ["Create an issue"] } as const;
  const base = input({ request: request({ mcp: snapshot, mcpApproval: mcpApprovalAdmission([], guard) }) });
  const check = vi.fn(async () => ({ decision: "allow" as const, reason: "You requested this change." }));
  const registry = await buildToolRegistry({ ...base, services: { ...base.services, mcpGuard: { check } } });
  const signal = new AbortController().signal;
  const write = { id: "write", name: "mcp_jira_create_issue", arguments: { summary: "Test" } };
  expect(await registry.resolve(write.name)?.guardedApproval?.(write, signal)).toMatchObject({ guard: { decision: "allow" } });
  expect(check).toHaveBeenCalledExactlyOnceWith({ admission: guard, runId: "run", userId: "user", signal,
    tool: { serverName: "Jira", toolName: "create_issue", description: "Create an issue", annotations: undefined, arguments: { summary: "Test" } } });
  const read = { id: "read", name: "mcp_jira_get_issue", arguments: {} };
  expect(await registry.resolve(read.name)?.guardedApproval?.(read, signal)).toBeUndefined();
  expect(check).toHaveBeenCalledTimes(1);
});

it("lets standing consent skip both the guard and the card for its server (operator decision 2026-12-09)", async () => {
  const guard = { plan: { version: 1, available: false, code: "mcp_guard_model_unavailable" }, userMessages: ["Create an issue"] } as const;
  const base = input({ request: request({ mcp: snapshot, mcpApproval: mcpApprovalAdmission(["jira"], guard) }) });
  const check = vi.fn(async () => ({ decision: "ask" as const, reason: "Review this." }));
  const registry = await buildToolRegistry({ ...base, services: { ...base.services, mcpGuard: { check } } });
  const write = { id: "write", name: "mcp_jira_create_issue", arguments: { summary: "Test" } };
  const tool = registry.resolve(write.name);
  expect(tool?.approval?.(write)).toBeUndefined();
  expect(await tool?.guardedApproval?.(write, new AbortController().signal)).toBeUndefined();
  expect(check).not.toHaveBeenCalled();
  // An unknown-outcome retry still asks, whatever the consent.
  expect(tool?.retryApproval?.(write)).toMatchObject({ serverId: "jira", toolName: write.name });
});

import { describe, expect, it, vi } from "vitest";
import type { Prisma, PrismaClient } from "@prisma/client";
import { captureRunObservation } from "@/tests/support/runObservation";
import { McpClientSessionError } from "../mcp/clientSession";
import { mcpToolFailureGuidance } from "../mcp/toolFailureGuidance";
import type { McpApprovalRequest } from "../mcp/writeApproval";
import { ToolCallRepeatHistory, TOOL_CALL_REPEAT_BLOCKED } from "../runs/toolCallRepeatGuard";
import { TOOL_CALL_UNKNOWN, UNKNOWN_TOOL_CALL_MESSAGE, unknownToolCall } from "../runs/unknownToolCall";
import type { ModelToolCall, RunTool, ToolExecutionResult } from "../tools/types";
import { invalidProviderToolArguments } from "../tools/types";
import {
  APPROVAL_PENDING_OUTPUT,
  AUTO_TOOL_NOT_LOADED_OUTPUT,
  RUN_SCOPED_RESULT_NOTE,
  runToolBatch,
  storedTranscriptRecord,
  SUBAGENT_TOOL_TIME_EXHAUSTED_OUTPUT,
  TOOL_ADDED_DURING_RESPONSE_OUTPUT,
  TOOL_BATCH_LIMITS,
  TOOL_BINDING_UNAVAILABLE_OUTPUT,
  TOOL_CALL_LIMIT_OUTPUT,
  ToolBatchInactiveError,
  TOOL_TIME_EXHAUSTED_OUTPUT,
  transcriptRecord,
  TURN_TOOL_CALL_LIMIT_OUTPUT,
  UNKNOWN_OUTCOME_APPROVAL_OUTPUT,
  UNKNOWN_OUTCOME_REPEAT_OUTPUT,
  type ToolBatchDeps,
  type ToolsClosedReader
} from "./toolBatch";
import { createToolCallStore, type ToolCallBeginResult, type ToolCallRow, type ToolCallStore } from "./toolCallStore";
import { PAST_CHATS_RUN_SCOPED_NOTE, type EngineTool, type EngineToolEffects, type ToolRegistry } from "./toolRegistry";
import { TOOL_RESULT_LIMITS, toolModelOutput, toolOutputExcerpt, toolResultOutputText } from "./toolResults";
import { rehydratePersistedSearchToolExecutionResult } from "../search/toolResult";
import { threeEngineResult } from "../search/toolResult.testFixtures";
import { createAgentUnknownEffects, createUnknownEffects, unknownEffectsOf } from "./unknownEffects";
import { createTranscriptRepository } from "./transcriptRepository";
import { SearchToolCancelledError } from "../search/toolExecutor";
import { mixedToolsImagePlan } from "@/tests/support/openRouterTools";
import { workspaceOperationFailureMessage } from "../../contracts/workspaceFailure";
import { MCP_APPROVAL_BUTTON_LABELS } from "../../contracts/mcpApprovals";
import { READ_PAST_CHAT_TOOL_NAME, SEARCH_PAST_CHATS_TOOL_NAME } from "../../contracts/pastChats";
import { ImageInputError, ImageToolError, markImageFailureNotSent } from "../images/inputError";
import { ImageGenerationError } from "../providers/imageGeneration";
import { imageFailureDiagnostic } from "../providers/imageFailure";
import { IMAGE_GENERATION_CALLS_PER_ANSWER, IMAGE_GENERATION_TOOL_NAME } from "../tools/imageGeneration";
import { WorkspaceRuntimeError } from "../workspace/runtime";
import { buildToolRegistry } from "./toolRegistry";

function definition(name: string): RunTool {
  return { capability: "mcp", description: name, inputSchema: { type: "object" }, name };
}

function tool(name: string, effects: EngineToolEffects, execute: EngineTool["execute"], extra: Partial<EngineTool> = {}): EngineTool {
  return { activity: () => ({ origin: "mcp" }), definition: definition(name), effects, execute, observationSource: "mcp", ...extra };
}

function ok(call: ModelToolCall, text = "done"): ToolExecutionResult {
  return { callId: call.id, content: [{ text, type: "text" }], name: call.name, status: "complete" };
}

function fakeStore(options: Readonly<{ gated?: boolean; inactive?: boolean }> = {}) {
  const rows = new Map<string, ToolCallRow>();
  const make = (input: Readonly<{ arguments: Record<string, unknown>; ordinal: number; providerCallId: string; roundIndex: number;
    toolName: string }>, state: ToolCallRow["state"], result: ToolCallRow["result"], started: boolean): ToolCallRow => {
    const row: ToolCallRow = { arguments: input.arguments as ToolCallRow["arguments"], id: `row-${input.roundIndex}-${input.ordinal}`,
      ordinal: input.ordinal, providerCallId: input.providerCallId, result, roundIndex: input.roundIndex,
      startedAt: started ? new Date().toISOString() : null, state, toolName: input.toolName };
    rows.set(row.id, row);
    return row;
  };
  const store = {
    begin: vi.fn(async (input): Promise<ToolCallBeginResult> => {
      if (options.inactive) return { kind: "inactive" };
      if (input.approval && options.gated) return { approvalId: "approval-1", kind: "gated", row: make(input, "error", null, false) };
      return { kind: "running", row: make(input, "running", null, true) };
    }),
    refuse: vi.fn(async (input) => options.inactive ? null : make(input, "error", input.result, false)),
    settle: vi.fn(async (input) => {
      const row = rows.get(input.callId)!;
      rows.set(row.id, { ...row, result: input.result, state: input.state });
      return true;
    })
  } satisfies ToolCallStore;
  return { rows, store };
}

function deps(registry: Record<string, EngineTool>, store: ToolCallStore, overrides: Partial<ToolBatchDeps> = {}): ToolBatchDeps {
  const registryValue: ToolRegistry = { definitions: () => Object.values(registry).map((entry) => entry.definition),
    resolve: (name) => registry[name] };
  return {
    chatId: "chat", history: new ToolCallRepeatHistory(), maxToolCalls: 10, onEvent: vi.fn(async () => undefined),
    onLiveEvent: vi.fn(), registry: registryValue, runId: "run",
    saveResult: vi.fn(async () => ({ handle: `tor1_${"b".repeat(32)}` })),
    signal: new AbortController().signal, sleep: vi.fn(async () => undefined), store, unknownEffects: createUnknownEffects(), userId: "user",
    ...overrides
  };
}

const approval: McpApprovalRequest = { argumentsDigest: "a".repeat(64), definitionHash: "b".repeat(64), serverId: "jira",
  serverName: "Jira", toolName: "mcp_jira_create", toolTitle: "Create" };

describe("native tool batch", () => {
  it("runs calls in order and refuses unknown tools and invalid arguments without running them", async () => {
    const lookup = vi.fn(async ({ call }: { call: ModelToolCall }) => ok(call, `found ${String(call.arguments.id)}`));
    const { rows, store } = fakeStore();
    const outcome = await runToolBatch(deps({ lookup: tool("lookup", "none", lookup) }, store), { calls: 0 }, { round: 1, calls: [
      { arguments: { id: 1 }, id: "c1", name: "lookup" },
      { arguments: {}, id: "c2", name: "made_up" },
      { arguments: invalidProviderToolArguments(), id: "c3", name: "lookup" },
      { arguments: { id: 2 }, id: "c4", name: "lookup" }
    ] });
    expect(outcome.results.map((item) => [item.callId, item.outcome])).toEqual([
      ["c1", "complete"], ["c2", "error"], ["c3", "error"], ["c4", "complete"]
    ]);
    expect(outcome.results[0]!.output).toBe("found 1");
    expect(lookup).toHaveBeenCalledTimes(2);
    const unknown = [...rows.values()].find((row) => row.providerCallId === "c2")!;
    expect(JSON.stringify(unknown.result)).toContain(TOOL_CALL_UNKNOWN);
    expect(outcome.results[1]!.output).toBe(UNKNOWN_TOOL_CALL_MESSAGE);
    // An unknown name and malformed arguments are mistakes the model can correct in its next call.
    expect(outcome).toMatchObject({ correctable: 2, executed: 2 });
  });

  it("tells a call of a replaced tool what to use instead, and records it as an unknown call", async () => {
    const { rows, store } = fakeStore();
    const batch = deps({ lookup: tool("lookup", "none", vi.fn()) }, store);
    const registry: ToolRegistry = { ...batch.registry,
      replacement: (name) => name === "save_skill" ? "save_skill is not available in this chat. Use manage_skill instead." : undefined };
    const outcome = await runToolBatch({ ...batch, registry }, { calls: 0 }, { round: 1, calls: [
      { arguments: { directory: "/workspace/project/x" }, id: "c1", name: "save_skill" },
      { arguments: {}, id: "c2", name: "made_up" }
    ] });
    expect(outcome.results.map((item) => [item.outcome, item.output])).toEqual([
      ["error", "save_skill is not available in this chat. Use manage_skill instead."], ["error", UNKNOWN_TOOL_CALL_MESSAGE]
    ]);
    // The step list reads both as the plain unknown calls they are.
    for (const row of rows.values()) expect(unknownToolCall({ ...row, result: row.result as never })).not.toBeNull();
    expect(outcome).toMatchObject({ correctable: 2, executed: 0 });
  });

  it("tells a call of an Auto tool an earlier turn loaded how to load it in this answer", async () => {
    const { store } = fakeStore();
    const batch = deps({ find_tools: tool("find_tools", "none", vi.fn()) }, store);
    const registry: ToolRegistry = { ...batch.registry, mcpLoadCall: (name, id) => name === "mcp_jira_get_issue"
      ? { arguments: { query: `select:${name}` }, id, name: "find_tools" } : undefined };
    const outcome = await runToolBatch({ ...batch, registry }, { calls: 0 }, { round: 1, calls: [
      { arguments: { key: "A-1" }, id: "c1", name: "mcp_jira_get_issue" }, { arguments: {}, id: "c2", name: "made_up" }
    ] });
    expect(outcome.results.map((item) => item.output)).toEqual([AUTO_TOOL_NOT_LOADED_OUTPUT("mcp_jira_get_issue", "select:mcp_jira_get_issue"),
      UNKNOWN_TOOL_CALL_MESSAGE]);
    expect(outcome).toMatchObject({ correctable: 2, executed: 0 });
  });

  it("sends nothing for a tool whose connection the answer lost, and tells the model its one next step instead of a repeat", async () => {
    const execute = vi.fn(async ({ call }: { call: ModelToolCall }) => ok(call));
    const lost = () => {
      const { rows, store } = fakeStore();
      return { batch: deps({ mcp_tracker_get_card: tool("mcp_tracker_get_card", "none", execute, { links: () => null }) }, store), rows, store };
    };
    const calls = [{ arguments: { id: 1 }, id: "c1", name: "mcp_tracker_get_card" }];
    const auto = lost();
    const registry: ToolRegistry = { ...auto.batch.registry, mcpLoadCall: (name, id) => name === "mcp_tracker_get_card"
      ? { arguments: { query: `select:${name}` }, id, name: "find_tools" } : undefined };
    const underAuto = await runToolBatch({ ...auto.batch, registry }, { calls: 0 }, { calls, round: 1 });
    expect(underAuto.results[0]).toMatchObject({ outcome: "error", output: TOOL_BINDING_UNAVAILABLE_OUTPUT("select:mcp_tracker_get_card") });
    expect(underAuto.results[0]!.output).toContain("Call find_tools with query \"select:mcp_tracker_get_card\" once");
    expect(JSON.stringify([...auto.rows.values()][0]!.result)).toContain("tool_binding_unavailable");
    // Without Auto, find_tools cannot load it again: the model goes on without it.
    const loadAll = lost();
    const withoutAuto = await runToolBatch(loadAll.batch, { calls: 0 }, { calls, round: 1 });
    expect(withoutAuto.results[0]!.output).toBe(TOOL_BINDING_UNAVAILABLE_OUTPUT());
    expect(withoutAuto.results[0]!.output).not.toContain("find_tools");
    expect(execute).not.toHaveBeenCalled();
    expect(auto.store.begin).not.toHaveBeenCalled();
    expect(loadAll.store.begin).not.toHaveBeenCalled();
  });

  it("ends at the approval point: a gated call is not sent and gets a waiting result", async () => {
    const create = vi.fn(async ({ call }: { call: ModelToolCall }) => ok(call));
    const { store } = fakeStore({ gated: true });
    const outcome = await runToolBatch(deps({ create: tool("create", "external", create, { approval: () => approval }) }, store),
      { calls: 0 }, { calls: [{ arguments: { title: "x" }, id: "c1", name: "create" }], round: 1 });
    expect(create).not.toHaveBeenCalled();
    expect(outcome.approvals).toEqual(["approval-1"]);
    expect(outcome.results[0]).toMatchObject({ outcome: "error", output: APPROVAL_PENDING_OUTPUT });
  });

  it("names the approval card's buttons as the user sees them, on the web and in Telegram", () => {
    // A model told a user to press a button that does not exist; the card is English-only and the model never sees it.
    expect(APPROVAL_PENDING_OUTPUT).toBe("Not sent: this call can change data, so it waits for the user's decision on an " +
      "approval card in the chat, whose buttons read \"Allow once\", \"Always allow for this server\" and \"Deny\". If the " +
      "user allows it, it runs and you continue from its result; do not call it again meanwhile. When you mention the card, " +
      "say in one short sentence what the call will do and quote those labels exactly as written, in English: never " +
      "translate them or name a button that is not there. If the user has already allowed calls of this server in this " +
      "chat, or several cards wait at once, add that \"Always allow for this server\" stops further cards for this server.");
    expect(UNKNOWN_OUTCOME_APPROVAL_OUTPUT).toBe("Not sent: an identical earlier call failed after it may have been sent, so " +
      "its effect is unknown. Check the current state if you can and tell the user what you found; the user decides on the " +
      "approval card in the chat whether to send it again, with the buttons \"Allow once\", \"Always allow for this server\" " +
      "and \"Deny\" (quote these labels exactly as written, in English). Do not call it again meanwhile.");
    for (const label of Object.values(MCP_APPROVAL_BUTTON_LABELS)) {
      expect(APPROVAL_PENDING_OUTPUT).toContain(`"${label}"`);
      expect(UNKNOWN_OUTCOME_APPROVAL_OUTPUT).toContain(`"${label}"`);
    }
  });

  it("retries a read-only call that failed in transport but never re-sends an external one", async () => {
    const network = () => Object.assign(new TypeError("fetch failed"), {});
    let reads = 0;
    const read = vi.fn(async ({ call }: { call: ModelToolCall }) => {
      reads += 1;
      if (reads < 3) throw network();
      return ok(call);
    });
    const write = vi.fn(async () => { throw network(); });
    const { store } = fakeStore();
    const outcome = await runToolBatch(deps({ read: tool("read", "none", read), write: tool("write", "external", write) }, store),
      { calls: 0 }, { calls: [{ arguments: {}, id: "c1", name: "read" }, { arguments: {}, id: "c2", name: "write" }], round: 1 });
    expect(read).toHaveBeenCalledTimes(3);
    expect(write).toHaveBeenCalledTimes(1);
    expect(outcome.results[0]!.outcome).toBe("complete");
    expect(outcome.results[1]!.outcome).toBe("unknown");
    expect(outcome.results[1]!.output).toContain("effect is unknown");
  });

  it("tells the model why a read-only MCP call failed and what to do next, and keeps a write's unknown outcome as it was", async () => {
    const tooLarge = () => new McpClientSessionError({ code: "mcp_call_result_too_large", maxBytes: 16 * 1_048_576, operation: "call_tool" });
    const guidance = (error: unknown) => mcpToolFailureGuidance(error, "read_only");
    const read = vi.fn(async () => { throw tooLarge(); });
    const write = vi.fn(async () => { throw tooLarge(); });
    const { rows, store } = fakeStore();
    const outcome = await runToolBatch(deps({ read: tool("read", "none", read, { failureGuidance: guidance }),
      write: tool("write", "external", write, { failureGuidance: guidance }) }, store),
    { calls: 0 }, { calls: [{ arguments: {}, id: "c1", name: "read" }, { arguments: {}, id: "c2", name: "write" }], round: 1 });
    expect(read).toHaveBeenCalledTimes(1);
    expect(outcome.results[0]).toMatchObject({ outcome: "error" });
    expect(JSON.parse(outcome.results[0]!.output)).toEqual({ error: "mcp_call_result_too_large", reason: "result_too_large",
      message: guidance(tooLarge()).message });
    expect(outcome.results[0]!.output).toContain("larger than the 16 MB limit");
    expect(outcome.results[0]!.output).toContain("nothing changed");
    const saved = [...rows.values()].find((row) => row.providerCallId === "c1")!;
    expect(JSON.stringify(saved.result)).toContain("result_too_large");
    expect(outcome.results[1]).toMatchObject({ outcome: "unknown" });
    expect(JSON.parse(outcome.results[1]!.output)).toEqual({ error: "mcp_call_result_too_large", outcome: "unknown",
      message: "The call failed after it may have been sent; its effect is unknown and it was not repeated. " +
        "Check its effect before trying again." });
    // A tool without guidance keeps the generic words.
    const plain = vi.fn(async () => { throw new Error("PRIVATE_SERVER_TEXT_CANARY"); });
    const other = await runToolBatch(deps({ plain: tool("plain", "none", plain) }, fakeStore().store), { calls: 0 },
      { calls: [{ arguments: {}, id: "c3", name: "plain" }], round: 1 });
    expect(JSON.parse(other.results[0]!.output)).toEqual({ error: "tool_execution_failed", message: "The tool failed; nothing changed." });
  });

  it("starts no retry of a read-only call once the tool time ran out while it was running", async () => {
    let timeLeft = true;
    // The attempt fails in transport after the tool time ran out: trying again would start the call anew.
    const read = vi.fn(async () => { timeLeft = false; throw new TypeError("fetch failed"); });
    const { store } = fakeStore();
    const outcome = await runToolBatch(deps({ read: tool("read", "none", read) }, store, { maxToolCalls: null,
      toolTimeLeft: () => timeLeft }), { calls: 0 }, { calls: [{ arguments: {}, id: "c1", name: "read" }], round: 1 });
    expect(read).toHaveBeenCalledOnce();
    expect(outcome.results[0]!.outcome).toBe("error");
    expect(outcome.executed).toBe(1);
  });

  it("starts no retry whose backoff crossed the tool time", async () => {
    let timeLeft = true;
    let attempts = 0;
    const read = vi.fn(async ({ call }: { call: ModelToolCall }) => {
      attempts += 1;
      if (attempts === 1) throw new TypeError("fetch failed");
      return ok(call);
    });
    const { store } = fakeStore();
    // The tool time runs out while the batch waits to try the read again.
    const outcome = await runToolBatch(deps({ read: tool("read", "none", read) }, store, { maxToolCalls: null,
      sleep: async () => { timeLeft = false; }, toolTimeLeft: () => timeLeft }), { calls: 0 },
    { calls: [{ arguments: {}, id: "c1", name: "read" }], round: 1 });
    expect(read).toHaveBeenCalledOnce();
    expect(outcome.results[0]!.outcome).toBe("error");
  });

  it("never sends an external call again after an identical one's outcome became unknown", async () => {
    // Regression: a write whose transport failed was sent a second time when the model asked again.
    const write = vi.fn(async () => { throw new TypeError("fetch failed"); });
    const { store } = fakeStore();
    const batch = deps({ write: tool("write", "external", write) }, store);
    const state = { calls: 0 };
    const first = await runToolBatch(batch, state, { calls: [{ arguments: { title: "one issue" }, id: "c1", name: "write" }], round: 1 });
    expect(first.results[0]!.outcome).toBe("unknown");
    const again = await runToolBatch(batch, state, { calls: [{ arguments: { title: "one issue" }, id: "c2", name: "write" }], round: 2 });
    expect(write).toHaveBeenCalledTimes(1);
    expect(again.results[0]).toMatchObject({ outcome: "error", output: UNKNOWN_OUTCOME_REPEAT_OUTPUT });
    // The refusal asks for a read-only check, so tools stay open for it (review finding).
    expect(again).toMatchObject({ correctable: 1, executed: 0 });
    expect(JSON.stringify((store.refuse.mock.calls.at(-1)![0] as { result: unknown }).result)).toContain("tool_outcome_unknown_repeat");
    // Other arguments are another effect; after the user wrote, the model may send it again.
    await runToolBatch(batch, state, { calls: [{ arguments: { title: "another issue" }, id: "c3", name: "write" }], round: 3 });
    expect(write).toHaveBeenCalledTimes(2);
    batch.unknownEffects.userSpoke();
    await runToolBatch(batch, state, { calls: [{ arguments: { title: "one issue" }, id: "c4", name: "write" }], round: 4 });
    expect(write).toHaveBeenCalledTimes(3);
  });

  it("asks the user in the approval card before an MCP call equivalent to one with an unknown outcome, whatever the consent", async () => {
    const create = vi.fn(async ({ call }: { call: ModelToolCall }) => ok(call));
    const { store } = fakeStore({ gated: true });
    // Always allowed: the tool asks for no approval of its own.
    const batch = deps({ create: tool("create", "external", create, { retryApproval: () => approval }) }, store);
    batch.unknownEffects.record({ arguments: { title: "x" }, name: "create" }, "unknown");
    batch.unknownEffects.userSpoke();
    const outcome = await runToolBatch(batch, { calls: 0 }, { calls: [{ arguments: { title: "x" }, id: "c1", name: "create" }], round: 1 });
    expect(create).not.toHaveBeenCalled();
    expect(store.begin).toHaveBeenCalledWith(expect.objectContaining({ approval }));
    expect(outcome.approvals).toEqual(["approval-1"]);
    expect(outcome.results[0]).toMatchObject({ outcome: "error", output: UNKNOWN_OUTCOME_APPROVAL_OUTPUT });
    // The answer places the approval card; the model is never told where it is.
    expect(UNKNOWN_OUTCOME_APPROVAL_OUTPUT).not.toMatch(/above|below/u);
  });

  it("asks before the model repeats a write guest code lost during this run, whatever the consent (review 2026-12-09)", async () => {
    const { store } = fakeStore({ gated: true });
    // The branch's guest receipts as the store reads them when each call is about to be sent.
    let guestUnknownAt: Date | null = null;
    const codeUnknownAfter = vi.fn(async () => guestUnknownAt);
    const create = vi.fn(async ({ call }: { call: ModelToolCall }) => ok(call));
    // A Workspace command whose script sends the write and loses its response, after the run started.
    const script = vi.fn(async ({ call }: { call: ModelToolCall }) => {
      guestUnknownAt = new Date("2026-12-09T10:00:00Z");
      return ok(call, "Traceback: response lost");
    });
    // Always allowed: the tool asks for no approval of its own.
    const batch = deps({ create: tool("create", "external", create, { approvedBy: "allow-1", retryApproval: () => approval }),
      run_code: tool("run_code", "external", script) }, { ...store, codeUnknownAfter });
    const state = { calls: 0 };
    await runToolBatch(batch, state, { calls: [{ arguments: { code: "create()" }, id: "c0", name: "run_code" }], round: 1 });
    const outcome = await runToolBatch(batch, state, { calls: [{ arguments: { title: "x" }, id: "c1", name: "create" }], round: 2 });
    expect(codeUnknownAfter).toHaveBeenLastCalledWith({ chatId: "chat", key: approval, runId: "run", userId: "user" });
    expect(create).not.toHaveBeenCalled();
    expect(store.begin).toHaveBeenLastCalledWith(expect.objectContaining({ approval, approvalAfter: new Date("2026-12-09T10:00:00Z"),
      approvedBy: "allow-1" }));
    expect(outcome.approvals).toEqual(["approval-1"]);
    expect(outcome.results[0]).toMatchObject({ outcome: "error", output: UNKNOWN_OUTCOME_APPROVAL_OUTPUT });
  });

  it("sends a consented call no guest receipt repeats, naming the run's decision for the store to use up (review 2026-12-09)", async () => {
    const { store } = fakeStore({ gated: true });
    const codeUnknownAfter = vi.fn(async () => null);
    const create = vi.fn(async ({ call }: { call: ModelToolCall }) => ok(call));
    const read = vi.fn(async ({ call }: { call: ModelToolCall }) => ok(call));
    const batch = deps({ create: tool("create", "external", create, { approvedBy: "allow-1", retryApproval: () => approval }),
      read: tool("read", "none", read, { retryApproval: () => approval }) }, { ...store, codeUnknownAfter });
    await runToolBatch(batch, { calls: 0 }, { calls: [{ arguments: { title: "x" }, id: "c1", name: "create" },
      { arguments: {}, id: "c2", name: "read" }], round: 1 });
    expect(create).toHaveBeenCalledTimes(1);
    // The model re-formed the approved call after the user wrote: no continuation names it, the run's decision still goes.
    expect(store.begin).toHaveBeenCalledWith(expect.objectContaining({ approvedBy: "allow-1", providerCallId: "c1" }));
    expect(store.begin).not.toHaveBeenCalledWith(expect.objectContaining({ approval: expect.anything() }));
    // A read-only call is never a repeat of a write.
    expect(codeUnknownAfter).toHaveBeenCalledTimes(1);
  });

  it("sends the continuation's approved call with the Allow that names it, and a completed call settles the effect", async () => {
    const create = vi.fn(async ({ call }: { call: ModelToolCall }) => ok(call));
    const { store } = fakeStore();
    const batch = deps({ create: tool("create", "external", create, { retryApproval: () => approval }) }, store);
    // The uncertain attempt was earlier; a completion at the same moment would keep the fence.
    batch.unknownEffects.record({ arguments: { title: "x" }, name: "create" }, "unknown", new Date(Date.now() - 1_000));
    await runToolBatch(batch, { calls: 0 }, { approved: { approvalId: "approval-9", callId: "c1" },
      calls: [{ arguments: { title: "x" }, id: "c1", name: "create" }], round: 0 });
    expect(store.begin).toHaveBeenCalledWith(expect.objectContaining({ approval, approvedBy: "approval-9", providerCallId: "c1" }));
    expect(create).toHaveBeenCalledTimes(1);
    expect(batch.unknownEffects.find({ arguments: { title: "x" }, name: "create" })).toBeNull();
  });

  it("hands the model the result even when the call's record cannot be settled", async () => {
    const write = vi.fn(async ({ call }: { call: ModelToolCall }) => ok(call, "created"));
    const { store } = fakeStore();
    store.settle.mockRejectedValueOnce(new Error("database restarted"));
    const retried = await runToolBatch(deps({ write: tool("write", "external", write) }, store), { calls: 0 },
      { calls: [{ arguments: { title: "a" }, id: "c1", name: "write" }], round: 1 });
    expect(retried.results[0]).toMatchObject({ outcome: "complete", output: "created" });
    expect(store.settle).toHaveBeenCalledTimes(2);
    store.settle.mockRejectedValue(new Error("database down"));
    const unsettled = await runToolBatch(deps({ write: tool("write", "external", write) }, store), { calls: 0 },
      { calls: [{ arguments: { title: "b" }, id: "c2", name: "write" }], round: 2 });
    expect(unsettled.results[0]).toMatchObject({ outcome: "complete", output: "created" });
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("refuses calls beyond the run's call budget", async () => {
    const { store } = fakeStore();
    const outcome = await runToolBatch(deps({ lookup: tool("lookup", "none", async ({ call }) => ok(call)) }, store,
      { maxToolCalls: 1 }), { calls: 0 }, { calls: [{ arguments: { id: 1 }, id: "c1", name: "lookup" },
      { arguments: { id: 2 }, id: "c2", name: "lookup" }], round: 1 });
    expect(outcome.budgetExhausted).toBe(true);
    expect(outcome.results.map((item) => item.outcome)).toEqual(["complete", "error"]);
  });

  describe("a turn's own budget", () => {
    const budget = (limit: number) => ({ exempt: new Set(["record"]), limit, spent: { calls: 0 } });

    it("counts the turn's calls but its exempt tools, refuses past them, keeping recording open, and ends each counted result with what is left", async () => {
      const lookup = vi.fn(async ({ call }: { call: ModelToolCall }) => ok(call, `page ${String(call.arguments.page)}`));
      const record = vi.fn(async ({ call }: { call: ModelToolCall }) => ok(call, "recorded"));
      const { store } = fakeStore();
      const turnBudget = budget(2);
      const state = { calls: 0 };
      const outcome = await runToolBatch(deps({ lookup: tool("lookup", "none", lookup), record: tool("record", "local", record) }, store,
        { maxToolCalls: null, turnBudget }), state, { round: 1, calls: [
        { arguments: { page: 1 }, id: "c1", name: "lookup" },
        { arguments: { claim: "a" }, id: "r1", name: "record" },
        { arguments: { page: 2 }, id: "c2", name: "lookup" },
        { arguments: { page: 3 }, id: "c3", name: "lookup" },
        { arguments: { claim: "b" }, id: "r2", name: "record" }
      ] });
      expect(outcome.results.map((item) => [item.callId, item.outcome, item.output])).toEqual([
        ["c1", "complete", "page 1\n\nCalls left in this task: 1."],
        ["r1", "complete", "recorded"],
        ["c2", "complete", "page 2\n\nCalls left in this task: 0."],
        ["c3", "error", TURN_TOOL_CALL_LIMIT_OUTPUT(2)],
        // Recording is never what a spent budget refuses.
        ["r2", "complete", "recorded"]
      ]);
      // Not the loop's budget refusal, which closes every tool: what ran can still be recorded next round.
      expect(outcome.budgetExhausted).toBe(false);
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(record).toHaveBeenCalledTimes(2);
      expect(turnBudget.spent.calls).toBe(2);
      // The run's own count goes on as before: every call that ran, records included.
      expect(state.calls).toBe(4);
      const refused = store.refuse.mock.calls.at(-1)![0] as { providerCallId: string; result: unknown };
      expect(refused.providerCallId).toBe("c3");
      expect(JSON.stringify(refused.result)).toContain("turn_tool_call_limit_reached");
    });

    it("gives the count back for a call that never runs, so the budget pays for work done", async () => {
      const lookup = vi.fn(async ({ call }: { call: ModelToolCall }) => ok(call, "page"));
      const turnBudget = budget(2);
      const outcome = await runToolBatch(deps({ lookup: tool("lookup", "none", lookup), unbound: tool("unbound", "none", vi.fn(), { links: () => null }) },
        fakeStore().store, { maxToolCalls: null, turnBudget }), { calls: 0 }, { round: 1, calls: [
        { arguments: {}, id: "u1", name: "unbound" },
        { arguments: { page: 1 }, id: "c1", name: "lookup" },
        { arguments: { page: 2 }, id: "c2", name: "lookup" }
      ] });
      expect(outcome.results.map((item) => [item.callId, item.outcome])).toEqual([["u1", "error"], ["c1", "complete"], ["c2", "complete"]]);
      expect(outcome.results[0]!.output).not.toContain("Calls left in this task");
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(turnBudget.spent.calls).toBe(2);
    });

    it("keeps counting across the turn's batches, and the run's budget still refuses first when it is the smaller", async () => {
      const lookup = vi.fn(async ({ call }: { call: ModelToolCall }) => ok(call));
      const turnBudget = budget(3);
      const batch = deps({ lookup: tool("lookup", "none", lookup) }, fakeStore().store, { maxToolCalls: null, turnBudget });
      const state = { calls: 0 };
      const first = await runToolBatch(batch, state, { round: 1, calls: [{ arguments: { id: 1 }, id: "a", name: "lookup" }, { arguments: { id: 2 }, id: "b", name: "lookup" }] });
      expect(first.budgetExhausted).toBe(false);
      const second = await runToolBatch(batch, state, { round: 2, calls: [{ arguments: { id: 3 }, id: "c", name: "lookup" }, { arguments: { id: 4 }, id: "d", name: "lookup" }] });
      expect(second.results.map((item) => item.output)).toEqual(["done\n\nCalls left in this task: 0.", TURN_TOOL_CALL_LIMIT_OUTPUT(3)]);
      expect(second).toMatchObject({ budgetExhausted: false, executed: 1 });
      // A batch of only refused calls ran nothing, so the loop closes tools as for any such batch.
      const third = await runToolBatch(batch, state, { round: 3, calls: [{ arguments: { id: 7 }, id: "g", name: "lookup" }] });
      expect(third).toMatchObject({ budgetExhausted: false, correctable: 0, executed: 0 });

      const run = await runToolBatch(deps({ lookup: tool("lookup", "none", lookup) }, fakeStore().store, { maxToolCalls: 1, turnBudget: budget(5) }), { calls: 0 },
        { round: 1, calls: [{ arguments: { id: 5 }, id: "e", name: "lookup" }, { arguments: { id: 6 }, id: "f", name: "lookup" }] });
      expect(run.results.map((item) => item.output)).toEqual(["done\n\nCalls left in this task: 4.", TOOL_CALL_LIMIT_OUTPUT(1)]);
    });

    it("adds no line and refuses nothing without a turn budget", async () => {
      const lookup = vi.fn(async ({ call }: { call: ModelToolCall }) => ok(call));
      const calls = Array.from({ length: 20 }, (_, index) => ({ arguments: { id: index }, id: `c${index}`, name: "lookup" }));
      const outcome = await runToolBatch(deps({ lookup: tool("lookup", "none", lookup) }, fakeStore().store, { maxToolCalls: null }), { calls: 0 }, { round: 1, calls });
      expect(outcome.results.every((item) => item.output === "done")).toBe(true);
      expect(outcome.budgetExhausted).toBe(false);
    });
  });

  it("refuses no call for a count without a call budget, and still blocks an identical repeat", async () => {
    const lookup = vi.fn(async ({ call }: { call: ModelToolCall }) => ok(call, `page ${String(call.arguments.page)}`));
    const { store } = fakeStore();
    const batch = deps({ lookup: tool("lookup", "none", lookup) }, store, { maxToolCalls: null });
    const state = { calls: 0 };
    for (let round = 1; round <= 30; round += 1) {
      const outcome = await runToolBatch(batch, state, { round, calls: [
        { arguments: { page: round * 2 }, id: `a${round}`, name: "lookup" },
        { arguments: { page: round * 2 + 1 }, id: `b${round}`, name: "lookup" }
      ] });
      expect(outcome).toMatchObject({ budgetExhausted: false, executed: 2 });
    }
    expect(state.calls).toBe(60);
    expect(lookup).toHaveBeenCalledTimes(60);
    // Two identical successes, then the same call again: the repeat guard stops a loop no count stops any more.
    const same = (id: string) => ({ arguments: { page: 1 }, id, name: "lookup" });
    for (const [round, id] of [[31, "s1"], [32, "s2"]] as const) await runToolBatch(batch, state, { round, calls: [same(id)] });
    const third = await runToolBatch(batch, state, { round: 33, calls: [same("s3")] });
    expect(third.results[0]).toMatchObject({ outcome: "error" });
    expect(JSON.stringify((store.refuse.mock.calls.at(-1)![0] as { result: unknown }).result)).toContain(TOOL_CALL_REPEAT_BLOCKED);
    expect(third.budgetExhausted).toBe(false);
  });

  it("runs a serial tool's calls one at a time in the response's order, each recorded at its turn, beside the batch's other calls", async () => {
    const order: string[] = [];
    let release!: () => void;
    const first = new Promise<void>((resolve) => { release = resolve; });
    const ask = vi.fn(async ({ call }: { call: ModelToolCall }) => {
      order.push(`start ${call.id}`);
      if (call.id === "a1") await first;
      order.push(`end ${call.id}`);
      return ok(call);
    });
    const lookup = vi.fn(async ({ call }: { call: ModelToolCall }) => {
      order.push(`start ${call.id}`);
      return ok(call);
    });
    const { store } = fakeStore();
    const batch = deps({ ask: tool("ask", "local", ask, { serial: true }), lookup: tool("lookup", "none", lookup) }, store, { maxToolCalls: null });
    const running = runToolBatch(batch, { calls: 0 }, { round: 1, calls: [{ arguments: { question: 1 }, id: "a1", name: "ask" },
      { arguments: { question: 2 }, id: "a2", name: "ask" }, { arguments: {}, id: "l1", name: "lookup" }] });
    // The other tool's call does not wait for them.
    await vi.waitFor(() => expect([...order].sort()).toEqual(["start a1", "start l1"]));
    expect(vi.mocked(store.begin).mock.calls.map(([input]) => input.providerCallId).sort()).toEqual(["a1", "l1"]);
    release();
    const outcome = await running;
    expect(order.filter((entry) => !entry.endsWith("l1"))).toEqual(["start a1", "end a1", "start a2", "end a2"]);
    expect(outcome.results.map((item) => [item.callId, item.outcome])).toEqual([["a1", "complete"], ["a2", "complete"], ["l1", "complete"]]);
  });

  it("starts no serial call behind one the run's stop cut, even for a worker a slower call frees after the stop", async () => {
    const stop = new AbortController();
    let release!: () => void;
    const slow = new Promise<void>((resolve) => { release = resolve; });
    const ask = vi.fn(async ({ call }: { call: ModelToolCall }) => {
      stop.abort();
      throw new Error(`cut ${call.id}`);
    });
    const lookup = vi.fn(async ({ call }: { call: ModelToolCall }) => {
      await slow;
      return ok(call);
    });
    const { store } = fakeStore();
    const batch = deps({ ask: tool("ask", "local", ask, { serial: true }), lookup: tool("lookup", "none", lookup) }, store, { maxToolCalls: null, signal: stop.signal });
    await expect(runToolBatch(batch, { calls: 0 }, { round: 1, calls: [{ arguments: {}, id: "l1", name: "lookup" }, { arguments: { question: 1 }, id: "a1", name: "ask" },
      { arguments: { question: 2 }, id: "a2", name: "ask" }] })).rejects.toThrow("cut a1");
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ask).toHaveBeenCalledOnce();
    expect(vi.mocked(store.begin).mock.calls.map(([input]) => input.providerCallId)).not.toContain("a2");
  });

  it("queued serial calls leave workers for unrelated calls", async () => {
    const order: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const ask = vi.fn(async ({ call }: { call: ModelToolCall }) => {
      order.push(call.id);
      await held;
      return ok(call);
    });
    const lookup = vi.fn(async ({ call }: { call: ModelToolCall }) => {
      order.push(call.id);
      return ok(call);
    });
    const { store } = fakeStore();
    const asks = Array.from({ length: TOOL_BATCH_LIMITS.concurrency }, (_, index) => ({ arguments: { question: index }, id: `ask-${index}`, name: "ask" }));
    const running = runToolBatch(deps({ ask: tool("ask", "local", ask, { serial: true }), lookup: tool("lookup", "none", lookup) }, store, { maxToolCalls: null }),
      { calls: 0 }, { round: 1, calls: [...asks, { arguments: { page: 1 }, id: "after-1", name: "lookup" }, { arguments: { page: 2 }, id: "after-2", name: "lookup" }] });
    // What the answer may need finishes while the first question waits, and the others have no record yet.
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ask).toHaveBeenCalledOnce();
    expect(vi.mocked(store.begin).mock.calls.map(([input]) => input.providerCallId).sort()).toEqual(["after-1", "after-2", "ask-0"]);
    release();
    const outcome = await running;
    // Each question at its turn, and every result where its call stands.
    expect(order.filter((id) => id.startsWith("ask-"))).toEqual(asks.map((call) => call.id));
    expect(outcome.results.map((item) => item.callId)).toEqual([...asks.map((call) => call.id), "after-1", "after-2"]);
    expect(vi.mocked(store.begin).mock.calls.map(([input]) => [input.providerCallId, input.ordinal]))
      .toEqual(expect.arrayContaining(asks.map((call, ordinal) => [call.id, ordinal])));
  });

  it("runs a delegated tool's calls in places of their own, beside the batch's shared ones, and queues those past its own", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const started: string[] = [];
    const hold = async ({ call }: { call: ModelToolCall }) => {
      started.push(call.id);
      await held;
      return ok(call);
    };
    const { store } = fakeStore();
    const delegated = Array.from({ length: TOOL_BATCH_LIMITS.delegatedConcurrency + 1 }, (_, index) => ({ arguments: { name: `r${index}` }, id: `agent-${index}`, name: "agent" }));
    const lookups = Array.from({ length: TOOL_BATCH_LIMITS.concurrency + 1 }, (_, index) => ({ arguments: { page: index }, id: `look-${index}`, name: "lookup" }));
    const running = runToolBatch(deps({ agent: tool("agent", "local", vi.fn(hold), { delegated: true }), lookup: tool("lookup", "none", vi.fn(hold)) }, store, { maxToolCalls: null }),
      { calls: 0 }, { round: 1, calls: [...delegated, ...lookups] });
    // Every delegated call up to its own limit and every shared place's call start together; one of each waits.
    await vi.waitFor(() => expect(started).toHaveLength(TOOL_BATCH_LIMITS.delegatedConcurrency + TOOL_BATCH_LIMITS.concurrency));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started.filter((id) => id.startsWith("agent-"))).toHaveLength(TOOL_BATCH_LIMITS.delegatedConcurrency);
    expect(started.filter((id) => id.startsWith("look-"))).toHaveLength(TOOL_BATCH_LIMITS.concurrency);
    release();
    const outcome = await running;
    expect(started).toHaveLength(delegated.length + lookups.length);
    expect(outcome.results.map((item) => item.callId)).toEqual([...delegated, ...lookups].map((call) => call.id));
  });

  it("keeps a queued delegated call in its own places when the registry stops resolving its tool, and refuses it there", async () => {
    // Research's scoping limit drops call_subagent from the registry while a round's first calls run (codex review, 2026-11-03).
    let expired = false;
    const agent = tool("agent", "local", vi.fn(async ({ call }: { call: ModelToolCall }) => {
      expired = true;
      return ok(call);
    }), { delegated: true });
    const { store } = fakeStore();
    const batch = deps({ agent }, store, { maxToolCalls: null });
    const registry = batch.registry;
    const outcome = await runToolBatch({ ...batch, registry: { ...registry, resolve: (name) => expired ? undefined : registry.resolve(name) } }, { calls: 0 },
      { round: 1, calls: Array.from({ length: TOOL_BATCH_LIMITS.delegatedConcurrency + 1 }, (_, index) => ({ arguments: { name: `r${index}` }, id: `agent-${index}`, name: "agent" })) });
    expect(outcome.results).toHaveLength(TOOL_BATCH_LIMITS.delegatedConcurrency + 1);
    expect(outcome.results.at(-1)).toMatchObject({ callId: `agent-${TOOL_BATCH_LIMITS.delegatedConcurrency}`, outcome: "error" });
  });

  describe("calls on a shared resource", () => {
    /** Calls that each wait until the test releases them (before or after they started), and what started and ended. */
    function held() {
      const order: string[] = [];
      const gates = new Map<string, Readonly<{ promise: Promise<void>; release: () => void }>>();
      const gate = (id: string) => {
        let entry = gates.get(id);
        if (!entry) {
          let release!: () => void;
          const promise = new Promise<void>((resolve) => { release = resolve; });
          entry = { promise, release };
          gates.set(id, entry);
        }
        return entry;
      };
      const execute = vi.fn(async ({ call }: { call: ModelToolCall }) => {
        order.push(`start ${call.id}`);
        await gate(call.id).promise;
        order.push(`end ${call.id}`);
        return ok(call);
      });
      const started = () => order.flatMap((entry) => entry.startsWith("start ") ? [entry.slice("start ".length)] : []);
      const running = () => started().filter((id) => !order.includes(`end ${id}`));
      return { execute, order, release: (id: string) => gate(id).release(), running, started };
    }
    /** Lets every call that can start or settle do so. */
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
    const on = (key: string, reads: boolean) => ({ resource: () => ({ key, reads }) });
    const callTo = (name: string, id: string): ModelToolCall => ({ arguments: { id }, id, name });

    it("starts a shell call after the Workspace change before it settled", async () => {
      const calls = held();
      const registry = { write: tool("write", "external", calls.execute, on("workspace", false)),
        shell: tool("shell", "external", calls.execute, on("workspace", false)) };
      const running = runToolBatch(deps(registry, fakeStore().store, { maxToolCalls: null }), { calls: 0 },
        { round: 1, calls: [callTo("write", "w1"), callTo("shell", "s1")] });
      await flush();
      expect(calls.started()).toEqual(["w1"]);
      calls.release("s1");
      calls.release("w1");
      const outcome = await running;
      expect(calls.order).toEqual(["start w1", "end w1", "start s1", "end s1"]);
      expect(outcome.results.map((item) => [item.callId, item.outcome])).toEqual([["w1", "complete"], ["s1", "complete"]]);
    });

    it("runs Workspace reads side by side, and in read, change, read each waits for the one before it", async () => {
      const reads = held();
      const registry = { read: tool("read", "none", reads.execute, on("workspace", true)) };
      const together = runToolBatch(deps(registry, fakeStore().store, { maxToolCalls: null }), { calls: 0 },
        { round: 1, calls: [callTo("read", "r1"), callTo("read", "r2"), callTo("read", "r3")] });
      await vi.waitFor(() => expect(reads.running()).toEqual(["r1", "r2", "r3"]));
      for (const id of ["r1", "r2", "r3"]) reads.release(id);
      await together;

      const mixed = held();
      const mixedRegistry = { read: tool("read", "none", mixed.execute, on("workspace", true)),
        write: tool("write", "external", mixed.execute, on("workspace", false)) };
      const running = runToolBatch(deps(mixedRegistry, fakeStore().store, { maxToolCalls: null }), { calls: 0 },
        { round: 1, calls: [callTo("read", "a"), callTo("write", "b"), callTo("read", "c")] });
      await flush();
      expect(mixed.started()).toEqual(["a"]);
      mixed.release("a");
      await vi.waitFor(() => expect(mixed.started()).toEqual(["a", "b"]));
      await flush();
      expect(mixed.running()).toEqual(["b"]);
      mixed.release("b");
      await vi.waitFor(() => expect(mixed.started()).toEqual(["a", "b", "c"]));
      mixed.release("c");
      await running;
      expect(mixed.order).toEqual(["start a", "end a", "start b", "end b", "start c", "end c"]);
    });

    it("runs two changes of one MCP server in order, a call of another server and a read of the first beside them", async () => {
      const calls = held();
      const registry = {
        mcp_a_get: tool("mcp_a_get", "none", calls.execute, on("mcp:a", true)),
        mcp_a_create: tool("mcp_a_create", "external", calls.execute, on("mcp:a", false)),
        mcp_a_update: tool("mcp_a_update", "external", calls.execute, on("mcp:a", false)),
        mcp_b_create: tool("mcp_b_create", "external", calls.execute, on("mcp:b", false))
      };
      const running = runToolBatch(deps(registry, fakeStore().store, { maxToolCalls: null }), { calls: 0 }, { round: 1, calls: [
        callTo("mcp_a_get", "get"), callTo("mcp_a_create", "create"), callTo("mcp_b_create", "other"), callTo("mcp_a_update", "update")
      ] });
      // The read of server A and server B's call start at once; A's first change waits only for the read before it.
      await flush();
      expect(calls.started()).toEqual(["get", "other"]);
      calls.release("get");
      await vi.waitFor(() => expect(calls.running()).toEqual(["other", "create"]));
      await flush();
      expect(calls.started()).not.toContain("update");
      calls.release("create");
      await vi.waitFor(() => expect(calls.running()).toEqual(["other", "update"]));
      calls.release("update");
      calls.release("other");
      const outcome = await running;
      expect(calls.order.filter((entry) => !entry.endsWith("other") && !entry.endsWith("get")))
        .toEqual(["start create", "end create", "start update", "end update"]);
      expect(outcome.results.map((item) => item.callId)).toEqual(["get", "create", "other", "update"]);
    });

    it("runs a computer write before the command after it, and a computer read beside calls of other resources", async () => {
      const calls = held();
      const registry = {
        computer_read: tool("computer_read", "none", calls.execute, on("computer", true)),
        computer_write: tool("computer_write", "external", calls.execute, on("computer", false)),
        computer_shell: tool("computer_shell", "external", calls.execute, on("computer", false)),
        shell: tool("shell", "external", calls.execute, on("workspace", false)),
        lookup: tool("lookup", "none", calls.execute)
      };
      const running = runToolBatch(deps(registry, fakeStore().store, { maxToolCalls: null }), { calls: 0 }, { round: 1, calls: [
        callTo("computer_read", "read"), callTo("shell", "workspace"), callTo("lookup", "plain"), callTo("computer_write", "write"),
        callTo("computer_shell", "command")
      ] });
      await flush();
      expect(calls.started()).toEqual(["read", "workspace", "plain"]);
      calls.release("read");
      await vi.waitFor(() => expect(calls.started()).toContain("write"));
      await flush();
      expect(calls.started()).not.toContain("command");
      calls.release("write");
      await vi.waitFor(() => expect(calls.started()).toContain("command"));
      for (const id of ["workspace", "plain", "command"]) calls.release(id);
      await running;
      expect(calls.order.indexOf("start command")).toBeGreaterThan(calls.order.indexOf("end write"));
    });

    it("gives the reads behind a change every place once it settled", async () => {
      const calls = held();
      const registry = { read: tool("read", "none", calls.execute, on("workspace", true)),
        write: tool("write", "external", calls.execute, on("workspace", false)) };
      const reads = Array.from({ length: TOOL_BATCH_LIMITS.concurrency }, (_, index) => callTo("read", `r${index}`));
      const running = runToolBatch(deps(registry, fakeStore().store, { maxToolCalls: null }), { calls: 0 },
        { round: 1, calls: [callTo("write", "w"), ...reads, callTo("read", "late")] });
      await flush();
      expect(calls.started()).toEqual(["w"]);
      calls.release("w");
      // Every place runs a read at once: the places the waiting reads did not take were kept for them.
      await vi.waitFor(() => expect(calls.running()).toEqual(reads.map((item) => item.id)));
      await flush();
      expect(calls.started()).not.toContain("late");
      calls.release("r0");
      await vi.waitFor(() => expect(calls.started()).toContain("late"));
      for (const id of [...reads.slice(1).map((item) => item.id), "late"]) calls.release(id);
      const outcome = await running;
      expect(outcome.results.map((item) => [item.callId, item.outcome]))
        .toEqual(["w", ...reads.map((item) => item.id), "late"].map((id) => [id, "complete"]));
    });

    it("lets a call refused before it was sent release its resource for the calls behind it", async () => {
      const calls = held();
      const registry = { write: tool("write", "external", calls.execute, on("workspace", false)),
        shell: tool("shell", "external", calls.execute, on("workspace", false)),
        unbound: tool("unbound", "external", calls.execute, { ...on("workspace", false), links: () => null }) };
      const running = runToolBatch(deps(registry, fakeStore().store, { maxToolCalls: null }), { calls: 0 }, { round: 1, calls: [
        callTo("write", "w"), { arguments: invalidProviderToolArguments(), id: "bad", name: "write" }, callTo("unbound", "gone"), callTo("shell", "s")
      ] });
      await flush();
      expect(calls.started()).toEqual(["w"]);
      calls.release("w");
      // Both refusals settle without being sent, and the command behind them starts.
      await vi.waitFor(() => expect(calls.started()).toEqual(["w", "s"]));
      calls.release("s");
      const outcome = await running;
      expect(outcome.results.map((item) => [item.callId, item.outcome])).toEqual([["w", "complete"], ["bad", "error"], ["gone", "error"],
        ["s", "complete"]]);
    });

    it("lets a call waiting for approval release its resource, and never sends it", async () => {
      const calls = held();
      const registry = { create: tool("create", "external", calls.execute, { ...on("mcp:a", false), approval: () => approval }),
        update: tool("update", "external", calls.execute, on("mcp:a", false)) };
      calls.release("u");
      const outcome = await runToolBatch(deps(registry, fakeStore({ gated: true }).store, { maxToolCalls: null }), { calls: 0 },
        { round: 1, calls: [callTo("create", "c"), callTo("update", "u")] });
      expect(calls.started()).toEqual(["u"]);
      expect(outcome.approvals).toEqual(["approval-1"]);
      expect(outcome.results.map((item) => [item.callId, item.outcome])).toEqual([["c", "error"], ["u", "complete"]]);
    });

    it("refuses a call of a tool find_tools loaded in the same response, which never passes its server's order", async () => {
      const calls = held();
      const tools: Record<string, EngineTool> = {
        mcp_a_get: tool("mcp_a_get", "none", calls.execute, on("mcp:a", true))
      };
      const write = tool("mcp_a_write", "external", calls.execute, on("mcp:a", false));
      const findTools = tool("find_tools", "none", vi.fn(async ({ call: made }: { call: ModelToolCall }) => {
        await calls.execute({ call: made });
        tools.mcp_a_write = write;
        return ok(made, "Loaded mcp_a_write.");
      }));
      const { rows, store } = fakeStore();
      const batch = deps({}, store, { maxToolCalls: null });
      const registry: ToolRegistry = { ...batch.registry, resolve: (name) => name === "find_tools" ? findTools : tools[name] };
      const running = runToolBatch({ ...batch, registry }, { calls: 0 }, { round: 1, calls: [
        callTo("find_tools", "find"), callTo("mcp_a_get", "r1"), callTo("mcp_a_get", "r2"), callTo("mcp_a_get", "r3"),
        callTo("mcp_a_write", "w")
      ] });
      // The write waits for a place, and gets one once find_tools has loaded its tool, while the three reads still run.
      await vi.waitFor(() => expect(calls.running()).toEqual(["find", "r1", "r2", "r3"]));
      calls.release("find");
      await vi.waitFor(() => expect(rows.size).toBe(5));
      await flush();
      expect(calls.started()).not.toContain("w");
      for (const id of ["r1", "r2", "r3"]) calls.release(id);
      const outcome = await running;
      expect(outcome.results[4]).toMatchObject({ callId: "w", outcome: "error", output: TOOL_ADDED_DURING_RESPONSE_OUTPUT("mcp_a_write") });
      expect(TOOL_ADDED_DURING_RESPONSE_OUTPUT("mcp_a_write")).toBe("Not run: mcp_a_write became available only while this " +
        "response's calls ran, after this call was made, so nothing was sent. Call the tool again now.");
      // Recorded as the plain unknown call it was for this response, a mistake the model corrects with its next call.
      const refused = [...rows.values()].find((row) => row.providerCallId === "w")!;
      expect(unknownToolCall({ ...refused, result: refused.result as never })).not.toBeNull();
      expect(outcome).toMatchObject({ correctable: 1, executed: 4 });
      // The next response's call has its place, behind the reads of its server.
      const next = runToolBatch({ ...batch, registry }, { calls: 0 }, { round: 2, calls: [callTo("mcp_a_get", "r4"),
        callTo("mcp_a_write", "w2")] });
      await vi.waitFor(() => expect(calls.started()).toContain("r4"));
      await flush();
      expect(calls.started()).not.toContain("w2");
      calls.release("r4");
      calls.release("w2");
      expect((await next).results.map((item) => [item.callId, item.outcome])).toEqual([["r4", "complete"], ["w2", "complete"]]);
    });

    it("refuses a call that starts beside find_tools, before its tool was loaded, with the ordinary unknown-tool refusal", async () => {
      const calls = held();
      const tools: Record<string, EngineTool> = {};
      const findTools = tool("find_tools", "none", vi.fn(async ({ call: made }: { call: ModelToolCall }) => {
        await calls.execute({ call: made });
        tools.mcp_a_write = tool("mcp_a_write", "external", calls.execute, on("mcp:a", false));
        return ok(made);
      }));
      const batch = deps({}, fakeStore().store, { maxToolCalls: null });
      const registry: ToolRegistry = { ...batch.registry, resolve: (name) => name === "find_tools" ? findTools : tools[name] };
      calls.release("find");
      const outcome = await runToolBatch({ ...batch, registry }, { calls: 0 }, { round: 1, calls: [callTo("find_tools", "find"),
        callTo("mcp_a_write", "w")] });
      // Started beside find_tools, before its tool was loaded: the ordinary unknown-tool refusal.
      expect(outcome.results.map((item) => [item.callId, item.output])).toEqual([["find", "done"], ["w", UNKNOWN_TOOL_CALL_MESSAGE]]);
      expect(calls.started()).toEqual(["find"]);
    });

    it.each([
      ["throws on the stop", true],
      ["settles after the stop", false]
    ] as const)("ends the batch without sending the calls waiting behind a change that %s", async (_name, throws) => {
      const stop = new AbortController();
      const calls = held();
      const write = vi.fn(async ({ call }: { call: ModelToolCall }) => {
        stop.abort();
        if (throws) throw new DOMException("aborted", "AbortError");
        return ok(call);
      });
      const registry = { write: tool("write", "external", write, on("workspace", false)),
        read: tool("read", "none", calls.execute, on("workspace", true)),
        shell: tool("shell", "external", calls.execute, on("workspace", false)) };
      const { store } = fakeStore();
      await expect(runToolBatch(deps(registry, store, { maxToolCalls: null, signal: stop.signal }), { calls: 0 }, { round: 1, calls: [
        callTo("write", "w"), callTo("read", "r1"), callTo("read", "r2"), callTo("shell", "s")
      ] })).rejects.toBeDefined();
      await flush();
      expect(write).toHaveBeenCalledOnce();
      expect(calls.execute).not.toHaveBeenCalled();
      expect(vi.mocked(store.begin).mock.calls.map(([input]) => input.providerCallId)).toEqual(["w"]);
    });
  });

  it("starts no queued call after the tool time ran out, lets running calls settle and still runs the reserved report", async () => {
    let timeLeft = true;
    let started = 0;
    let release!: () => void;
    const wave = new Promise<void>((resolve) => { release = resolve; });
    // The first wave is running when the tool time runs out: it settles, and a call that waited behind it must not start.
    const lookup = vi.fn(async ({ call }: { call: ModelToolCall }) => {
      started += 1;
      if (started === TOOL_BATCH_LIMITS.concurrency) { timeLeft = false; release(); }
      await wave;
      return ok(call);
    });
    const { rows, store } = fakeStore();
    const batch = deps({ lookup: tool("lookup", "none", lookup) }, store, { maxToolCalls: null, toolTimeLeft: () => timeLeft });
    const outcome = await runToolBatch(batch, { calls: 0 }, { round: 1, calls: Array.from({ length: 6 }, (_, index) => (
      { arguments: { page: index }, id: `c${index}`, name: "lookup" })) });
    expect(outcome.results.map((item) => [item.callId, item.outcome])).toEqual([
      ["c0", "complete"], ["c1", "complete"], ["c2", "complete"], ["c3", "complete"], ["c4", "error"], ["c5", "error"]
    ]);
    expect(outcome.results[4]!.output).toBe(TOOL_TIME_EXHAUSTED_OUTPUT);
    expect(outcome).toMatchObject({ budgetExhausted: true, executed: 4 });
    expect(lookup).toHaveBeenCalledTimes(4);
    const refused = [...rows.values()].filter((row) => JSON.stringify(row.result).includes("tool_time_exhausted"));
    expect(refused.map((row) => row.providerCallId)).toEqual(["c4", "c5"]);

    // Past the tool time, only the reserved report's first call still runs.
    const report = vi.fn(async ({ call }: { call: ModelToolCall }) => ok(call, "recorded"));
    const late = deps({ lookup: tool("lookup", "none", lookup), report_monitoring_result: tool("report_monitoring_result", "local", report) },
      fakeStore().store, { maxToolCalls: null, reservedToolName: "report_monitoring_result", toolTimeLeft: () => false });
    const reserved = await runToolBatch(late, { calls: 0 }, { round: 9, calls: [
      { arguments: { status: "update" }, id: "v1", name: "report_monitoring_result" }, { arguments: { page: 9 }, id: "c9", name: "lookup" }
    ] });
    expect(reserved.results.map((item) => [item.callId, item.outcome])).toEqual([["v1", "complete"], ["c9", "error"]]);
    expect(report).toHaveBeenCalledOnce();
    expect(lookup).toHaveBeenCalledTimes(4);
  });

  it("refuses only the call whose own bound no longer fits, while another call of the batch still starts", async () => {
    const fast = vi.fn(async ({ call }: { call: ModelToolCall }) => ok(call));
    const slow = vi.fn(async ({ call }: { call: ModelToolCall }) => ok(call));
    const { store } = fakeStore();
    // The time check sees each call's own tool: here the slow one would outlast the answer's reserve.
    const batch = deps({ fast: tool("fast", "none", fast), slow: tool("slow", "none", slow) }, store,
      { maxToolCalls: null, toolTimeLeft: (definition) => definition.name !== "slow" });
    const outcome = await runToolBatch(batch, { calls: 0 }, { round: 1, calls: [
      { arguments: {}, id: "s1", name: "slow" }, { arguments: {}, id: "f1", name: "fast" }
    ] });
    expect(outcome.results.map((item) => [item.callId, item.outcome])).toEqual([["s1", "error"], ["f1", "complete"]]);
    expect(outcome.results[0]!.output).toBe(TOOL_TIME_EXHAUSTED_OUTPUT);
    expect(outcome).toMatchObject({ budgetExhausted: true, executed: 1, timeExhausted: true });
    expect(slow).not.toHaveBeenCalled();
    expect(fast).toHaveBeenCalledOnce();
  });

  it("tells whoever reads the turn how to go on past the tool time, and keeps a research run's words", async () => {
    const lookup = vi.fn(async ({ call }: { call: ModelToolCall }) => ok(call));
    const past = async (reader?: ToolsClosedReader) => {
      const batch = deps({ lookup: tool("lookup", "none", lookup) }, fakeStore().store,
        { maxToolCalls: null, toolTimeLeft: () => false, ...(reader ? { toolsClosedReader: reader } : {}) });
      return (await runToolBatch(batch, { calls: 0 }, { calls: [{ arguments: {}, id: "c1", name: "lookup" }], round: 1 })).results[0]!.output;
    };
    expect(await past()).toBe(TOOL_TIME_EXHAUSTED_OUTPUT);
    expect(TOOL_TIME_EXHAUSTED_OUTPUT).toBe("Not run: this answer's time for tools has run out; the tools themselves still " +
      "work. Answer with what you have, say plainly what is left undone, and tell the user they can send a message such as " +
      "\"continue\" to go on: a new message starts a new answer with fresh time for tools.");
    // A sub-agent reports to its parent: no word to the user.
    expect(await past("parent")).toBe(SUBAGENT_TOOL_TIME_EXHAUSTED_OUTPUT);
    expect(SUBAGENT_TOOL_TIME_EXHAUSTED_OUTPUT).toMatch(/report/u);
    expect(SUBAGENT_TOOL_TIME_EXHAUSTED_OUTPUT).not.toMatch(/user|continue/u);
    expect(await past("research")).toBe("Not run: this answer's time for tools has run out. Answer with what you have and say " +
      "what you could not check.");
    expect(lookup).not.toHaveBeenCalled();
  });

  it("runs the reserved report's first call outside the call budget, and counts a repeated one", async () => {
    const report = vi.fn(async ({ call }: { call: ModelToolCall }) => ok(call, "recorded"));
    const lookup = vi.fn(async ({ call }: { call: ModelToolCall }) => ok(call));
    const { store } = fakeStore();
    const batch = deps({ lookup: tool("lookup", "none", lookup), report_monitoring_result: tool("report_monitoring_result", "local", report) },
      store, { maxToolCalls: 1, reservedToolName: "report_monitoring_result" });
    const state = { calls: 1 };
    // The budget is spent: only the report's first call still runs, and it costs nothing.
    const first = await runToolBatch(batch, state, { calls: [
      { arguments: { status: "update" }, id: "v1", name: "report_monitoring_result" },
      { arguments: { id: 1 }, id: "c1", name: "lookup" },
      { arguments: { status: "no_update" }, id: "v2", name: "report_monitoring_result" }
    ], round: 2 });
    expect(first.results.map((item) => [item.callId, item.outcome])).toEqual([["v1", "complete"], ["c1", "error"], ["v2", "error"]]);
    expect(first.budgetExhausted).toBe(true);
    expect(report).toHaveBeenCalledTimes(1);
    expect(lookup).not.toHaveBeenCalled();
    expect(state).toEqual({ calls: 1, reservedCalled: true });
    // A first report refused before running (malformed arguments) keeps the reservation for the corrected one.
    const spent = deps({ report_monitoring_result: tool("report_monitoring_result", "local", report) }, fakeStore().store,
      { maxToolCalls: 1, reservedToolName: "report_monitoring_result" });
    const malformed = { calls: 1 };
    const refused = await runToolBatch(spent, malformed, { calls: [
      { arguments: invalidProviderToolArguments(), id: "v4", name: "report_monitoring_result" }
    ], round: 2 });
    expect(refused.results[0]).toMatchObject({ callId: "v4", outcome: "error" });
    expect(malformed).toEqual({ calls: 1 });
    const corrected = await runToolBatch(spent, malformed, { calls: [
      { arguments: { status: "update" }, id: "v5", name: "report_monitoring_result" }
    ], round: 3 });
    expect(corrected.results[0]).toMatchObject({ callId: "v5", outcome: "complete" });
    expect(report).toHaveBeenCalledTimes(2);
    expect(malformed).toEqual({ calls: 1, reservedCalled: true });
    // Within budget, a repeated report counts like any other call.
    const later = { calls: 0, reservedCalled: true };
    await runToolBatch(deps({ report_monitoring_result: tool("report_monitoring_result", "local", report) }, fakeStore().store,
      { maxToolCalls: 5, reservedToolName: "report_monitoring_result" }), later,
      { calls: [{ arguments: { status: "update" }, id: "v3", name: "report_monitoring_result" }], round: 3 });
    expect(later.calls).toBe(1);
  });

  it("saves a long result once and hands the model its head, tail and handle", async () => {
    const long = "x".repeat(TOOL_RESULT_LIMITS.inlineChars + 10_000);
    const { rows, store } = fakeStore();
    const batch = deps({ shell: tool("shell", "external", async ({ call }) => ok(call, long)) }, store);
    const outcome = await runToolBatch(batch, { calls: 0 }, { calls: [{ arguments: {}, id: "c1", name: "shell" }], round: 1 });
    expect(batch.saveResult).toHaveBeenCalledTimes(1);
    expect(outcome.results[0]!.handle).toBe(`tor1_${"b".repeat(32)}`);
    expect(outcome.results[0]!.output.length).toBeLessThan(TOOL_RESULT_LIMITS.inlineChars);
    expect([...rows.values()][0]!.state).toBe("complete");
  });

  it("shows the model a fair share of each engine of a long merged search result, and saves and records it whole", async () => {
    const merged = threeEngineResult();
    const text = toolResultOutputText(merged);
    const { rows, store } = fakeStore();
    const batch = deps({ search_selected_engines: tool("search_selected_engines", "none", async ({ call }) => ({ ...merged, callId: call.id }),
      { observationSource: "search" }) }, store);
    const outcome = await runToolBatch(batch, { calls: 0 }, { calls: [{ arguments: { query: "q" }, id: "c1", name: "search_selected_engines" }],
      round: 1 });
    expect(batch.saveResult).toHaveBeenCalledWith(expect.objectContaining({ text }));
    const handle = `tor1_${"b".repeat(32)}`;
    expect(outcome.results[0]!.handle).toBe(handle);
    expect(outcome.results[0]!.output).toBe(toolModelOutput({ ...merged, callId: "c1" }, text, toolOutputExcerpt(text, { handle })));
    for (const name of ["OpenAI", "Perplexity", "DeepSeek"]) expect(outcome.results[0]!.output).toContain(`Search source "${name}":\n`);
    // The call's row keeps the whole result: its findings, not a view of them.
    const row = [...rows.values()][0]!;
    expect(rehydratePersistedSearchToolExecutionResult(row.result as unknown as ToolExecutionResult)?.content).toEqual(merged.content);
  });

  it("saves every result over the save bound with a handle and shows it whole; a short one and a read of a saved one stay unsaved", async () => {
    const medium = "r".repeat(TOOL_RESULT_LIMITS.saveChars + 1);
    const { store } = fakeStore();
    const binding = { fingerprint: "f".repeat(64), originalName: "lookup", revisionId: "rev-1", serverId: "jira", source: "mcp", version: 1 } as const;
    const batch = deps({
      lookup: tool("lookup", "none", async ({ call }) => ok(call, call.arguments.size === "short" ? "x".repeat(TOOL_RESULT_LIMITS.saveChars) : medium),
        { observationBinding: () => binding }),
      read_tool_result: tool("read_tool_result", "none", async ({ call }) => ok(call, medium))
    }, store);
    const outcome = await runToolBatch(batch, { calls: 0 }, { round: 1, calls: [
      { arguments: { size: "medium" }, id: "c1", name: "lookup" },
      { arguments: { size: "short" }, id: "c2", name: "lookup" },
      { arguments: { handle: `tor1_${"c".repeat(32)}` }, id: "c3", name: "read_tool_result" }
    ] });
    expect(batch.saveResult).toHaveBeenCalledTimes(1);
    expect(batch.saveResult).toHaveBeenCalledWith(expect.objectContaining({ source: "mcp", sourceBinding: binding, text: medium,
      toolCallId: "row-1-0" }));
    expect(outcome.results.map((item) => item.handle)).toEqual([`tor1_${"b".repeat(32)}`, undefined, undefined]);
    expect(outcome.results[0]!.output).toBe(medium);
  });

  it("keeps a run-scoped result whole and unsaved for its run, and only a note for later turns", async () => {
    const long = "m".repeat(TOOL_RESULT_LIMITS.inlineChars + 10_000);
    const { store } = fakeStore();
    const batch = deps({ memory_search: tool("memory_search", "none", async ({ call }) => ok(call, long), { runScopedResult: true }),
      lookup: tool("lookup", "none", async ({ call }) => ok(call, "found")) }, store);
    const outcome = await runToolBatch(batch, { calls: 0 }, { round: 1, calls: [
      { arguments: { query: "q" }, id: "c1", name: "memory_search" }, { arguments: {}, id: "c2", name: "lookup" }
    ] });
    expect(batch.saveResult).not.toHaveBeenCalled();
    expect(outcome.results[0]!.output).toBe(long);
    expect(outcome.results[0]!.handle).toBeUndefined();
    const records = outcome.results.map((item) => transcriptRecord(batch.registry, item));
    expect(records.map((item) => item.kind === "tool_result" ? item.output : null)).toEqual([RUN_SCOPED_RESULT_NOTE, "found"]);
  });

  // Production audit 2026-12-09: a model read the generic note on a past-chat result as a reason to search again on every
  // later turn of the chat. Transcripts keep the note they were written with, so later turns read the past-chat note there.
  it("reads a past-chat result stored with the generic note with the past-chat note, and every other record as stored", () => {
    const stored = (name: string, output: string) => ({ callId: "c1", id: "item-1", kind: "tool_result" as const, name,
      outcome: "complete" as const, output });
    // Past-chat search may be off in the run that reads them: the tool names decide, not this run's registry.
    const { registry } = deps({}, fakeStore().store);
    for (const name of [SEARCH_PAST_CHATS_TOOL_NAME, READ_PAST_CHAT_TOOL_NAME]) {
      expect(storedTranscriptRecord(stored(name, RUN_SCOPED_RESULT_NOTE))).toEqual(stored(name, PAST_CHATS_RUN_SCOPED_NOTE));
      expect(transcriptRecord(registry, stored(name, RUN_SCOPED_RESULT_NOTE))).toEqual(stored(name, PAST_CHATS_RUN_SCOPED_NOTE));
      const other = stored(name, "an error the call returned");
      expect(storedTranscriptRecord(other)).toBe(other);
    }
    for (const item of [stored("lookup", RUN_SCOPED_RESULT_NOTE), stored("manage_memory", "a note"),
      { arguments: "{}", callId: "c1", id: "item-0", kind: "tool_call" as const, name: SEARCH_PAST_CHATS_TOOL_NAME }]) {
      expect(storedTranscriptRecord(item)).toBe(item);
    }
  });

  it("blocks a third identical read after two identical successes", async () => {
    const { store } = fakeStore();
    const batch = deps({ lookup: tool("lookup", "none", async ({ call }) => ok(call, "same")) }, store);
    const state = { calls: 0 };
    for (const round of [1, 2]) {
      await runToolBatch(batch, state, { calls: [{ arguments: { id: 1 }, id: `c${round}`, name: "lookup" }], round });
    }
    const third = await runToolBatch(batch, state, { calls: [{ arguments: { id: 1 }, id: "c3", name: "lookup" }], round: 3 });
    expect(third.results[0]!.outcome).toBe("error");
    expect(third.results[0]!.output).toContain("already returned the same data twice");
    expect(JSON.stringify((store.refuse.mock.calls.at(-1)![0] as { result: unknown }).result)).toContain(TOOL_CALL_REPEAT_BLOCKED);
  });

  it("never blocks reading a saved result again, which a compaction may have dropped from the context", async () => {
    const read = vi.fn(async ({ call }: { call: ModelToolCall }) => ok(call, "same part"));
    const { store } = fakeStore();
    const batch = deps({ read_tool_result: tool("read_tool_result", "none", read) }, store);
    const state = { calls: 0 };
    for (const round of [1, 2, 3]) {
      const outcome = await runToolBatch(batch, state, { round,
        calls: [{ arguments: { handle: `tor1_${"c".repeat(32)}`, offset: 0 }, id: `c${round}`, name: "read_tool_result" }] });
      expect(outcome).toMatchObject({ executed: 1 });
    }
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("stops recording once the run is no longer active", async () => {
    const { store } = fakeStore({ inactive: true });
    await expect(runToolBatch(deps({ lookup: tool("lookup", "none", async ({ call }) => ok(call)) }, store), { calls: 0 },
      { calls: [{ arguments: {}, id: "c1", name: "lookup" }], round: 1 })).rejects.toBeInstanceOf(ToolBatchInactiveError);
  });

  it("logs one content-free tool_call record per settled call, whatever settled it", async () => {
    const observation = await captureRunObservation();
    const { store } = fakeStore({ gated: true });
    const registry = {
      lookup: tool("lookup", "none", async ({ call }) => ok(call, "PRIVATE_RESULT")),
      broken: tool("broken", "none", async () => { throw new Error("PRIVATE_FAILURE"); }),
      write: tool("write", "external", async () => { throw new Error("PRIVATE_FAILURE"); }),
      create: tool("create", "external", vi.fn(), { approval: () => approval })
    };
    await runToolBatch(deps(registry, store, { maxToolCalls: 4 }), { calls: 0 }, { round: 1, calls: [
      { arguments: { q: "PRIVATE_ARG" }, id: "c1", name: "lookup" },
      { arguments: {}, id: "c2", name: "PRIVATE_MADE_UP" },
      { arguments: invalidProviderToolArguments(), id: "c3", name: "lookup" },
      { arguments: {}, id: "c4", name: "broken" },
      { arguments: {}, id: "c5", name: "write" },
      { arguments: {}, id: "c6", name: "create" },
      { arguments: { q: "other" }, id: "c7", name: "lookup" }
    ] });
    const records = observation.records().filter((record) => record.event === "tool_call");
    expect(records.map((record) => [record.tool_kind, record.outcome, record.code ?? null, record.error_category ?? null].join(" ")).sort())
      .toEqual([
        "mcp awaiting_approval mcp_approval_required ",
        "mcp completed  ",
        "mcp failed tool_arguments_invalid ",
        "mcp failed tool_call_limit_reached ",
        "mcp failed tool_call_outcome_unknown unexpected",
        "mcp failed tool_execution_failed unexpected",
        "other failed tool_call_unknown "
      ]);
    expect(records.filter((record) => record.outcome === "completed")[0]).toHaveProperty("duration_ms");
    expect(JSON.stringify(observation.records())).not.toMatch(/PRIVATE_|lookup|"write"|"c[1-7]"/u);
  });

  it("settles each sent call's live step under its own identity, and none for a call that was never sent", async () => {
    // Regression (#61): a step kept spinning until the whole run ended because only `requested` was ever sent.
    const { store } = fakeStore({ gated: true });
    const registry = {
      lookup: tool("lookup", "none", async ({ call }) => ok(call, "PRIVATE_RESULT"), {
        activity: () => ({ origin: "mcp", serverName: "Repository Tools" }) }),
      failing: tool("failing", "none", async ({ call }) => ({ ...ok(call, "PRIVATE_RESULT"), status: "error" })),
      broken: tool("broken", "none", async () => { throw new Error("PRIVATE_FAILURE"); }),
      write: tool("write", "external", async () => { throw new Error("PRIVATE_FAILURE"); }),
      shell: tool("shell", "external", async () => { throw new WorkspaceRuntimeError("workspace_tool_timeout"); }),
      create: tool("create", "external", vi.fn(), { approval: () => approval }),
      unbound: tool("unbound", "none", vi.fn(), { links: () => null })
    };
    const batch = deps(registry, store);
    await runToolBatch(batch, { calls: 0 }, { firstOrdinal: 1, round: 2, calls: [
      { arguments: { q: "PRIVATE_ARG" }, id: "c1", name: "lookup" },
      { arguments: {}, id: "c2", name: "failing" },
      { arguments: {}, id: "c3", name: "broken" },
      { arguments: {}, id: "c4", name: "write" },
      { arguments: {}, id: "c5", name: "shell" },
      { arguments: {}, id: "c6", name: "create" },
      { arguments: {}, id: "c7", name: "made_up" },
      { arguments: invalidProviderToolArguments(), id: "c8", name: "lookup" },
      { arguments: {}, id: "c9", name: "unbound" },
      { arguments: { q: "other" }, id: "c10", name: "lookup" }
    ] });
    const live = vi.mocked(batch.onLiveEvent).mock.calls.map(([event]) => event)
      .flatMap((event) => event.type === "artifact" && event.data.artifactType === "tool_call"
        ? [event.data.payload as Record<string, unknown>] : []);
    const byOrdinal = new Map<unknown, Record<string, unknown>[]>();
    for (const payload of live) byOrdinal.set(payload.ordinal, [...byOrdinal.get(payload.ordinal) ?? [], payload]);
    // Ordinals follow the round's order after `firstOrdinal`; refused, gated and unbound calls are never announced.
    expect([...byOrdinal.keys()].map(Number).sort((left, right) => left - right)).toEqual([1, 2, 3, 4, 5, 10]);
    expect(Object.fromEntries([...byOrdinal].map(([ordinal, events]) => [ordinal, events.map((event) => event.status)]))).toEqual({
      1: ["requested", "complete"], 2: ["requested", "error"], 3: ["requested", "error"],
      // An unknown effect and a time limit never read as success.
      4: ["requested", "error"], 5: ["requested", "error"], 10: ["requested", "complete"]
    });
    for (const [requested, settled] of byOrdinal.values()) {
      const { durationMs, status: _settledStatus, ...settledIdentity } = settled!;
      const { status: _requestedStatus, ...requestedIdentity } = requested!;
      expect(settledIdentity).toEqual(requestedIdentity);
      expect(requested).not.toHaveProperty("durationMs");
      expect(Number.isSafeInteger(durationMs) && Number(durationMs) >= 0).toBe(true);
    }
    // Two calls of the same tool on the same server in one round differ only by their ordinal.
    expect(byOrdinal.get(1)![0]).toEqual({ name: "lookup", ordinal: 1, origin: "mcp", round: 2, serverName: "Repository Tools",
      status: "requested" });
    expect(JSON.stringify(live)).not.toMatch(/PRIVATE_|"c\d+"/u);
  });

  it("settles a page read's live step with its proxy facts and no connection details", async () => {
    const { store } = fakeStore();
    const batch = deps({ fetch_url: tool("fetch_url", "none", async ({ call }) => ({
      ...ok(call, "PRIVATE_PAGE"), status: "error", rawPreview: { fetchUrl: { version: 1, dispatched: true,
        outcome: "fetch_network_error", proxyCode: "proxy_auth_failed", url: "http://example.com/page?secret=PRIVATE_QUERY",
        proxy: { id: "PRIVATE_ID", name: "Personal route", login: "PRIVATE_LOGIN", host: "PRIVATE_HOST" } } }
    }), { activity: () => ({ origin: "web_fetch", fetchTarget: "example.com/page" }) }) }, store);
    await runToolBatch(batch, { calls: 0 }, { round: 1, calls: [{ id: "call", name: "fetch_url", arguments: { url: "http://example.com/page" } }] });
    const events = vi.mocked(batch.onLiveEvent).mock.calls.flatMap(([event]) =>
      event.type === "artifact" && event.data.artifactType === "tool_call" ? [event.data.payload] : []);
    expect(events).toMatchObject([{ status: "requested" }, { status: "error", fetchProxyName: "Personal route",
      fetchProxyCode: "proxy_auth_failed", fetchOutcome: "fetch_network_error" }]);
    expect(JSON.stringify(events)).not.toContain("PRIVATE_");
  });

  it("sends no settled step for a call its run stopped", async () => {
    const controller = new AbortController();
    const { store } = fakeStore();
    const batch = deps({ slow: tool("slow", "none", async () => {
      controller.abort();
      throw new DOMException("aborted", "AbortError");
    }) }, store, { signal: controller.signal });
    await expect(runToolBatch(batch, { calls: 0 }, { calls: [{ arguments: {}, id: "c1", name: "slow" }], round: 1 })).rejects.toBeDefined();
    const statuses = vi.mocked(batch.onLiveEvent).mock.calls.flatMap(([event]) =>
      event.type === "artifact" && event.data.artifactType === "tool_call" ? [(event.data.payload as { status: string }).status] : []);
    expect(statuses).toEqual(["requested"]);
  });

  it("tells the model a Workspace time limit, keeps its effect unknown and logs a timeout, not an unexpected failure", async () => {
    const observation = await captureRunObservation();
    const workspaceTool = (name: string, execute: EngineTool["execute"]) =>
      tool(name, "external", execute, { definition: { ...definition(name), capability: "workspace" } });
    const registry = {
      shell: workspaceTool("shell", async () => { throw new WorkspaceRuntimeError("workspace_tool_timeout"); }),
      lost: workspaceTool("lost", async () => { throw new WorkspaceRuntimeError("workspace_tool_outcome_unknown"); })
    };
    const { store } = fakeStore();
    const batch = deps(registry, store);
    const outcome = await runToolBatch(batch, { calls: 0 }, { round: 1, calls: [
      { arguments: { command: "PRIVATE_COMMAND" }, id: "c1", name: "shell" }, { arguments: {}, id: "c2", name: "lost" }
    ] });
    expect(outcome.results[0]).toMatchObject({ outcome: "unknown",
      output: expect.stringContaining(workspaceOperationFailureMessage("workspace_tool_timeout")) });
    expect(outcome.results[0]!.output).not.toContain("may have been sent");
    expect(outcome.results[1]).toMatchObject({ outcome: "unknown", output: expect.stringContaining("may have been sent") });
    // The command may have changed files: an identical one is not sent again on its own.
    expect(batch.unknownEffects.find({ arguments: { command: "PRIVATE_COMMAND" }, name: "shell" })).not.toBeNull();
    const records = observation.records().filter((record) => record.event === "tool_call");
    expect(records.map((record) => [record.level, record.outcome, record.code, record.error_category ?? null])).toEqual([
      ["warn", "timeout", "workspace_tool_timeout", null],
      ["error", "failed", "tool_call_outcome_unknown", "unexpected"]
    ]);
    expect(JSON.stringify(observation.records())).not.toContain("PRIVATE_");
  });

  describe("image calls", () => {
    const imageCall = (id: string, imageIds: string[] = []) =>
      ({ arguments: { image_ids: imageIds, prompt: "PRIVATE_PROMPT" }, id, name: IMAGE_GENERATION_TOOL_NAME });

    async function imageBatch(execute: (call: ModelToolCall) => Promise<ToolExecutionResult>) {
      const registry = await buildToolRegistry({
        chatId: "chat", mcpBindings: new Map(), onEvent: vi.fn(async () => undefined), onUsage: vi.fn(),
        onWorkspaceActivity: vi.fn(async () => undefined), runId: "run", userId: "user",
        request: { attachmentIds: [], attachments: [], chatId: "chat", content: { blocks: [] }, imagePlan: mixedToolsImagePlan,
          modelCapabilities: { nativePdfInput: false, nativeSearch: false, pdf: false, reasoning: true, toolCalling: true, vision: false },
          modelId: "model", params: {}, prompt: { developer: null, system: null }, provider: "codex",
          searchPlan: { mode: "all_selected", options: [] }, toolMode: "auto" },
        services: { images: { execute: vi.fn(execute), withConversationPixels: vi.fn() }, repository: { createSearchRun: vi.fn() } as never,
          savedResults: { read: vi.fn(async () => null) } }
      });
      const { store } = fakeStore();
      return deps({ [IMAGE_GENERATION_TOOL_NAME]: registry.resolve(IMAGE_GENERATION_TOOL_NAME)! }, store);
    }

    it("settles refusals before the dispatch claim as error results the model can act on, never unknown effects", async () => {
      const observation = await captureRunObservation();
      const failures: Record<string, unknown> = {
        reference: markImageFailureNotSent(new ImageInputError("image_reference_not_found", "PRIVATE_ID")),
        budget: markImageFailureNotSent(new ImageInputError("image_tool_budget_exhausted")),
        binding: markImageFailureNotSent(new ImageToolError("image_binding_unavailable")),
        database: markImageFailureNotSent(new Error("PRIVATE_DATABASE_FAILURE"))
      };
      const batch = await imageBatch(async (call) => { throw failures[call.id]; });
      // The model knows the limit before it reaches it.
      expect(batch.registry.resolve(IMAGE_GENERATION_TOOL_NAME)!.definition.description)
        .toContain(`At most ${IMAGE_GENERATION_CALLS_PER_ANSWER} images per answer.`);
      const outcome = await runToolBatch(batch, { calls: 0 }, { round: 1, calls: Object.keys(failures).map((id) => imageCall(id, [id])) });
      const values = outcome.results.map((item) => JSON.parse(item.output) as { error: string; message: string; outcome?: string });
      expect(outcome.results.map((item) => item.outcome)).toEqual(["error", "error", "error", "error"]);
      expect(values.map((value) => value.error)).toEqual(["image_reference_not_found", "image_tool_budget_exhausted",
        "image_binding_unavailable", "image_tool_unavailable"]);
      for (const value of values) {
        expect(value).not.toHaveProperty("outcome");
        expect(value.message).toContain("Nothing was sent to the image provider.");
        expect(value.message).not.toMatch(/may have been sent|effect is unknown/u);
      }
      expect(values[0]!.message).toContain("PRIVATE_ID");
      expect(values[1]!.message).toContain(`maximum of ${IMAGE_GENERATION_CALLS_PER_ANSWER} image generations`);
      expect(values[3]!.message).not.toContain("PRIVATE_DATABASE_FAILURE");
      for (const id of Object.keys(failures)) expect(batch.unknownEffects.find(imageCall(id, [id]))).toBeNull();
      const records = observation.records().filter((record) => record.event === "tool_call");
      expect(records.map((record) => [record.tool_kind, record.level, record.outcome, record.code, record.error_category ?? null]))
        .toEqual([
          ["image_generation", "warn", "failed", "image_reference_not_found", null],
          ["image_generation", "warn", "failed", "image_tool_budget_exhausted", null],
          ["image_generation", "warn", "failed", "image_binding_unavailable", null],
          ["image_generation", "warn", "failed", "image_tool_unavailable", null]
        ]);
      expect(JSON.stringify(observation.records())).not.toContain("PRIVATE_");
    });

    it("keeps a failure at or after the dispatch claim, and an unmarked one, unknown and never sent again", async () => {
      const claimed = new ImageToolError("image_dispatch_claimed");
      const batch = await imageBatch(async () => { throw claimed; });
      const state = { calls: 0 };
      const first = await runToolBatch(batch, state, { round: 1, calls: [imageCall("c1")] });
      expect(first.results[0]).toMatchObject({ outcome: "unknown", output: expect.stringContaining("may have been sent") });
      expect(batch.unknownEffects.find(imageCall("c1"))).not.toBeNull();
      const again = await runToolBatch(batch, state, { round: 2, calls: [imageCall("c2")] });
      expect(again.results[0]).toMatchObject({ outcome: "error", output: UNKNOWN_OUTCOME_REPEAT_OUTPUT });
      // A stop is the run's, whatever the failure: it is never turned into an ordinary result.
      const controller = new AbortController();
      const stopped = await imageBatch(async () => {
        controller.abort();
        throw markImageFailureNotSent(new DOMException("aborted", "AbortError"));
      });
      await expect(runToolBatch({ ...stopped, signal: controller.signal }, { calls: 0 }, { round: 1, calls: [imageCall("c3")] }))
        .rejects.toBeDefined();
    });

    it("settles a provider rejection that proves no image was made as a known error, so a later image call still runs", async () => {
      const observation = await captureRunObservation();
      const rejected = (status: number, error?: Record<string, unknown>) => {
        const body = JSON.stringify({ error: { message: "PRIVATE_PROVIDER_TEXT", ...error } });
        return new ImageGenerationError("image_provider_http_error", status, imageFailureDiagnostic(body, status));
      };
      const failures: Record<string, unknown> = {
        safety: rejected(400, { code: "content_policy_violation" }),
        unclassified: rejected(400),
        refused: new ImageGenerationError("image_generation_refused", null, undefined, "other")
      };
      const execute = vi.fn(async (call: ModelToolCall): Promise<ToolExecutionResult> => {
        if (call.id in failures) throw failures[call.id];
        return { callId: call.id, content: [{ type: "json", value: { image_id: "image-1" } }], name: call.name, status: "complete" };
      });
      const batch = await imageBatch(execute);
      const state = { calls: 0 };
      const first = await runToolBatch(batch, state, { round: 1, calls: Object.keys(failures).map((id) => imageCall(id)) });
      const values = first.results.map((item) => JSON.parse(item.output) as { error: string; message: string });
      expect(first.results.map((item) => item.outcome)).toEqual(["error", "error", "error"]);
      expect(values.map((value) => value.error)).toEqual(["image_provider_http_error", "image_provider_http_error",
        "image_generation_refused"]);
      expect(values[0]!.message).toContain("declined the request under its content policy");
      expect(values[1]!.message).toContain("rejected the request with HTTP 400");
      expect(values[2]!.message).toContain("without a completed image");
      for (const value of values) {
        expect(value).not.toHaveProperty("outcome");
        expect(value.message).not.toMatch(/may have been sent|effect is unknown|outcome is unknown/u);
      }
      expect(batch.unknownEffects.find(imageCall("later"))).toBeNull();
      // The same request again, in the same turn, reaches the provider: nothing holds it back as a repeat.
      const again = await runToolBatch(batch, state, { round: 2, calls: [imageCall("later")] });
      expect(again.results[0]).toMatchObject({ outcome: "complete" });
      expect(execute).toHaveBeenCalledTimes(4);
      const records = observation.records().filter((record) => record.event === "tool_call");
      expect(records.map((record) => [record.outcome, record.code, record.error_category ?? null])).toEqual([
        ["failed", "image_provider_http_error", null], ["failed", "image_provider_http_error", null],
        ["failed", "image_generation_refused", null], ["completed", undefined, null]
      ]);
      expect(JSON.stringify(observation.records())).not.toContain("PRIVATE_");
    });

    it.each([
      ["a timeout", new ImageGenerationError("image_request_timed_out")],
      ["a transport loss after dispatch", new ImageGenerationError("image_provider_request_failed")],
      ["a 5xx without a result", new ImageGenerationError("image_provider_http_error", 502, { category: "upstream_unavailable" })]
    ] as const)("keeps %s an unknown effect that is never sent again", async (_name, error) => {
      const execute = vi.fn(async (): Promise<ToolExecutionResult> => { throw error; });
      const batch = await imageBatch(execute);
      const state = { calls: 0 };
      const first = await runToolBatch(batch, state, { round: 1, calls: [imageCall("c1")] });
      expect(first.results[0]).toMatchObject({ outcome: "unknown" });
      expect(JSON.parse(first.results[0]!.output)).toMatchObject({ error: error.code, outcome: "unknown" });
      expect(batch.unknownEffects.find(imageCall("c1"))).not.toBeNull();
      const again = await runToolBatch(batch, state, { round: 2, calls: [imageCall("c2")] });
      expect(again.results[0]).toMatchObject({ outcome: "error", output: UNKNOWN_OUTCOME_REPEAT_OUTPUT });
      expect(execute).toHaveBeenCalledTimes(1);
    });
  });

  it("logs a call its run stopped as cancelled, once, and none for a call never recorded", async () => {
    const observation = await captureRunObservation();
    const controller = new AbortController();
    const { store } = fakeStore();
    await expect(runToolBatch(deps({ slow: tool("slow", "none", async () => {
      controller.abort();
      throw new DOMException("aborted", "AbortError");
    }) }, store, { signal: controller.signal }), { calls: 0 }, { calls: [{ arguments: {}, id: "c1", name: "slow" }], round: 1 }))
      .rejects.toBeDefined();
    const inactive = fakeStore({ inactive: true });
    await expect(runToolBatch(deps({ lookup: tool("lookup", "none", async ({ call }) => ok(call)) }, inactive.store), { calls: 0 },
      { calls: [{ arguments: {}, id: "c1", name: "lookup" }], round: 1 })).rejects.toBeInstanceOf(ToolBatchInactiveError);
    expect(observation.records().filter((record) => record.event === "tool_call").map((record) => [record.outcome, record.code]))
      .toEqual([["cancelled", "tool_call_cancelled"]]);
  });

  it("settles a stopped Search's carried result (engine usage, sources) once, then stops without running more", async () => {
    const controller = new AbortController();
    const { store } = fakeStore();
    const carried: ToolExecutionResult = { callId: "c1", content: [{ text: "Search failed: search_cancelled", type: "text" }],
      name: "search", status: "complete", usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 } };
    const settled = vi.fn<NonNullable<EngineTool["settled"]>>(async () => undefined);
    const later = vi.fn(async ({ call }: { call: ModelToolCall }) => ok(call));
    const search = tool("search", "none", async () => {
      controller.abort();
      throw new SearchToolCancelledError(carried, new Error("stopped"));
    }, { observationSource: "search", settled });
    const batch = deps({ later: tool("later", "none", later), search }, store, { signal: controller.signal });
    await expect(runToolBatch({ ...batch, sleep: vi.fn(async () => undefined) }, { calls: 0 }, { calls: [
      { arguments: { query: "q" }, id: "c1", name: "search" }
    ], round: 1 })).rejects.toBeInstanceOf(SearchToolCancelledError);
    expect(settled).toHaveBeenCalledOnce();
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ call: expect.objectContaining({ id: "c1" }) }), carried);
    expect(later).not.toHaveBeenCalled();
    // The run's ending closes the record; the batch never settles a stopped call itself.
    expect(store.settle).not.toHaveBeenCalled();
  });

  it("keeps the stop when a stopped Search's records cannot be written", async () => {
    const controller = new AbortController();
    const { store } = fakeStore();
    const carried: ToolExecutionResult = { callId: "c1", content: [], name: "search", status: "error" };
    const search = tool("search", "none", async () => {
      controller.abort();
      throw new SearchToolCancelledError(carried, new Error("stopped"));
    }, { settled: vi.fn(async () => { throw new Error("database_unavailable"); }) });
    await expect(runToolBatch(deps({ search }, store, { signal: controller.signal }), { calls: 0 },
      { calls: [{ arguments: {}, id: "c1", name: "search" }], round: 1 })).rejects.toBeInstanceOf(SearchToolCancelledError);
  });
});

it("never lets an automatic allow authorize a repeat whose earlier effect is unknown", async () => {
  const execute = vi.fn(async ({ call }: { call: ModelToolCall }) => ok(call));
  const guardedApproval = vi.fn(async () => ({ ...approval, guard: { decision: "allow" as const, reason: "Requested." } }));
  const { store } = fakeStore({ gated: true });
  const batch = deps({ create: tool("create", "external", execute, { approvedBy: "earlier-human-decision", guardedApproval, retryApproval: () => approval }) }, store);
  batch.unknownEffects.record({ arguments: { title: "x" }, name: "create" }, "unknown");
  const result = await runToolBatch(batch, { calls: 0 }, { calls: [{ arguments: { title: "x" }, id: "c1", name: "create" }], round: 1 });
  expect(guardedApproval).not.toHaveBeenCalled();
  // The named decision goes with the uncertain attempt's fence, so the store accepts it only if it was made after that attempt.
  expect(store.begin.mock.calls[0]?.[0]).toMatchObject({ approvalAfter: expect.any(Date), approvedBy: "earlier-human-decision" });
  expect(execute).not.toHaveBeenCalled();
  expect(result.approvals).toEqual(["approval-1"]);
});

it.each([undefined, "named-card"])("skips the paid guard when exact human approval is available (%s)", async approvedBy => {
  const execute = vi.fn(async ({ call }: { call: ModelToolCall }) => ok(call));
  const guardedApproval = vi.fn(async () => ({ ...approval, guard: { decision: "ask" as const, reason: "Review." } }));
  const { store } = fakeStore();
  const hasApproval = vi.fn(async () => true);
  const batch = deps({ create: tool("create", "external", execute, { approvedBy, approval: () => approval, guardedApproval }) }, { ...store, hasApproval });
  await runToolBatch(batch, { calls: 0 }, { calls: [{ arguments: {}, id: "c1", name: "create" }], round: 1 });
  expect(hasApproval).toHaveBeenCalledWith(expect.objectContaining({ approval, approvedBy }));
  expect(guardedApproval).not.toHaveBeenCalled();
  expect(store.begin).toHaveBeenCalledWith(expect.objectContaining({ approval }));
  expect(execute).toHaveBeenCalledTimes(1);
});

it("asks if another claim consumed the human approval after the read-only preview", async () => {
  const execute = vi.fn(async ({ call }: { call: ModelToolCall }) => ok(call));
  const guardedApproval = vi.fn();
  const { store } = fakeStore({ gated: true });
  const batch = deps({ create: tool("create", "external", execute, { approval: () => approval, guardedApproval }) },
    { ...store, hasApproval: async () => true });
  const result = await runToolBatch(batch, { calls: 0 }, { calls: [{ arguments: {}, id: "c1", name: "create" }], round: 1 });
  expect(result.approvals).toEqual(["approval-1"]);
  expect(guardedApproval).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});

describe("native unknown-outcome approval freshness", () => {
  it("fences a write a stopped sub-agent may have sent, so its parent does not send it again (review 2026-11-22)", async () => {
    const fences = createAgentUnknownEffects();
    const stop = new AbortController();
    let sends = 0;
    const registry = { write: tool("write", "external", async ({ call }) => {
      sends += 1;
      if (sends === 1) {
        stop.abort();
        throw stop.signal.reason;
      }
      return ok(call);
    }, { retryApproval: () => approval }) };
    const { store } = fakeStore({ gated: true });
    const run = (agent: string, signal: AbortSignal) => runToolBatch(
      deps(registry, store, { signal, unknownEffects: fences.agent(agent) }),
      { calls: 0 }, { calls: [{ arguments: {}, id: agent, name: "write" }], round: 1 });
    await expect(run("child", stop.signal)).rejects.toBeDefined();
    await run("main", new AbortController().signal);
    expect(sends).toBe(1);
  });

  it.each([
    { continuation: false, decision: "allow_once", offset: -1_000 },
    { continuation: false, decision: "allow_once", offset: 0 },
    { continuation: false, decision: "allow_once", offset: 1_000 },
    { continuation: true, decision: "allow_once", offset: -1_000 },
    { continuation: true, decision: "allow_once", offset: 1_000 },
    { continuation: true, decision: "allow_server", offset: -1_000 },
    { continuation: true, decision: "allow_server", offset: 1_000 },
    // No result was saved: the fence is the durable attempt, which followed the round's call record (codex review).
    { continuation: false, decision: "allow_once", offset: -250, resultless: true },
    { continuation: false, decision: "allow_once", offset: 1_000, resultless: true },
    // A fresh Always allow on the retry card, named by admission for a continuation after the user wrote again (codex review).
    { continuation: false, decision: "allow_server", named: true, offset: 1_000 },
    { continuation: false, decision: "allow_server", named: true, offset: -1_000 }
  ] as const)("requires a newer exact decision: $decision, continuation=$continuation, offset=$offset", async (scenario: Readonly<{
    continuation: boolean; decision: "allow_once" | "allow_server"; named?: true; offset: number; resultless?: true }>) => {
    const after = new Date(Date.now() - 5_000);
    const decidedAt = new Date(after.getTime() + scenario.offset);
    let consumed = false;
    // One exact, unexpired, unconsumed decision from an earlier run. Only its freshness varies.
    const matches = (where: Prisma.McpToolApprovalWhereInput) => {
      if (consumed || where.decision === null) return false;
      if (where.id && where.id !== "human-card") return false;
      if (typeof where.decision === "string" && where.decision !== scenario.decision) return false;
      const cutoff = typeof where.decidedAt === "object" && where.decidedAt !== null && "gt" in where.decidedAt
        ? where.decidedAt.gt : undefined;
      return !(cutoff instanceof Date) || decidedAt > cutoff;
    };
    const approvals = {
      count: vi.fn(async ({ where }: { where: Prisma.McpToolApprovalWhereInput }) => matches(where) ? 1 : 0),
      create: vi.fn(async () => ({ id: "pending-card" })),
      findFirst: vi.fn(async ({ where }: { where: Prisma.McpToolApprovalWhereInput }) =>
        matches(where) ? { decision: scenario.decision, id: "human-card" } : null),
      updateMany: vi.fn(async () => { consumed = true; return { count: 1 }; })
    };
    const calls = { create: vi.fn(async ({ data }: { data: Prisma.ModelRunToolCallUncheckedCreateInput }) =>
      ({ startedAt: null, result: null, ...data, id: "retry-row" })), updateMany: vi.fn(async () => ({ count: 0 })),
      // The uncertain attempt's own row: it was sent at the fence, after the round's call items were recorded.
      findMany: vi.fn(async () => scenario.resultless
        ? [{ completedAt: null, modelRunId: "prior-run", providerCallId: "uncertain", startedAt: after }] : []) };
    const tx = { $queryRaw: vi.fn(async () => [{ status: "streaming" }]), mcpToolApproval: approvals, modelRunToolCall: calls };
    const client = { ...tx, $transaction: async (fn: (value: typeof tx) => unknown) => fn(tx), runTranscriptItem: {
      findMany: vi.fn(async () => [
        { body: { arguments: '{"title":"x"}', name: "create" }, callId: "uncertain", createdAt: new Date(after.getTime() - 500),
          id: "prior-call", kind: "tool_call", modelRunId: "prior-run" },
        { body: { name: "create", outcome: "unknown", output: "Response lost.", recordedAt: "2020-01-01T00:00:00Z" },
          callId: "uncertain", createdAt: after,
          id: "prior-result", kind: "tool_result", modelRunId: "prior-run" }
      ].filter((row) => !scenario.resultless || row.kind === "tool_call"))
    } } as unknown as PrismaClient;
    // Exercise hydration and unknown detection as a later run does, including the user's next message.
    const history = await createTranscriptRepository(client).loadRuns({ chatId: "chat", runIds: ["prior-run"], userId: "user" });
    expect(client.runTranscriptItem.findMany).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({ createdAt: true }),
      // The main agent's own items only: a sub-agent thread's never enter its context.
      where: { chatId: "chat", modelRunId: { in: ["prior-run"] }, subagentThreadId: null, userId: "user" }
    }));
    const unknownEffects = unknownEffectsOf([...history.get("prior-run")!, { id: "new-message", kind: "user", text: "Continue" }], () => true);
    const store = createToolCallStore(client);
    const hasApproval = vi.spyOn(store, "hasApproval");
    const execute = vi.fn(async ({ call }: { call: ModelToolCall }) => ok(call));
    const guardedApproval = vi.fn(async () => ({ ...approval, guard: { decision: "allow" as const, reason: "Requested." } }));
    const batch = deps({ create: tool("create", "external", execute, { guardedApproval, retryApproval: () => approval,
      ...(scenario.named ? { approvedBy: "human-card" } : {}) }) }, store,
      { unknownEffects });
    const outcome = await runToolBatch(batch, { calls: 0 }, { round: 1,
      ...(scenario.continuation ? { approved: { approvalId: "human-card", callId: "retry" } } : {}),
      calls: [{ arguments: { title: "x" }, id: "retry", name: "create" }] });
    const fresh = scenario.offset > 0;
    expect(hasApproval).toHaveBeenCalledWith(expect.objectContaining({ approvalAfter: after }));
    expect(await hasApproval.mock.results[0]!.value).toBe(fresh);
    expect(guardedApproval).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledTimes(fresh ? 1 : 0);
    expect(outcome.executed).toBe(fresh ? 1 : 0);
    expect(outcome.approvals).toEqual(fresh ? [] : ["pending-card"]);
    expect(consumed).toBe(fresh && scenario.decision === "allow_once");
    if (!fresh) {
      expect(calls.create).toHaveBeenCalledWith({ data: expect.objectContaining({ state: "error" }) });
      expect(approvals.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
        argumentsDigest: approval.argumentsDigest, definitionHash: approval.definitionHash, toolCallId: "retry-row"
      }) }));
      expect(outcome.results[0]?.output).toBe(UNKNOWN_OUTCOME_APPROVAL_OUTPUT);
    }
  });
});

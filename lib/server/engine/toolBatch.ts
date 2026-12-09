import { randomUUID } from "node:crypto";
import { MCP_APPROVAL_BUTTON_LABELS } from "../../contracts/mcpApprovals";
import { READ_PAST_CHAT_TOOL_NAME, SEARCH_PAST_CHATS_TOOL_NAME } from "../../contracts/pastChats";
import { workspaceOperationFailureMessage } from "../../contracts/workspaceFailure";
import type { ModelRunSseEvent } from "../../domain/modelRunEvents";
import { logEvent, runWithToolCallObservation } from "../observability";
import { isRetryableProviderHttpStatus, isRetryableProviderNetworkError, sleepWithSignal } from "../providers/providerRetry";
import { observedFailure } from "../providers/providerObservability";
import { liveRunPhaseStatus, liveToolCallStatus } from "../runs/liveToolStatus";
import {
  repeatBlockedNote,
  repeatBlockedToolCallResult,
  repeatIdenticalNote,
  type ToolCallRepeatHistory
} from "../runs/toolCallRepeatGuard";
import { snapshotToolExecutionResult } from "../runs/toolExecutionPersistence";
import { toolLoopPersistenceLimits, type ToolLoopJsonValue } from "../runs/toolLoopPersistence";
import {
  requestedToolNameExcerpt,
  UNKNOWN_TOOL_CALL_MESSAGE,
  unknownToolCallName,
  unknownToolCallResult
} from "../runs/unknownToolCall";
import type { McpApprovalRequest } from "../mcp/writeApproval";
import { SearchToolCancelledError } from "../search/toolExecutor";
import type { ToolObservationSource, ToolObservationSourceBinding } from "../toolObservations/contract";
import type { ToolObservationAgentKind } from "../toolObservations/storeFailure";
import { ComputerOpError, computerActivityFacts, computerUnknownOutcomeText } from "../tools/computerTools";
import { fetchUrlActivityFacts } from "../tools/fetchUrlPlan";
import { hasInvalidProviderToolArguments, type ModelToolCall, type RunTool, type ToolExecutionResult } from "../tools/types";
import { WorkspaceRuntimeError } from "../workspace/runtime";
import { engineToolCallKind } from "./toolCallKind";
import type { ToolCallRow, ToolCallStore } from "./toolCallStore";
import { recordToolCall, type SettledToolCall } from "./toolCallTelemetry";
import { PAST_CHATS_RUN_SCOPED_NOTE, type EngineTool, type EngineToolExecution, type ToolRegistry, type ToolResource } from "./toolRegistry";
import { READ_TOOL_RESULT_NAME, TOOL_RESULT_LIMITS, toolModelOutput, toolOutputExcerpt, toolResultImage, toolResultOutputText } from "./toolResults";
import type { TranscriptItem, TranscriptToolResultItem } from "./transcript";
import type { UnknownEffects } from "./unknownEffects";

/**
 * One tool batch of a native run: every call of a model response goes
 * through `beforeToolCall` as it starts (unknown tool, arguments, tool time,
 * call budget, repeat guard, links, the initiator's approval), is recorded,
 * runs, and goes through `afterToolCall` (size bound with a saved whole
 * result, settled record, output events), in the response's order. Calls run side by side, but those on one shared
 * resource (the Workspace, the computer, an MCP server) keep the response's order (`scheduleCalls`). A batch never re-sends a
 * call: only a call of a read-only tool that failed in transport is tried
 * again, and a call whose run stopped meanwhile keeps an unknown outcome.
 * Neither does the model: a call equivalent to an earlier one whose effect
 * is unknown (`unknownEffects.ts`) is sent only when the user decides, in the
 * approval card for an MCP tool, otherwise by writing to the chat after the
 * model checked and asked.
 */
export const TOOL_BATCH_LIMITS = Object.freeze({
  /** Calls of one batch that run at once. */
  concurrency: 4,
  /**
   * Calls of a delegated tool (`EngineTool.delegated`) of one batch that run at once, beside the others. Each holds a sub-agent's
   * turn, which `SUBAGENT_LIMITS.runningPerChat` bounds per chat; eight is a research round of one task per row, which the method
   * groups past eight rows (`lib/server/research/method.ts`).
   */
  delegatedConcurrency: 8,
  /** Retries of a read-only call that failed in transport. */
  readOnlyRetries: 2,
  /** Attempts to settle a call's record after it ran; a record that stays unsettled only logs. */
  recordAttempts: 3,
  recordRetryDelayMs: 250,
  retryBaseDelayMs: 1_000
});

/** The card's buttons as the model quotes them: the user's exact English labels on the web and in Telegram. */
const APPROVAL_BUTTONS = `"${MCP_APPROVAL_BUTTON_LABELS.allow_once}", "${MCP_APPROVAL_BUTTON_LABELS.allow_server}" and ` +
  `"${MCP_APPROVAL_BUTTON_LABELS.deny}"`;

/**
 * The placeholder result of a call waiting for the user's approval. The turn ends at the call, so the model reads it in a
 * later turn (a user asking where to click); the native prompt's approval line says the same before the call. A user
 * approved one server's writes 22 times with Allow once after the model named a button that does not exist (production
 * audit 2026-11-20). A transcript keeps the text it was written with: `compaction/items.ts` knows the earlier one.
 */
export const APPROVAL_PENDING_OUTPUT =
  "Not sent: this call can change data, so it waits for the user's decision on an approval card in the chat, whose buttons " +
  `read ${APPROVAL_BUTTONS}. If the user allows it, it runs and you continue from its result; do not call it again ` +
  "meanwhile. When you mention the card, say in one short sentence what the call will do and quote those labels exactly " +
  "as written, in English: never translate them or name a button that is not there. If the user has already allowed calls " +
  "of this server in this chat, or several cards wait at once, add that " +
  `"${MCP_APPROVAL_BUTTON_LABELS.allow_server}" stops further cards for this server.`;

/** What the transcript keeps of a run-scoped result (`EngineTool.runScopedResult`) for later turns. */
export const RUN_SCOPED_RESULT_NOTE =
  "This result was used only in the answer that produced it and is not kept. Call the tool again if it is still needed.";

const PAST_CHAT_TOOL_NAMES: ReadonlySet<string> = new Set([READ_PAST_CHAT_TOOL_NAME, SEARCH_PAST_CHATS_TOOL_NAME]);

/**
 * A stored item as later turns read it. Transcripts keep the note they were written with, and past-chat results written
 * before 2026-12-09 hold the generic one, which made a model search again on every later turn of their chat (production
 * audit 2026-12-09): they read the past-chat note instead, keyed by the tool's name, since the reading run may not offer
 * past-chat search, and with no data migrated.
 */
export function storedTranscriptRecord(item: TranscriptItem): TranscriptItem {
  return item.kind === "tool_result" && item.output === RUN_SCOPED_RESULT_NOTE && PAST_CHAT_TOOL_NAMES.has(item.name)
    ? { ...item, output: PAST_CHATS_RUN_SCOPED_NOTE } : item;
}

/** The transcript record of an item: later turns read a note in place of a run-scoped result. */
export function transcriptRecord(registry: ToolRegistry, item: TranscriptItem): TranscriptItem {
  if (item.kind !== "tool_result") return item;
  const tool = registry.resolve(item.name);
  return tool?.runScopedResult ? { ...item, output: tool.runScopedNote ?? RUN_SCOPED_RESULT_NOTE } : storedTranscriptRecord(item);
}

/** A call refused because an equivalent earlier call's effect is unknown and the user has not spoken since. */
export const UNKNOWN_OUTCOME_REPEAT_OUTPUT =
  "Not sent: an identical earlier call failed after it may have been sent, so its effect is unknown, and it is never sent " +
  "again automatically. Check the current state first (a read-only step), tell the user what you found, and send it again " +
  "only if the user asks you to.";

/** The same refusal where the user decides in the approval card. */
export const UNKNOWN_OUTCOME_APPROVAL_OUTPUT =
  "Not sent: an identical earlier call failed after it may have been sent, so its effect is unknown. Check the current state " +
  "if you can and tell the user what you found; the user decides on the approval card in the chat whether to send it again, " +
  `with the buttons ${APPROVAL_BUTTONS} (quote these labels exactly as written, in English). Do not call it again meanwhile.`;

/**
 * What an approved call's record says while it may be on its way: its earlier result said it was not sent, so until its
 * own result is recorded its effect is unknown, and an interruption leaves it so (`unknownEffects.ts`).
 */
export const APPROVED_CALL_IN_FLIGHT_OUTPUT =
  "Sent after the user's approval, but its result was never recorded, so its effect is unknown and it is not sent again " +
  "on its own. Check the current state first, tell the user what you found, and send it again only if the user approves.";

/** The stable reason of an approved call the continuing run could not load (`ApprovedToolCall.unavailable`). */
export const APPROVED_TOOL_UNAVAILABLE = "mcp_approved_tool_unavailable";

export const APPROVED_TOOL_UNAVAILABLE_OUTPUT =
  "Not sent: the user approved this call, but its tool is no longer available in this chat (its server was removed, turned " +
  "off or could not start). Tell the user that it did not run.";

/** A call of an MCP tool that is in the chat's Auto index but not loaded in this turn (an earlier turn loaded it). */
export const AUTO_TOOL_NOT_LOADED_OUTPUT = (name: string, query: string) =>
  `Not run: ${name} is in this chat's tool index but is not loaded in this answer. Call find_tools with query "${query}", ` +
  "then call the tool again.";

/**
 * A call of a tool that became available only while the response that called it ran (`find_tools` loaded it, or research's
 * start passed), so it had no place in that response's order (`scheduleCalls`): refused like an unknown tool, as
 * `find_tools` makes the tools it loads available on the next step.
 */
export const TOOL_ADDED_DURING_RESPONSE_OUTPUT = (name: string) =>
  `Not run: ${name} became available only while this response's calls ran, after this call was made, so nothing was sent. ` +
  "Call the tool again now.";

/**
 * A call of a tool whose connection this answer lost (`EngineTool.links`): the same call fails the same way, so the model
 * reads its one next step instead of sending it again, as background sub-agents kept doing (production audit 2026-11-20).
 * Under Auto, `query` loads the tool from the chat's index once more.
 */
export const TOOL_BINDING_UNAVAILABLE_OUTPUT = (query?: unknown) =>
  "Not sent: this tool's connection is no longer available to this answer, and calling it again fails the same way. " +
  (typeof query === "string" ? `Call find_tools with query "${query}" once; if the tool still fails after that, go on without it ` +
    "and tell the user it could not be reached." : "Go on without it and tell the user it could not be reached.");

export const TOOL_CALL_LIMIT_OUTPUT = (limit: number) =>
  `Not run: this answer's tool call limit (${limit}) is reached. Answer with what you have and say what you could not check.`;

/**
 * A call past its turn's own budget (`ToolBatchDeps.turnBudget`). It is no budget refusal of the loop's kind, which closes every tool: the exempt
 * tools stay open, so what the batch's last calls returned can still be recorded, and a response of only refused calls closes tools as any batch
 * of which nothing ran does, so the turn's next round is its report (review finding 2026-11-03).
 */
export const TURN_TOOL_CALL_LIMIT_OUTPUT = (limit: number) =>
  `Not run: this task's ${limit} tool calls are spent. Record what your results show, then write your report with what you found and what is left to check.`;

/** The line that ends the result of each call a turn's own budget counted. */
export const turnCallsLeftLine = (left: number) => `Calls left in this task: ${left}.`;

/**
 * Who reads what a turn writes once its tools close: the user, from the main agent, who may send another message for a new
 * answer with fresh time for tools; a parent agent, from a sub-agent's report; or a research run's method, whose phases close
 * tools on purpose and keep their own texts. Once tools closed by time the model told users that work with files was
 * unavailable (production audit 2026-11-20), so the main agent's and sub-agents' texts say the tools still work.
 */
export type ToolsClosedReader = "parent" | "research" | "user";

/** A call that would have started after the turn's time for tools ran out, by who reads the turn (`ToolsClosedReader`). */
export const TOOL_TIME_EXHAUSTED_OUTPUT =
  "Not run: this answer's time for tools has run out; the tools themselves still work. Answer with what you have, say " +
  "plainly what is left undone, and tell the user they can send a message such as \"continue\" to go on: a new message " +
  "starts a new answer with fresh time for tools.";
export const SUBAGENT_TOOL_TIME_EXHAUSTED_OUTPUT =
  "Not run: this turn's time for tools has run out; the tools themselves still work. Write your report with what you " +
  "have: what is done, and what is left undone.";
export const RESEARCH_TOOL_TIME_EXHAUSTED_OUTPUT =
  "Not run: this answer's time for tools has run out. Answer with what you have and say what you could not check.";

export function toolTimeExhaustedOutput(reader: ToolsClosedReader = "user"): string {
  return reader === "parent" ? SUBAGENT_TOOL_TIME_EXHAUSTED_OUTPUT
    : reader === "research" ? RESEARCH_TOOL_TIME_EXHAUSTED_OUTPUT : TOOL_TIME_EXHAUSTED_OUTPUT;
}

/** What a sub-agent's call that needs the user's approval returns: it is not sent, and goes back to the main agent. */
export const SUBAGENT_APPROVAL_HANDED_BACK_OUTPUT =
  "Not sent: this call can change data and needs the user's approval, which only the main agent can ask for. It goes " +
  "back to the main agent with your report, exactly as you made it. Do not call it again; finish what you can without " +
  "it and say in your report what it was for.";

export type ToolBatchDeps = Readonly<{
  /**
   * A sub-agent's batch: a call that would wait for the user's approval
   * (an MCP write the guard did not allow, or a repeat of an unknown effect)
   * is not sent and gets no card of its own; it is handed back here, and the
   * main agent makes it so the user sees the ordinary card. Absent for the
   * main agent, whose calls are gated with their card.
   */
  approvalHandBack?(call: ModelToolCall, approval: McpApprovalRequest): void;
  chatId: string;
  history: ToolCallRepeatHistory;
  /** The run's call budget; null: no call count refuses a call (the repeat guard still does). */
  maxToolCalls: number | null;
  /** Persisted output events (artifacts, cards); also sent live. */
  onEvent(event: ModelRunSseEvent): Promise<void>;
  /** Live-only events (a running step). */
  onLiveEvent(event: ModelRunSseEvent): void;
  registry: ToolRegistry;
  /**
   * The tool of the run's one report reserved outside the budgets
   * (`reservedToolCallForRequest`): its first call never counts against the
   * call budget; a later one counts like any other.
   */
  reservedToolName?: string;
  runId: string;
  /** `agentKind` names a sub-agent's host for the store's failure record (`execution.ts`, `subagents/runSubagents.ts`). */
  saveResult(input: Readonly<{ agentKind?: ToolObservationAgentKind; outcome: "complete" | "error"; signal: AbortSignal;
    source: ToolObservationSource; sourceBinding?: ToolObservationSourceBinding; text: string; toolCallId: string }>): Promise<Readonly<{ handle: string } | { unsavedReason: string }>>;
  signal: AbortSignal;
  sleep?(delayMs: number, signal: AbortSignal): Promise<void>;
  store: ToolCallStore;
  /** A sub-agent's batch: every record carries its thread and turn (`ToolCallBegin.thread`). */
  thread?: Readonly<{ threadId: string; turnId: string }>;
  /**
   * Whether the turn may still start this tool's call: the loop's tool time, and whether the call's own longest
   * duration still fits before the deadline (`toolCallBounds`). Asked as each call is about to start and before a
   * read-only call is tried again. A call that waited behind slower ones past it, or would outlast the answer's
   * reserve, is refused like one past the call budget; calls already running settle. Absent: no time check here.
   */
  toolTimeLeft?(tool: RunTool): boolean;
  /** Who reads the turn once its tools close, which words a call past the tool time gets; absent, the user. */
  toolsClosedReader?: ToolsClosedReader;
  /**
   * A turn's own call budget beside the run's (`SubagentHost.turnToolCalls`): absent, no turn counts its own calls. It counts what
   * the run's budget counts, but its `exempt` tools, as each call starts, so the order calls start in decides (the response's, but
   * for a call that waits for a serial call or its resource, `scheduleCalls`); past `limit` a call is
   * refused as a budget refusal, and the result of each counted call that ran ends with what is left (`turnCallsLeftLine`).
   */
  turnBudget?: ToolTurnBudget;
  /** Effects of the chat's earlier calls that are still unknown; the batch adds its own. */
  unknownEffects: UnknownEffects;
  userId: string;
}>;

/**
 * The call an approval continuation sends, with the user's Allow that names it. `unavailable`: the continuing run
 * could not load its tool, so it is refused with `APPROVED_TOOL_UNAVAILABLE` and never sent.
 */
export type ApprovedToolCall = Readonly<{ approvalId: string; callId: string; unavailable?: true }>;

/** What the run has spent on tools so far; `reservedCalled`: the reserved report's first call ran. */
export type ToolBatchState = { calls: number; reservedCalled?: boolean };

/** One turn's call budget: `spent` belongs to the turn, so each turn counts afresh. */
export type ToolTurnBudget = Readonly<{ exempt: ReadonlySet<string>; limit: number; spent: { calls: number } }>;

export type ToolBatchOutcome = Readonly<{
  /** Approval card ids of calls that wait for the initiator. */
  approvals: readonly string[];
  /** A call was refused for the call budget or the tool time: the next round may use no tools. */
  budgetExhausted: boolean;
  /** Calls that were sent; a batch that sent none made no progress. */
  executed: number;
  /**
   * Calls refused before sending for a mistake the model can correct with its next call: a tool not declared
   * in this round (an older name, a tool `find_tools` has not loaded yet) or arguments that were not one object.
   */
  correctable: number;
  results: readonly TranscriptToolResultItem[];
  /** A call was refused for the tool time (a part of `budgetExhausted`): the turn's tools closed by time, not by a limit. */
  timeExhausted?: true;
}>;

/** The run stopped (Stop or its deadline) while the batch was being recorded. */
export class ToolBatchInactiveError extends Error {
  constructor() {
    super("tool_batch_inactive");
    this.name = "ToolBatchInactiveError";
  }
}

type BeforeToolCall =
  | Readonly<{ budget?: "calls" | "time"; correctable?: true; kind: "refuse"; output: string; result: ToolLoopJsonValue; toolName: string }>
  | Readonly<{
    /** The run's reserved report, asked for the first time: it does not count against the call budget. */
    exempt?: true;
    /** An equivalent earlier call's effect is unknown: this call needs the user's approval of exactly it (`resolveApproval`). */
    retry?: RetryApproval;
    kind: "run";
    tool: EngineTool;
  }>;

/** The exact-call approval an unknown-outcome retry needs, valid only if given after the earlier call's attempt (`approvalAfter`). */
type RetryApproval = Readonly<{ approval: McpApprovalRequest; approvalAfter: Date }>;

function jsonError(call: Pick<ModelToolCall, "id" | "name">, value: Record<string, unknown>): ToolLoopJsonValue {
  return { callId: call.id, content: [{ type: "json", value: value as { [key: string]: ToolLoopJsonValue } }], name: call.name,
    status: "error" };
}

function transientToolFailure(error: unknown): boolean {
  // A computer operation says itself whether it never ended on its own terms (`computerTools.ts`).
  if (error instanceof ComputerOpError) return error.transient;
  const failure = observedFailure(error);
  return isRetryableProviderNetworkError(error) || failure.reason === "network" || failure.stream_drop !== undefined ||
    failure.httpStatus !== undefined && isRetryableProviderHttpStatus(failure.httpStatus);
}

function safeCode(error: unknown): string {
  const code = observedFailure(error).code;
  return code !== "unknown" ? code : "tool_execution_failed";
}

export function createToolHooks(deps: ToolBatchDeps, state: ToolBatchState) {
  /**
   * The checks before a call is recorded and sent. Only what can be decided
   * without sending anything refuses here; the approval itself is consumed
   * or requested in the call's recording transaction. `unplaced`: the call's
   * tool did not resolve as its batch started, so it is unknown to this
   * response even if `find_tools` loaded it since.
   */
  function beforeToolCall(call: ModelToolCall, round: number, batch: readonly ModelToolCall[],
    approved?: ApprovedToolCall, unplaced = false): BeforeToolCall {
    // An approved call whose tool the run could not load is refused visibly, never dropped or left to the model.
    if (approved?.unavailable && approved.callId === call.id) {
      return { kind: "refuse", output: APPROVED_TOOL_UNAVAILABLE_OUTPUT, toolName: call.name,
        result: jsonError(call, { error: APPROVED_TOOL_UNAVAILABLE, message: APPROVED_TOOL_UNAVAILABLE_OUTPUT }) };
    }
    const resolved = deps.registry.resolve(call.name);
    const tool = unplaced ? undefined : resolved;
    if (!tool) {
      const toolName = unknownToolCallName(call.name);
      // An older tool the run replaced names its replacement, and an MCP tool of the chat's Auto index (one an earlier
      // turn used) how to load it; the record keeps the plain unknown form.
      const load = deps.registry.mcpLoadCall?.(call.name, call.id);
      const output = resolved ? TOOL_ADDED_DURING_RESPONSE_OUTPUT(call.name) : deps.registry.replacement?.(call.name) ??
        (load ? AUTO_TOOL_NOT_LOADED_OUTPUT(call.name, String(load.arguments.query)) : UNKNOWN_TOOL_CALL_MESSAGE);
      return { correctable: true, kind: "refuse", output, toolName,
        result: unknownToolCallResult({ providerCallId: call.id, requested: requestedToolNameExcerpt(call.name), toolName }) };
    }
    if (hasInvalidProviderToolArguments(call.arguments)) {
      const message = "The arguments were not one JSON object, so nothing was run. Call the tool again with valid arguments.";
      return { correctable: true, kind: "refuse", output: message, result: jsonError(call, { error: "tool_arguments_invalid", message }),
        toolName: call.name };
    }
    const exempt = deps.reservedToolName !== undefined && call.name === deps.reservedToolName && state.reservedCalled !== true;
    if (!exempt && deps.toolTimeLeft?.(tool.definition) === false) {
      const output = toolTimeExhaustedOutput(deps.toolsClosedReader);
      return { budget: "time", kind: "refuse", output, toolName: call.name,
        result: jsonError(call, { error: "tool_time_exhausted", message: output }) };
    }
    if (!exempt && deps.maxToolCalls !== null && state.calls >= deps.maxToolCalls) {
      const message = TOOL_CALL_LIMIT_OUTPUT(deps.maxToolCalls);
      return { budget: "calls", kind: "refuse", output: message, result: jsonError(call, { error: "tool_call_limit_reached", message }),
        toolName: call.name };
    }
    const turn = deps.turnBudget;
    if (!exempt && turn && !turn.exempt.has(call.name) && turn.spent.calls >= turn.limit) {
      const message = TURN_TOOL_CALL_LIMIT_OUTPUT(turn.limit);
      return { kind: "refuse", output: message, result: jsonError(call, { error: "turn_tool_call_limit_reached", message }), toolName: call.name };
    }
    // A read of a saved result is never a loop to stop: after a compaction it is the only way back to that text.
    const repeatOf = call.name === READ_TOOL_RESULT_NAME ? null : deps.history.blockFor({ arguments: call.arguments, toolName: call.name }, round, {
      batch: batch.filter((other) => other !== call).map((other) => ({ arguments: other.arguments, toolName: other.name })),
      readOnly: (name) => deps.registry.resolve(name)?.effects === "none"
    });
    if (repeatOf) {
      return { kind: "refuse", output: repeatBlockedNote(repeatOf), toolName: call.name,
        result: repeatBlockedToolCallResult({ providerCallId: call.id, repeatOf, toolName: call.name }) };
    }
    const unknown = tool.effects === "external" ? deps.unknownEffects.find(call) : null;
    if (unknown) {
      // It may have happened already: the user decides, in the card where the tool has one.
      const approval = tool.retryApproval?.(call);
      if (approval) return { kind: "run", retry: { approval, approvalAfter: unknown.after }, tool };
      if (!unknown.userSpokeSince) {
        // The model can do what this asks (check the state with a read-only call), so tools stay open for it.
        return { correctable: true, kind: "refuse", output: UNKNOWN_OUTCOME_REPEAT_OUTPUT, toolName: call.name,
          result: jsonError(call, { error: "tool_outcome_unknown_repeat", message: UNKNOWN_OUTCOME_REPEAT_OUTPUT }) };
      }
    }
    return { kind: "run", tool, ...(exempt ? { exempt: true as const } : {}) };
  }

  /**
   * The checks after a call ran: a result longer than a short excerpt is
   * saved whole with a handle (the model gets a long one as its head and tail
   * with the handle), the call's record settles with the result, and its
   * output events (images, cards) are published. A read of a saved result is
   * already readable by its own handle and is saved again only when it does
   * not fit whole. Its own records (Search sources, usage) never fail the
   * batch.
   */
  async function afterToolCall(execution: EngineToolExecution, tool: EngineTool, row: ToolCallRow,
    result: ToolExecutionResult): Promise<TranscriptToolResultItem> {
    const text = toolResultOutputText(result);
    const saveAbove = tool.definition.name === READ_TOOL_RESULT_NAME ? TOOL_RESULT_LIMITS.inlineChars : TOOL_RESULT_LIMITS.saveChars;
    const sourceBinding = tool.observationBinding?.(execution.call, result);
    const saved = !tool.runScopedResult && text.length > saveAbove
      ? await deps.saveResult({ outcome: result.status, signal: execution.signal, source: tool.observationSource,
        ...(sourceBinding ? { sourceBinding } : {}), text, toolCallId: row.id })
      : null;
    const excerpt = tool.runScopedResult ? { handle: null, output: text } : toolOutputExcerpt(text, saved);
    const modelOutput = toolModelOutput(result, text, excerpt);
    // A result too large for its row keeps the excerpt the model read, and its small facts (a command's exit code) where they fit.
    const excerptRow: ToolExecutionResult = { callId: result.callId, content: [{ text: excerpt.output, type: "text" }], name: result.name,
      status: result.status };
    const rowResult = snapshotToolExecutionResult(result, toolLoopPersistenceLimits.resultBytes) ??
      (result.rawPreview ? snapshotToolExecutionResult({ ...excerptRow, rawPreview: result.rawPreview }, toolLoopPersistenceLimits.resultBytes)
        : null) ??
      snapshotToolExecutionResult(excerptRow, toolLoopPersistenceLimits.resultBytes)!;
    await settleRecord(deps, { callId: row.id, result: rowResult, runId: deps.runId, state: result.status });
    deps.history.record({ ...row, result: rowResult, state: result.status });
    const identical = deps.history.identicalRound({ ...row, result: rowResult, state: result.status });
    try {
      await tool.settled?.(execution, result);
    } catch (error) {
      logEvent("service_operation", { action: "degrade", code: "tool_records_unsaved", error, outcome: "degraded",
        run_id: deps.runId, stage: "write", subsystem: "database" });
    }
    for (const event of result.artifacts ?? []) await deps.onEvent(event);
    const image = toolResultImage(result);
    return {
      callId: execution.call.id,
      ...(excerpt.handle ? { handle: excerpt.handle } : {}),
      id: randomUUID(),
      ...(image ? { image } : {}),
      kind: "tool_result",
      name: execution.call.name,
      outcome: result.status,
      output: identical === null ? modelOutput : `${modelOutput}\n\n${repeatIdenticalNote(identical)}`
    };
  }

  return { afterToolCall, beforeToolCall };
}

/**
 * Settles a call's record after it ran: bookkeeping behind the answer (the
 * model has the result either way). A record that stays unsettled is closed
 * with an unknown outcome when the run ends.
 */
async function settleRecord(deps: ToolBatchDeps, input: Parameters<ToolCallStore["settle"]>[0]): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await deps.store.settle(input);
      return;
    } catch (error) {
      if (deps.signal.aborted) throw error;
      if (attempt >= TOOL_BATCH_LIMITS.recordAttempts) {
        logEvent("service_operation", { action: "degrade", attempt, code: "tool_record_unsettled", error, outcome: "degraded",
          run_id: deps.runId, stage: "write", subsystem: "database" });
        return;
      }
      await (deps.sleep ?? sleepWithSignal)(TOOL_BATCH_LIMITS.recordRetryDelayMs * 2 ** (attempt - 1), deps.signal);
    }
  }
}

/** The records of a result its tool returned only with its cancellation; they never fail or delay the stop further. */
async function settleCancelledResult(deps: ToolBatchDeps, tool: EngineTool, execution: EngineToolExecution,
  result: ToolExecutionResult): Promise<void> {
  try {
    await tool.settled?.(execution, result);
  } catch (error) {
    logEvent("service_operation", { action: "degrade", code: "tool_records_unsaved", error, outcome: "degraded",
      run_id: deps.runId, stage: "write", subsystem: "database" });
  }
}

/**
 * The approval a call that passed its checks is recorded under, decided in one place, after its links and before its
 * record: an unknown-outcome retry's exact-call approval (`beforeToolCall`) or the tool's own, the decision that names it,
 * whether a person already gave it, and else the guard's verdict. `begin` consumes or requests it in the call's recording
 * transaction; a sub-agent hands back a call that would wait (`approvalHandBack`).
 */
async function resolveApproval(deps: ToolBatchDeps, tool: EngineTool, call: ModelToolCall, ownRetry: RetryApproval | undefined,
  approved: ApprovedToolCall | undefined): Promise<Readonly<{ approval: McpApprovalRequest | undefined; approvalAfter: Date | undefined;
    approvedBy: string | undefined; humanApproved: boolean; retried: boolean }>> {
  let retry = ownRetry;
  // A guest code call of the branch with the same server, tool and arguments whose outcome is unknown, read as the call is
  // about to be sent: the call repeats it, so it asks whatever the consent (review 2026-12-09, `codeMcpUnknownAfter`).
  const exact = tool.effects === "external" ? tool.retryApproval?.(call) : undefined;
  const codeAfter = exact ? await deps.store.codeUnknownAfter?.({ chatId: deps.chatId, key: exact, runId: deps.runId,
    userId: deps.userId }) : null;
  if (exact && codeAfter && (!retry || retry.approvalAfter < codeAfter)) retry = { approval: retry?.approval ?? exact, approvalAfter: codeAfter };
  let approval = retry?.approval ?? tool.approval?.(call);
  const approvalAfter = retry?.approvalAfter;
  // The user's Allow the continuation names for exactly this call, else the decision admission named (`tool.approvedBy`),
  // which counts for an unknown-outcome retry too: the exact-call match and `approvalAfter` still refuse a stale or
  // different decision, so a fresh Always allow on the retry card is honoured. A call no approval gates passes it too, and
  // the store uses up an Allow once of exactly that call (`begin`), so it cannot outlive a revoked consent.
  const approvedBy = (approved?.callId === call.id ? approved.approvalId : undefined) ?? tool.approvedBy;
  // A person's existing approval is honoured before any model check; a retry of an unknown effect never goes to the guard.
  const humanApproved = Boolean(approval && await deps.store.hasApproval?.({ chatId: deps.chatId, runId: deps.runId,
    userId: deps.userId, approval, approvalAfter, approvedBy }));
  if (!retry && !humanApproved && tool.guardedApproval) approval = await tool.guardedApproval(call, deps.signal);
  deps.signal.throwIfAborted();
  return { approval, approvalAfter, approvedBy, humanApproved, retried: retry !== undefined };
}

async function executeWithRetries(deps: ToolBatchDeps, tool: EngineTool, execution: EngineToolExecution): Promise<ToolExecutionResult> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await tool.execute(execution);
    } catch (error) {
      // A retry starts the call again, so past the tool time it fails as it is: the answer's reserve covers one attempt.
      if (execution.signal.aborted || tool.effects !== "none" || attempt >= TOOL_BATCH_LIMITS.readOnlyRetries ||
        !transientToolFailure(error) || deps.toolTimeLeft?.(tool.definition) === false) throw error;
      await (deps.sleep ?? sleepWithSignal)(TOOL_BATCH_LIMITS.retryBaseDelayMs * 2 ** attempt, execution.signal);
      // The backoff may have crossed the tool time: asked again right before the call starts anew.
      if (deps.toolTimeLeft?.(tool.definition) === false) throw error;
    }
  }
}

/**
 * Runs one batch; results follow the calls' order. `firstOrdinal`: the first call's ordinal in its round, after calls
 * the server already recorded there (the approved tool's load).
 */
export async function runToolBatch(deps: ToolBatchDeps, state: ToolBatchState, input: Readonly<{
  approved?: ApprovedToolCall; calls: readonly ModelToolCall[]; firstOrdinal?: number; round: number;
}>): Promise<ToolBatchOutcome> {
  const hooks = createToolHooks(deps, state);
  const approvals: string[] = [];
  let budgetExhausted = false;
  let timeExhausted = false;
  let correctable = 0;
  let executed = 0;
  // Each call's tool as the batch starts, which fixes its place (`scheduleCalls`): a tool `find_tools` loads meanwhile had
  // none, so its call is refused as unknown rather than sent past the order of its resource.
  const placed = input.calls.map((call) => deps.registry.resolve(call.name));
  const declared = placed.filter((tool) => tool !== undefined);
  if (declared.length > 0) deps.onLiveEvent(liveRunPhaseStatus({ count: declared.length, phase: "tools" }));

  // Each call that settles here (refused, held for approval, or run) logs one `tool_call` record once its outcome is
  // known and before its bookkeeping; a call whose run stopped before it was recorded logs none. Every exit goes through
  // `notRun` (nothing was sent) or `ran` (it was sent), which own that bookkeeping.
  const runCall = async (call: ModelToolCall, ordinal: number, unplaced: boolean): Promise<TranscriptToolResultItem> => {
    const kind = engineToolCallKind(unplaced ? undefined : deps.registry.resolve(call.name)?.definition);
    const before = hooks.beforeToolCall(call, input.round, input.calls, input.approved, unplaced);
    // The reserved report's first call that runs uses the reservation; one refused before running (malformed
    // arguments, a blocked repeat) keeps it, so a corrected call still gets its reserved round.
    if (before.kind === "run" && before.exempt) state.reservedCalled = true;
    const record = { arguments: call.arguments, chatId: deps.chatId, ordinal, providerCallId: call.id, roundIndex: input.round,
      runId: deps.runId, ...(deps.thread ? { thread: deps.thread } : {}), userId: deps.userId };
    const turn = deps.turnBudget;
    /** What the turn's own budget has left once this call counted; null: the call does not count against it. */
    let left: number | null = null;
    /**
     * A call that was not sent. One refused before sending is recorded refused here (`refused.toolName` is the
     * record's, which names an unknown tool in its plain form); one gated for approval already has the record `begin`
     * wrote. A call that never runs (its connection gone, handed back for approval, waiting for one) gives its turn's
     * count back: the budget is for work done (review finding 2026-11-03). `onWait` hands over a call that waits
     * for approval (its card's id, or the call itself back to the main agent), last and with no await before it.
     */
    const notRun = async (exit: Readonly<{ output: string; refused?: Readonly<{ result: ToolLoopJsonValue; toolName: string }>;
      settled: SettledToolCall; onWait?: () => void }>): Promise<TranscriptToolResultItem> => {
      if (left !== null && turn) turn.spent.calls -= 1;
      left = null;
      if (exit.refused) {
        const row = await deps.store.refuse({ ...record, result: exit.refused.result, toolName: exit.refused.toolName });
        if (!row) throw new ToolBatchInactiveError();
        recordToolCall({ toolName: call.name, kind, settled: exit.settled });
        deps.history.record(row);
      } else {
        recordToolCall({ toolName: call.name, kind, settled: exit.settled });
      }
      exit.onWait?.();
      return { callId: call.id, id: randomUUID(), kind: "tool_result", name: call.name, outcome: "error", output: exit.output };
    };
    if (before.kind === "refuse") {
      if (before.budget) budgetExhausted = true;
      if (before.budget === "time") timeExhausted = true;
      if (before.correctable) correctable += 1;
      return notRun({ output: before.output, refused: { result: before.result, toolName: before.toolName },
        settled: { kind: "result", result: before.result } });
    }
    const tool = before.tool;
    if (!before.exempt) state.calls += 1;
    // Counted before anything awaits, as the run's count is, so the calls of one response take what is left in their order.
    if (!before.exempt && turn && !turn.exempt.has(call.name)) {
      turn.spent.calls += 1;
      left = turn.limit - turn.spent.calls;
    }
    const links = tool.links ? tool.links(call) : {};
    if (links === null) {
      const message = TOOL_BINDING_UNAVAILABLE_OUTPUT(deps.registry.mcpLoadCall?.(call.name, call.id)?.arguments.query);
      const result = jsonError(call, { error: "tool_binding_unavailable", message });
      return notRun({ output: message, refused: { result, toolName: call.name }, settled: { kind: "result", result } });
    }
    const { approval, approvalAfter, approvedBy, humanApproved, retried } = await resolveApproval(deps, tool, call, before.retry,
      input.approved);
    // A sub-agent never asks the user itself: the call that would wait goes back to the main agent, unsent and card-free.
    if (deps.approvalHandBack && approval && !humanApproved && approval.guard?.decision !== "allow") {
      const result = jsonError(call, { error: "needs_approval", message: SUBAGENT_APPROVAL_HANDED_BACK_OUTPUT });
      return notRun({ output: SUBAGENT_APPROVAL_HANDED_BACK_OUTPUT, refused: { result, toolName: call.name },
        settled: { kind: "awaiting_approval" }, onWait: () => deps.approvalHandBack?.(call, approval) });
    }
    const begun = await deps.store.begin({ ...record, ...links, ...(approval ? { approval } : {}),
      ...(approvalAfter ? { approvalAfter } : {}),
      ...(approvedBy ? { approvedBy } : {}), toolName: call.name });
    if (begun.kind === "inactive") throw new ToolBatchInactiveError();
    deps.history.record(begun.row);
    if (begun.kind === "gated") {
      const approvalId = begun.approvalId;
      return notRun({ output: retried ? UNKNOWN_OUTCOME_APPROVAL_OUTPUT : APPROVAL_PENDING_OUTPUT,
        settled: { kind: "awaiting_approval" }, onWait: () => approvals.push(approvalId) });
    }
    executed += 1;
    const activity = { ...tool.activity(call), round: input.round };
    deps.onLiveEvent(liveToolCallStatus(call, activity, { ordinal }));
    const execution: EngineToolExecution = { call, ordinal, persistedToolCallId: begun.row.id, round: input.round, signal: deps.signal };
    const startedAt = performance.now();
    /** Logs the call's one `tool_call` record and returns how long it ran. */
    const logSettled = (outcome: SettledToolCall): number => {
      const durationMs = performance.now() - startedAt;
      recordToolCall({ toolName: call.name, durationMs, kind, settled: outcome });
      return durationMs;
    };
    /**
     * A call that was sent and settled with `result`: its `tool_call` record, its effect for later equivalent calls
     * (`effect` "unknown": it may have taken effect, so its outcome stays unknown and it is never sent again on its own),
     * the result's bookkeeping (`afterToolCall`), then the live step, which settles once the call's record and outputs
     * have, and an unknown effect never reads as success. A call that ran ends its result with what its turn has left;
     * a refusal keeps its exact words, which other code reads.
     */
    const ran = async (result: ToolExecutionResult, settled: SettledToolCall,
      effect?: "unknown"): Promise<TranscriptToolResultItem> => {
      const durationMs = logSettled(settled);
      deps.unknownEffects.record(call, effect ?? result.status);
      const item = await hooks.afterToolCall(execution, tool, begun.row, result);
      const facts = activity.origin === "web_fetch" ? fetchUrlActivityFacts(call.name, call.arguments, result)
        : activity.origin === "computer" ? computerActivityFacts(call.name, call.arguments, result) : {};
      deps.onLiveEvent(liveToolCallStatus(call, { ...activity, ...facts }, { ordinal, settled: { durationMs, status: result.status } }));
      const settledItem = effect ? { ...item, outcome: effect } : item;
      return left === null ? settledItem : { ...settledItem, output: `${settledItem.output}\n\n${turnCallsLeftLine(left)}` };
    };
    let result: ToolExecutionResult;
    try {
      result = await executeWithRetries(deps, tool, execution);
    } catch (error) {
      // Stop or the deadline: the run's ending closes the record with an unknown outcome, and the stopped call gets no
      // live step here, since the run's end settles it.
      if (deps.signal.aborted) {
        // It may have been sent: an equivalent call is fenced at once, so a parent that outlives a stopped sub-agent
        // never repeats its write on the model's word (review 2026-11-22).
        if (tool.effects === "external") deps.unknownEffects.record(call, "unknown");
        logSettled({ kind: "aborted", reason: deps.signal.reason });
        // A stopped Search keeps what its settled engines reported (usage, sources) before the stop goes on;
        // nothing else runs meanwhile.
        if (error instanceof SearchToolCancelledError) await settleCancelledResult(deps, tool, execution, error.result);
        throw error;
      }
      const code = safeCode(error);
      if (tool.effects === "external") {
        // It may have taken effect: never sent again, and the model is told so. A Workspace operation or a command on the
        // user's computer that reached its time limit is an expected outcome of the command the model chose, not a failure
        // of AIQSA, but the command may still have changed files, so its effect stays unknown too.
        const timedOut = error instanceof WorkspaceRuntimeError && error.code === "workspace_tool_timeout" ||
          error instanceof ComputerOpError && error.timedOut;
        const message = error instanceof ComputerOpError ? computerUnknownOutcomeText(error.code)
          : timedOut ? workspaceOperationFailureMessage("workspace_tool_timeout")
            : "The call failed after it may have been sent; its effect is unknown and it was not repeated. " +
              "Check its effect before trying again.";
        const unknownResult: ToolExecutionResult = { callId: call.id,
          content: [{ type: "json", value: { error: code, message, outcome: "unknown" } }], name: call.name, status: "error" };
        return ran(unknownResult, timedOut ? { code, kind: "timed_out" }
          : { effectUnknown: true, error, kind: "thrown", result: unknownResult }, "unknown");
      }
      // A tool that knows its failures (MCP) says why and what to try next; its effect is known to be none here.
      const guidance = tool.failureGuidance?.(error);
      const failed: ToolExecutionResult = { callId: call.id, content: [{ type: "json", value: guidance
        ? { error: code, message: guidance.message, reason: guidance.reason }
        : { error: code, message: "The tool failed; nothing changed." } }], name: call.name, status: "error" };
      return ran(failed, { effectUnknown: false, error, kind: "thrown", result: failed });
    }
    return ran(result, { kind: "result", result });
  };

  const results: TranscriptToolResultItem[] = new Array(input.calls.length);
  // Each call's place is fixed as the batch starts: a registry that stops resolving a tool meanwhile (research's scoping
  // limit) refuses that call when it starts, and must never move it to another pool or off its resource's queue.
  const places = input.calls.map((call, index) => {
    const tool = placed[index];
    return { delegated: tool?.delegated === true, resource: tool?.resource?.(call), serial: tool?.serial === true };
  });
  await scheduleCalls(places, async (index) => {
    results[index] = await runWithToolCallObservation(() => runCall(input.calls[index]!, (input.firstOrdinal ?? 0) + index,
      placed[index] === undefined));
  });
  return { approvals, budgetExhausted, correctable, executed, results, ...(timeExhausted ? { timeExhausted: true as const } : {}) };
}

/** Where a call of a batch runs, fixed as the batch starts (`runToolBatch`). */
type CallPlace = Readonly<{ delegated: boolean; resource: ToolResource | undefined; serial: boolean }>;

/**
 * Runs the calls of one batch through `run` and settles once each has; the first call that throws ends the batch with its
 * failure, and no call starts after it. Calls start in the response's order as far as their places allow: delegated calls
 * (`EngineTool.delegated`) and the others each have their own number of places (`TOOL_BATCH_LIMITS`), a serial call
 * (`EngineTool.serial`) waits for the one running, and a call on a resource (`ToolResource`) waits for every earlier call
 * on it when it changes the resource, else for every earlier change. A waiting call holds no place, so the calls behind it
 * take the free ones, and each call that settles starts every call it released, up to all free places: no place is lost
 * while a call waits for one that runs.
 */
function scheduleCalls(places: readonly CallPlace[], run: (index: number) => Promise<void>): Promise<void> {
  /** The calls not started yet, in the response's order. */
  const waiting = places.map((_, index) => index);
  const settled = places.map(() => false);
  const limits = { delegated: TOOL_BATCH_LIMITS.delegatedConcurrency, shared: TOOL_BATCH_LIMITS.concurrency } as const;
  const running = { delegated: 0, shared: 0 };
  const pool = (index: number) => places[index]!.delegated ? "delegated" as const : "shared" as const;
  let serialRunning = false;
  let open = places.length;
  const waitsForResource = (index: number) => {
    const own = places[index]!.resource;
    if (!own) return false;
    for (let earlier = 0; earlier < index; earlier += 1) {
      const other = places[earlier]!.resource;
      if (!settled[earlier] && other?.key === own.key && !(own.reads && other.reads)) return true;
    }
    return false;
  };
  return new Promise<void>((resolve, reject) => {
    let failed = false;
    const fail = (error: unknown) => {
      failed = true;
      reject(error);
    };
    const start = (index: number) => {
      const serial = places[index]!.serial;
      running[pool(index)] += 1;
      if (serial) serialRunning = true;
      run(index).then(() => {
        running[pool(index)] -= 1;
        if (serial) serialRunning = false;
        settled[index] = true;
        open -= 1;
        fill();
      }, fail);
    };
    /** Starts every waiting call that may start now; a failure here ends the batch rather than leave it waiting. */
    function fill() {
      if (failed) return;
      try {
        for (let position = 0; position < waiting.length;) {
          const index = waiting[position]!;
          if (running[pool(index)] >= limits[pool(index)] || (serialRunning && places[index]!.serial) || waitsForResource(index)) {
            position += 1;
          } else {
            waiting.splice(position, 1);
            start(index);
          }
        }
      } catch (error) {
        fail(error);
        return;
      }
      if (open === 0) resolve();
    }
    fill();
  });
}

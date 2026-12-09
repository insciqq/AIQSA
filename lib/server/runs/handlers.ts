import { McpToolAccessDeniedError } from "../mcp/toolAccess";
import { SkillCatalogAuthorityChangedError } from "../skills/catalogRelevanceService";
import { InstructionPresetError } from "../instructions/store";
import { decodeArtifactEdit } from "../../contracts/artifacts";
import { COMPUTER_SEND_FIELD } from "../../contracts/computer";
import { decodeWorkspaceNotRequestedReason } from "../../contracts/workspace";
import { decodeDeepResearchRequest, DEEP_RESEARCH_REFUSALS, DEEP_RESEARCH_REGENERATE_REFUSAL, DEEP_RESEARCH_SEND_FIELD } from "../../contracts/research";
import { deepResearchRefusal } from "../research/run";
import { subagentSearchSourceCount } from "../search/toolExecutor";
import { connectorTurnRules, DISCORD_RUN_REFUSALS, type ConnectorTurn } from "../connectors/turn";
import type { FrozenComputerBinding } from "../tools/computerBinding";
import {
  MCP_APPROVAL_CONTINUATION_KIND,
  MCP_APPROVAL_CONTINUATION_UNAVAILABLE,
  mcpApprovalContinuationText
} from "../../contracts/mcpApprovals";
import { SUBAGENT_CALLBACK_TURN_KIND } from "../../contracts/subagents";
import { BROWSER_SIGN_IN_TURN_KIND, browserSignInRequestText, normalizeBrowserSignInHost } from "../../contracts/browserSignIn";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { isChatPdfPolicyUnavailableError, chatPdfFingerprint } from "../uploads/chatPdfAdmission";
import { ChatPdfPreparationError } from "../uploads/chatPdfCore";
import { chatPdfRunSnapshot } from "../uploads/chatPdfRunContinuation";
import { acceptedRunSnapshot, type AcceptedRunSnapshot } from "./acceptedRunSnapshot";
import { WORKSPACE_FOLLOWUP_PREVIOUS_RUN, WorkspaceFollowupError, workspaceHeldInPassing } from "./workspaceFollowupPersistence";
import { WorkspaceSecretError } from "../workspace/secrets/validation";
import type { PreparingRunAdmissionResponse } from "../../contracts/runs";
import type { UsageLimitRefusalResponse } from "../../contracts/usageLimits";
import { decideUsageAdmission } from "../../domain/usageLimits";
import type { UsageLimitStatus, UsageLimitsRepository } from "../usageLimits/repository";
import { getAuthConfig, type AuthConfig } from "../auth/config";
import type {
  CancelModelRunNotCancelableResponse,
  CancelModelRunSuccessResponse,
  ModelRunErrorResponse,
  RunOutcomeResponse
} from "../../contracts/runs";
import type { RequestAuthResolver } from "../auth/requestAuth";
import {
  readJsonBodyOrNull,
  requestBodyErrorResponse
} from "../http/requestBody";
import type { ProviderRuntimeResolver } from "../providerRuntime/runtimeResolver";
import type { ProviderRuntimeBinding } from "../providers/runtimeFactory";
import type {
  ProviderAdapter,
  ProviderSearchAdapter
} from "../providers/types";
import type { ProviderToolBridge } from "../tools/types";
import type { StorageAdapter } from "../uploads/storage";
import type { WorkspaceCoordinator } from "../workspace/coordinator";
import type { ChatTitleGenerator } from "../chats/titleGeneration";
import { activeRunControllerRegistry } from "./activeRunControllerRegistry";
import { signalSubagentCallbackFlush } from "../push/runTerminalSignal";
import { SubagentCallbackClaimConflictError } from "./subagentBackground/store";
import {
  engineAdmissionRefusal, nativeRunResponse, nativeRunServices, recoverUserNativeRuns, type NativeEngineHandlerDeps
} from "../engine/handlerSupport";
import { NATIVE_RUN_STALE_MS } from "../engine/recovery";
import {
  materializePreparedRunData,
  preparePdfRetry,
  prepareRun,
  type RunPreparationDeps,
  type MaterializedPreparedRunData,
  type RunPreparationFailure
} from "./runPreparation";
import { turnProvenance } from "./turnProvenance";
import {
  ActiveLeafConflictError,
  ActiveRunConflictError,
  AssistantRunConflictError,
  AttachmentLinkConflictError,
  McpRunPlanConflictError,
  ProviderAdmissionConflictError,
  RunAdmissionConflictError,
  ScheduledOccurrenceConflictError,
  SkillRunConflictError,
  WorkspaceRunConflictError
} from "./runRepositoryContract";
import type { RunRepository, ScheduledOccurrenceAdmission } from "./runRepositoryContract";
import { serializeRunOutcome } from "./runOutcome";
import { logEvent, runWithContext, type EventFields } from "../observability";
import { logRunPersistence, runDatabaseFailureCode, settleRunWrite } from "./runObservability";
import type { DbTransactionTiming } from "../observability/transactionTiming";
import { retainRunPrismaCode } from "./prismaRepositoryObservability";
import { observedFailure } from "../providers/providerObservability";
import type {
  CreatedRun
} from "./runRepositoryContract";

export { ActiveLeafConflictError, ActiveRunConflictError };
export type {
  AcceptedRunDefaults,
  RunAttachmentRecord,
  RunChatUpdateRecord,
  RunControlRecord,
  RunRepository
} from "./runRepositoryContract";

export type RunHandlerDeps = {
  memoryNote?: RunPreparationDeps["memoryNote"];
  pastChats?: import("../tools/pastChats").PastChatTools;
  workspaceFollowup?: Readonly<{
    findAdmission(admissionKey: string, userId: string): Promise<PreparingRunAdmissionResponse | null>;
    kick(): void;
  }>;
  mcpGuard?: import("../mcp/guard").McpGuardService;
  vision?: import("../vision/service").VisionAnalysisService;
  images?: import("../images/service").ImageGenerationService;
  artifacts?: import("../artifacts/service").ArtifactService;
  allowFakeProvider?: boolean;
  assistants?: RunPreparationDeps["assistants"];
  instructions?: RunPreparationDeps["instructions"];
  chatTitleGenerator?: ChatTitleGenerator;
  chatPdf?: NonNullable<RunPreparationDeps["chatPdf"]> & Readonly<{
    findAdmission(admissionKey: string, userId: string): Promise<PreparingRunAdmissionResponse | null>;
    kick(): void;
    loadRetry?(input: Readonly<{ assistantMessageId: string; chatId: string; userId: string; userMessageId: string }>): Promise<Readonly<{
      adapter: ProviderAdapter;
      prepared: MaterializedPreparedRunData;
      toolBridge?: ProviderToolBridge;
    }> | null>;
  }>;
  getAttachmentLimits?: RunPreparationDeps["getAttachmentLimits"];
  /** AIQSA Connect's switch and the user's computers, for a message's computer (`computerAdmission.ts`). */
  computerAdmission?: RunPreparationDeps["computerAdmission"];
  getConfig?: () => AuthConfig;
  mcp?: RunPreparationDeps["mcp"];
  /**
   * The agent engine every admitted run executes on
   * (`createDefaultSendMessageDeps` gives it to the chat routes, the
   * scheduled task runner and Telegram).
   */
  nativeEngine: NativeEngineHandlerDeps;
  providerAdmission?: RunPreparationDeps["providerAdmission"];
  providerRuntime?: ProviderRuntimeResolver;
  providers: Record<string, ProviderAdapter>;
  repository: RunRepository;
  resolveAuth: RequestAuthResolver;
  runPolicy?: RunPreparationDeps["runPolicy"];
  /** Server-only: the scheduled task occurrence a send of this handler admits. */
  scheduledOccurrence?: ScheduledOccurrenceAdmission;
  searchProviders?: Record<string, ProviderSearchAdapter>;
  skills?: RunPreparationDeps["skills"];
  skillCatalogRelevance?: RunPreparationDeps["skillCatalogRelevance"];
  skillTools?: import("../skills/toolService").SkillToolService;
  storage?: StorageAdapter;
  subagentModels?: RunPreparationDeps["subagentModels"];
  subagentDefault?: RunPreparationDeps["subagentDefault"];
  /**
   * Server-only: the send is a wake-up turn for an idle main agent, written
   * by the server from these background sub-agent callbacks
   * (`lib/server/runs/subagentBackground/wakeUp.ts`): its text replaces the
   * body's, its user message is a `subagent_callback` turn, it counts toward
   * budgets but no message limit, and its admission claims the callbacks.
   */
  subagentWakeUp?: Readonly<{ text: string; turns: readonly import("../subagents/ports").SubagentCallbackClaim[] }>;
  /**
   * Server-only: the sends come from a chat connector's bridge (Telegram,
   * Discord), whose rules the server applies whatever the body says
   * (`lib/server/connectors/turn.ts`). Their native runs take no self-service
   * tools, whose confirmation cards and Undo a bridge cannot show (decision
   * 2026-10-23); a Discord turn also runs MCP unattended, without Memory,
   * Workspace or the user's message limits (owner decisions 2026-11-12).
   */
  connectorTurn?: ConnectorTurn;
  /**
   * The usage limits every new run's admission checks (`usageLimitRefusal`).
   * Required, so no entry point can admit runs without them.
   */
  usageLimits: Pick<UsageLimitsRepository, "loadUsageLimitStatus">;
  workspace?: RunPreparationDeps["workspace"];
  workspaceCoordinator?: WorkspaceCoordinator;
};

const activeRunGateWindowMs = NATIVE_RUN_STALE_MS;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

function personalDraftFromBody(body: Record<string, unknown> | null):
  | Readonly<{
      folderId: string | null;
      memoryMode: "EXCLUDED" | "NORMAL" | "TEMPORARY";
    }>
  | "invalid"
  | null {
  if (!body || body.personalDraft === undefined) return null;
  const value = body.personalDraft;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "invalid";
  const draft = value as Record<string, unknown>;
  const folderId = draft.folderId ?? null;
  const memoryMode = draft.memoryMode;
  if (
    (folderId !== null && !uuidPattern.test(String(folderId))) ||
    !["EXCLUDED", "NORMAL", "TEMPORARY"].includes(String(memoryMode)) ||
    Object.keys(draft).some((key) => key !== "folderId" && key !== "memoryMode")
  ) {
    return "invalid";
  }
  return {
    folderId: folderId === null ? null : String(folderId),
    memoryMode: memoryMode as "EXCLUDED" | "NORMAL" | "TEMPORARY"
  };
}

/**
 * Why a run admitted without Workspace went without it, as the request says,
 * for the content-free `run_accepted` record only: it never decides admission,
 * and anything outside the closed set is `unknown`.
 */
function workspaceNotRequestedReason(
  body: Readonly<Record<string, unknown>> | null,
  workspaceEnabled: boolean
): Readonly<{ workspaceNotRequestedReason?: ReturnType<typeof decodeWorkspaceNotRequestedReason> }> {
  if (workspaceEnabled) return {};
  const intent = body?.workspace;
  return { workspaceNotRequestedReason: decodeWorkspaceNotRequestedReason(
    typeof intent === "object" && intent !== null && !Array.isArray(intent)
      ? (intent as Record<string, unknown>).reason
      : undefined
  ) };
}

async function readJson(
  request: Request
): Promise<readonly [Record<string, unknown> | null, Response | null]> {
  const value = await readJsonBodyOrNull(request, "json");
  if (value && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, "artifactIntent") &&
    (value as Record<string, unknown>).artifactIntent !== "create") return [null, Response.json({ error: "artifact_intent_invalid" }, { status: 400 })];
  if (value && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, "artifactEdit") &&
    !decodeArtifactEdit((value as Record<string, unknown>).artifactEdit)) {
    return [null, Response.json({ error: "artifact_edit_invalid" }, { status: 400 })];
  }
  if (value && typeof value === "object" && !Array.isArray(value) &&
    decodeDeepResearchRequest((value as Record<string, unknown>)[DEEP_RESEARCH_SEND_FIELD]) === "invalid") {
    return [null, Response.json({ error: DEEP_RESEARCH_REFUSALS.invalid }, { status: 400 })];
  }
  return [
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null,
    requestBodyErrorResponse(value)
  ];
}

/**
 * A continuation turn after an MCP approval (`systemTurn`). The turn's text
 * is the server's, written from the user's own Allow in this chat; the body's
 * text, attachments and computer are ignored, since the turn continues the
 * gated run with that run's computer (`computer`, null for none) and the
 * authority of its turn (`userRequest`: the user's own request, never a
 * wake-up's or a sign-in request's, whose Allow covers that one call alone).
 * Null for an ordinary send.
 */
async function approvalContinuationBody(
  deps: RunHandlerDeps,
  body: Record<string, unknown> | null,
  chatId: string,
  userId: string
): Promise<Readonly<{ body: Record<string, unknown>; computer: FrozenComputerBinding | null; userRequest: boolean }> |
  "invalid" | "unavailable" | null> {
  if (!body || !Object.hasOwn(body, "systemTurn") || browserSignInTurn(body)) return null;
  const turn = body.systemTurn;
  if (!turn || typeof turn !== "object" || Array.isArray(turn)) return "invalid";
  const { approvalId, kind } = turn as Record<string, unknown>;
  if (Object.keys(turn).sort().join(",") !== "approvalId,kind" || kind !== MCP_APPROVAL_CONTINUATION_KIND ||
    typeof approvalId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(approvalId)) return "invalid";
  const approval = await deps.repository.loadMcpApprovalContinuation?.({ approvalId, chatId, userId }) ?? null;
  if (!approval) return "unavailable";
  const {
    artifactEdit: _artifactEdit,
    artifactIntent: _artifactIntent,
    attachmentIds: _attachmentIds,
    [COMPUTER_SEND_FIELD]: _computer,
    content: _content,
    deepResearch: _deepResearch,
    systemTurn: _systemTurn,
    text: _text,
    ...rest
  } = body;
  return { body: { ...rest, content: { blocks: [{ type: "text", text: mcpApprovalContinuationText(approval) }] } },
    computer: approval.computer ?? null, userRequest: approval.userRequest === true };
}

function browserSignInTurn(body: Record<string, unknown>): boolean {
  const turn = body.systemTurn;
  return Boolean(turn) && typeof turn === "object" && !Array.isArray(turn) &&
    (turn as Record<string, unknown>).kind === BROWSER_SIGN_IN_TURN_KIND;
}

/**
 * A Sign in again request (`systemTurn` of `BROWSER_SIGN_IN_TURN_KIND`): the turn's text is the server's, written from the
 * site's host alone, and the body's text, attachments and Deep research are ignored. Otherwise it is an ordinary send of
 * the chat with its controls and computer: it names only a site the user could name themselves and authorizes nothing
 * beyond opening it and handing the browser over. Null for any other send.
 */
function browserSignInBody(body: Record<string, unknown> | null): Readonly<{ body: Record<string, unknown> }> | "invalid" | null {
  if (!body || !browserSignInTurn(body)) return null;
  const turn = body.systemTurn as Record<string, unknown>;
  const host = normalizeBrowserSignInHost(turn.host);
  if (Object.keys(turn).sort().join(",") !== "host,kind" || !host || host !== turn.host) return "invalid";
  const {
    artifactEdit: _artifactEdit,
    artifactIntent: _artifactIntent,
    attachmentIds: _attachmentIds,
    content: _content,
    deepResearch: _deepResearch,
    systemTurn: _systemTurn,
    text: _text,
    ...rest
  } = body;
  return { body: { ...rest, content: { blocks: [{ type: "text", text: browserSignInRequestText(host) }] } } };
}

function runPreparationFailureResponse(failure: RunPreparationFailure): Response {
  return Response.json(
    {
      ...(failure.actual ? { actual: failure.actual } : {}),
      error: failure.code,
      ...(failure.limits ? { limits: failure.limits } : {}),
      ...(failure.skillBudget ?? {}),
      ...(failure.skillValidation ? {
        field: failure.skillValidation.field, actual: failure.skillValidation.actual, limit: failure.skillValidation.limit
      } : {}),
      ...(failure.message ? { message: failure.message } : {})
    },
    { status: failure.status }
  );
}

/**
 * A message sent with Deep research that this run cannot research is refused before anything is accepted (operator decision 2026-11-05),
 * never answered another way: the same facts decide as when the run offers research (`deepResearchRefusal`, `lib/server/engine/execution.ts`).
 */
function deepResearchAdmissionResponse(deps: Pick<RunHandlerDeps, "connectorTurn" | "nativeEngine" | "scheduledOccurrence">,
  request: MaterializedPreparedRunData["normalizedRequest"]): Response | null {
  if (request.deepResearch !== true) return null;
  const { engine } = deps.nativeEngine;
  const code = deepResearchRefusal({ monitoring: request.monitoringVerdictTool === true, scheduled: deps.scheduledOccurrence !== undefined,
    searchOptions: subagentSearchSourceCount(request.searchPlan), subagents: Boolean(engine.research && engine.subagentThreads) && request.toolMode !== "none",
    connector: deps.connectorTurn !== undefined });
  return code ? Response.json({ error: code }, { status: 409 }) : null;
}

const PRIVATE_RUN_CACHE_CONTROL = "private, no-store, max-age=0";
const STOP_REJECTION_WINDOW_MS = 30_000;
const STOP_REJECTION_STATE = Symbol.for("aiqsa.run-stop-rejections.v1");
type StopRejection = "unauthorized" | "not_found";
const globalForStopRejections = globalThis as typeof globalThis & {
  [STOP_REJECTION_STATE]?: Partial<Record<StopRejection, number>>;
};

function logStopAdmission(fields: EventFields["run_stop_admission"]): void {
  if (fields.outcome === "unauthorized" || fields.outcome === "not_found") {
    // Two fixed process-wide slots survive route-bundle reloads. Neither keys
    // nor values retain unverified request identifiers or caller metadata.
    const recent = globalForStopRejections[STOP_REJECTION_STATE] ??= {};
    const now = performance.now();
    const previous = recent[fields.outcome];
    if (previous !== undefined && now - previous < STOP_REJECTION_WINDOW_MS) return;
    recent[fields.outcome] = now;
  }
  // Keep the pair together so suppressing a rejected admission cannot leave
  // one requested event per rejected request. Accepted work is never deduped.
  logEvent("run_stop_requested", {});
  logEvent("run_stop_admission", fields);
}

function privateModelRunJson(data: unknown, init?: ResponseInit): Response {
  const headers = new Headers(init?.headers);
  headers.set("cache-control", PRIVATE_RUN_CACHE_CONTROL);
  return Response.json(data, { ...init, headers });
}

function protectRunHandler<Context>(stage: "send" | "regenerate" | "cancel",
  handler: (request: Request, context: Context) => Promise<Response>) {
  return async function POST(request: Request, context: Context): Promise<Response> {
    try {
      return await handler(request, context);
    } catch (error) {
      const failure = observedFailure(error);
      logEvent("run_http_failed", { error, stage, code: failure.code, reason: failure.reason,
        prisma_code: runDatabaseFailureCode(error) });
      return privateModelRunJson({ error: "internal_error" }, { status: 500 });
    }
  };
}

function modelRunErrorJson(data: ModelRunErrorResponse, init?: ResponseInit): Response {
  return privateModelRunJson(data, init);
}

/**
 * The usage-limit guard of a new run, checked once per admission after the
 * request, its chat and the active-run gate are authorized and before any
 * preparation; continuations of an accepted run never pass here. Budgets apply
 * to every run, message limits only to interactive ones. Returns the refusal
 * (429 with the facts and `retry-after`), or null to admit; a status that
 * cannot be read refuses as unavailable, never admits.
 */
async function usageLimitRefusal(
  deps: Pick<RunHandlerDeps, "usageLimits">,
  input: Readonly<{ interactive: boolean; stage: "send" | "regenerate"; userId: string }>
): Promise<Response | null> {
  const now = new Date();
  let status: UsageLimitStatus;
  try {
    status = await deps.usageLimits.loadUsageLimitStatus(input.userId, now).catch(retainRunPrismaCode);
  } catch (error) {
    logEvent("run_http_failed", { stage: input.stage, code: "usage_limits_unavailable",
      prisma_code: runDatabaseFailureCode(error) });
    return privateModelRunJson({ error: "usage_limits_unavailable" }, { status: 503 });
  }
  const decision = decideUsageAdmission({ ...status, interactive: input.interactive, now });
  if (decision.ok) return null;
  const body: UsageLimitRefusalResponse = { error: decision.code, usageLimit: decision.facts };
  return privateModelRunJson(body, { headers: { "retry-after": String(decision.retryAfterSeconds) }, status: 429 });
}

function modelRunJson(data: RunOutcomeResponse, init?: ResponseInit): Response {
  return privateModelRunJson(data, init);
}

function isActiveRunConflictError(error: unknown): error is ActiveRunConflictError {
  return error instanceof ActiveRunConflictError || (error instanceof Error && error.name === "ActiveRunConflictError");
}

function isActiveLeafConflictError(error: unknown): error is ActiveLeafConflictError {
  return error instanceof ActiveLeafConflictError || (error instanceof Error && error.name === "ActiveLeafConflictError");
}

function isAttachmentLinkConflictError(error: unknown): error is AttachmentLinkConflictError {
  return error instanceof AttachmentLinkConflictError || (error instanceof Error && error.name === "AttachmentLinkConflictError");
}

function isMcpRunPlanConflictError(error: unknown): error is McpRunPlanConflictError {
  return error instanceof McpRunPlanConflictError ||
    (error instanceof Error && error.name === "McpRunPlanConflictError");
}

function isProviderAdmissionConflictError(
  error: unknown
): error is ProviderAdmissionConflictError {
  return error instanceof ProviderAdmissionConflictError ||
    (error instanceof Error && error.name === "ProviderAdmissionConflictError");
}

function isAssistantRunConflictError(error: unknown): error is AssistantRunConflictError {
  return error instanceof AssistantRunConflictError ||
    (error instanceof Error && error.name === "AssistantRunConflictError");
}

function isSkillRunConflictError(error: unknown): error is SkillRunConflictError {
  return error instanceof SkillRunConflictError ||
    (error instanceof Error && error.name === "SkillRunConflictError");
}

/** The stable code of an admission its chat's own state refused (`RunAdmissionConflictError`), or null. */
function runAdmissionConflictCode(error: unknown): string | null {
  if (error instanceof RunAdmissionConflictError) return error.code;
  return error instanceof Error && error.name === "RunAdmissionConflictError" ? "run_admission_conflict" : null;
}

function isWorkspaceRunConflictError(error: unknown): error is WorkspaceRunConflictError {
  return error instanceof WorkspaceRunConflictError ||
    (error instanceof Error && error.name === "WorkspaceRunConflictError");
}

function isScheduledOccurrenceConflictError(error: unknown): error is ScheduledOccurrenceConflictError {
  return error instanceof ScheduledOccurrenceConflictError ||
    (error instanceof Error && error.name === "ScheduledOccurrenceConflictError");
}

/**
 * The stable code of a Workspace secret failure during admission: the saved
 * secrets exceed a limit, or they could not be read or locked. Null for any
 * other error.
 */
function workspaceSecretAdmissionCode(error: unknown): "workspace_secret_limit" | "workspace_secret_unavailable" | null {
  if (!(error instanceof WorkspaceSecretError || (error instanceof Error && error.name === "WorkspaceSecretError"))) return null;
  return (error as WorkspaceSecretError).code === "workspace_secret_limit" ? "workspace_secret_limit" : "workspace_secret_unavailable";
}

async function acceptedRuntimeBinding(
  deps: RunHandlerDeps,
  runId: string,
  searchOptionIds: readonly string[] = []
): Promise<{
  adapter: ProviderAdapter;
  searchRuntimes: Record<string, ProviderRuntimeBinding>;
} | null> {
  return runWithContext({ run_id: runId }, async () => {
    try {
      if (!deps.providerRuntime) {
        throw new Error("provider_runtime_not_configured");
      }

      const answer = await deps.providerRuntime.resolve(runId, "answer");
      const searchRuntimes: Record<string, ProviderRuntimeBinding> = {};
      for (const optionId of searchOptionIds) {
        try {
          const runtime = await deps.providerRuntime.resolve(runId, "search", `search:${optionId}`);
          searchRuntimes[optionId] = runtime;
        } catch (error) {
          if (!(error instanceof Error) || error.message !== "provider_run_binding_not_found") {
            throw error;
          }
        }
      }

      return { adapter: answer.adapter, searchRuntimes };
    } catch (error) {
      const failure = observedFailure(error);
      logEvent("run_execution", { error, run_id: runId, stage: "dispatch", outcome: "failed",
        code: failure.code, reason: failure.reason });
      throw error;
    }
  });
}

/**
 * The stored leaf a send's expected leaf names. The browser names the message
 * it was shown: quiet checks that end the branch read as the message before
 * them, or as no message when nothing else is on it
 * (`lib/server/chats/quietScheduledChecks.ts`). Anything else is compared as
 * is. The user's message itself still follows only what they
 * were shown (`lib/server/runs/prismaRepositoryPreparation.ts`).
 */
async function storedExpectedLeaf(
  deps: Pick<RunHandlerDeps, "repository">,
  chat: Readonly<{ activeLeafMessageId: string | null; id: string }>,
  expected: string | null
): Promise<string | null> {
  const stored = chat.activeLeafMessageId;
  if (!stored || expected === stored || !deps.repository.loadVisibleLeafMessageId) return expected;
  return await deps.repository.loadVisibleLeafMessageId(chat.id, stored) === expected ? stored : expected;
}

function expectedActiveLeafFromBody(
  body: Readonly<Record<string, unknown>> | null,
  fallback: string | null
): { ok: true; value: string | null } | { ok: false } {
  if (!body || !("expectedActiveLeafId" in body)) {
    return { ok: true, value: fallback };
  }

  if (body.expectedActiveLeafId === null) {
    return { ok: true, value: null };
  }

  return typeof body.expectedActiveLeafId === "string" && body.expectedActiveLeafId.trim()
    ? { ok: true, value: body.expectedActiveLeafId.trim() }
    : { ok: false };
}

async function activeRunConflictResponse(
  chatId: string,
  repository: RunRepository,
  userId: string,
  options: { includeStale?: boolean } = {}
): Promise<Response | null> {
  const since = options.includeStale ? new Date(0) : new Date(Date.now() - activeRunGateWindowMs);
  const activeRun = await repository.findRecentActiveRunForChat({ chatId, since, userId });

  if (!activeRun) {
    return null;
  }

  return Response.json(
    {
      error: "active_run_in_progress",
      run: {
        id: activeRun.id,
        status: activeRun.status === "preparing" ? "streaming" : activeRun.status
      }
    },
    { status: 409 }
  );
}

async function activeRunInsertConflictResponse(
  chatId: string,
  repository: RunRepository,
  userId: string
): Promise<Response> {
  return (
    (await activeRunConflictResponse(chatId, repository, userId, { includeStale: true })) ??
    Response.json({ error: "active_run_in_progress" }, { status: 409 })
  );
}

function pdfAdmissionKey(kind: "send" | "regenerate", sourceId: string, userId: string, body: Record<string, unknown> | null) {
  // Current composers send an invocation identity; explicit expected-leaf
  // clients also retain duplicate Send semantics across a lost response.
  return chatPdfFingerprint({ body, kind, sourceId, userId,
    nonce: body?.admissionId ?? (kind === "send" && body && "expectedActiveLeafId" in body ? null : randomUUID()) });
}

/** `native`: the entry facts the PDF continuation starts the answer with, such as a connector turn's (no self-service tools). */
function deferredPdfInput(prepared: ReturnType<typeof materializePreparedRunData>, admissionKey: string, sourceMessageId?: string,
  native?: AcceptedRunSnapshot["native"]) {
  return prepared.chatPdfAdmissions?.length ? {
    chatPdfAdmissions: prepared.chatPdfAdmissions,
    ...(prepared.chatPdfAdmissions.some(({ route }) => route !== "direct_pdf")
      ? { deferredPdf: { admissionKey, snapshot: { ...chatPdfRunSnapshot(prepared, sourceMessageId), ...(native && Object.keys(native).length > 0 ? { native } : {}) } } } : {})
  } : {};
}

async function admittedPdfResponse(deps: RunHandlerDeps, created: CreatedRun, userId: string): Promise<Response> {
  const run = await deps.repository.getRunOutcomeForUser(created.runId, userId);
  if (!run) return Response.json({ error: "model_run_not_found" }, { status: 404 });
  deps.chatPdf?.kick();
  deps.workspaceFollowup?.kick();
  return Response.json({ assistantMessageId: created.assistantMessageId, userMessageId: created.userMessageId,
    ...serializeRunOutcome(run) }, { status: 202, headers: { "Cache-Control": "no-store" } });
}

/** How long a Regenerate waits on the server for a Workspace held in passing, and between its attempts (operator decision 2026-12-09). */
export const REGENERATE_WORKSPACE_WAIT_MS = 15_000;
export const REGENERATE_WORKSPACE_RETRY_MS = 1_000;

/**
 * Admits a Regenerate, trying again for a short while when the chat's Workspace is only held in passing (the previous
 * answer's files still exported, its operation closing), then refusing as before. Each attempt is its own admission
 * transaction, so the wait holds no lock. A retry commits only before the wait ends (`deadlineAtMs`), no attempt starts
 * after it, and the last refusal stands; the request's end stops it too.
 */
async function admitWhileWorkspaceInPassing<T>(signal: AbortSignal, admit: (deadlineAtMs?: number) => Promise<T>): Promise<T> {
  const until = Date.now() + REGENERATE_WORKSPACE_WAIT_MS;
  let refusal: unknown;
  for (;;) {
    try {
      return await admit(refusal === undefined ? undefined : until);
    } catch (error) {
      // A retry that ran into the end of the wait committed nothing: the Workspace's last refusal is the answer.
      if (refusal !== undefined && error instanceof Error && error.name === "RunTransactionDeadlineError") throw refusal;
      const remaining = until - Date.now();
      if (!workspaceHeldInPassing(error) || remaining <= 0 || signal.aborted) throw error;
      refusal = error;
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, Math.min(REGENERATE_WORKSPACE_RETRY_MS, remaining));
        signal.addEventListener("abort", done, { once: true });
      });
      if (signal.aborted || Date.now() >= until) throw error;
    }
  }
}

export function createSendMessageHandler(deps: RunHandlerDeps) {
  return protectRunHandler("send", async function POST(
    request: Request,
    context: { params: Promise<{ chatId: string }> | { chatId: string } }
  ): Promise<Response> {
    const config = deps.getConfig?.() ?? getAuthConfig();

    if (!config.configured) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }

    const auth = await deps.resolveAuth(request);
    if (!auth) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }

    const [body, bodyError] = await readJson(request);
    if (bodyError) {
      return bodyError;
    }

    await recoverUserNativeRuns(deps.nativeEngine, deps, auth.userId);

    const params = await context.params;
    const admissionKey = pdfAdmissionKey("send", params.chatId, auth.userId, body);
    const duplicate = await deps.workspaceFollowup?.findAdmission(admissionKey, auth.userId) ??
      await deps.chatPdf?.findAdmission(admissionKey, auth.userId);
    if (duplicate) { deps.chatPdf?.kick(); deps.workspaceFollowup?.kick(); return Response.json(duplicate, { status: 202, headers: { "Cache-Control": "no-store" } }); }
    let chat = await deps.repository.findOwnedChat(params.chatId, auth.userId);
    let personalChat: Readonly<{
      defaultProviderModelId: string | null;
      folderId: string | null;
      memoryMode: "EXCLUDED" | "NORMAL" | "TEMPORARY";
    }> | null = null;
    const personalDraft = personalDraftFromBody(body);
    const personalTemporaryPayload = body?.chatMode === "TEMPORARY";
    if (
      personalDraft === "invalid" ||
      (personalDraft && (personalDraft.memoryMode === "TEMPORARY") !== personalTemporaryPayload) ||
      (personalDraft && !chat && !uuidPattern.test(params.chatId))
    ) {
      return Response.json({ error: "personal_draft_invalid" }, { status: 400 });
    }
    if (!chat && personalDraft) {
      if (!deps.repository.loadPersonalFirstSend || body?.expectedActiveLeafId !== null) {
        return Response.json({ error: "personal_draft_invalid" }, { status: 400 });
      }
      chat = await deps.repository.loadPersonalFirstSend({
        chatId: params.chatId,
        folderId: personalDraft.folderId,
        memoryMode: personalDraft.memoryMode,
        userId: auth.userId
      });
      if (chat) {
        personalChat = {
          defaultProviderModelId: chat.defaultModelId || null,
          folderId: personalDraft.folderId,
          memoryMode: personalDraft.memoryMode
        };
      }
    }
    if (!chat) {
      return Response.json({
        error: personalDraft ? "chat_not_created" : "chat_not_found"
      }, { status: 404 });
    }
    if (chat && personalDraft && !personalChat) {
      const matchingMode = personalDraft.memoryMode === "TEMPORARY"
        ? chat.memoryMode === "NORMAL" || chat.memoryMode === "TEMPORARY"
        : chat.memoryMode === personalDraft.memoryMode;
      if (chat.folderId !== personalDraft.folderId || !matchingMode) {
        return Response.json({ error: "personal_draft_conflict" }, { status: 409 });
      }
    }
    const wakeUp = deps.subagentWakeUp;
    // A wake-up turn is the server's alone: it never carries a browser's system turn.
    if (wakeUp && body?.systemTurn !== undefined) return Response.json({ error: "system_turn_invalid" }, { status: 400 });
    const continuationBody = await approvalContinuationBody(deps, body, chat.id, auth.userId);
    if (continuationBody === "invalid") return Response.json({ error: "system_turn_invalid" }, { status: 400 });
    if (continuationBody === "unavailable") {
      return Response.json({ error: MCP_APPROVAL_CONTINUATION_UNAVAILABLE }, { status: 409 });
    }
    // A Sign in again request is the web owner's own: a connector or a scheduled send never carries one.
    const signInBody = browserSignInBody(body);
    if (signInBody === "invalid" || (signInBody && (deps.connectorTurn || deps.scheduledOccurrence))) {
      return Response.json({ error: "system_turn_invalid" }, { status: 400 });
    }
    const sendBody = wakeUp ? { ...body, content: { blocks: [{ text: wakeUp.text, type: "text" }] } }
      : continuationBody?.body ?? signInBody?.body ?? body;

    // One active run per thread of the chat: background sub-agents run beside the main agent's answer and never hold
    // off the user's next message (`findRecentActiveRunForChat` reads only the main agent's runs).
    const activeRun = await deps.repository.findRecentActiveRunForChat({
      chatId: chat.id, since: new Date(Date.now() - activeRunGateWindowMs), userId: auth.userId
    });
    // A scheduled send never waits behind a retiring Workspace run: the chat counts as busy.
    const followsUp = Boolean(deps.workspaceFollowup) && !deps.scheduledOccurrence;
    const predecessorRunId = followsUp && activeRun?.answerComplete &&
      !activeRun.workspaceWaitPending && activeRun.assistantMessageId === chat.activeLeafMessageId ? activeRun.id : null;
    if (activeRun && !predecessorRunId) {
      return Response.json({ error: "active_run_in_progress", run: {
        id: activeRun.id, status: activeRun.status === "preparing"
          ? activeRun.workspaceWaitPending ? "queued" : "streaming" : activeRun.status
      } }, { status: 409 });
    }

    const requestedActiveLeaf = expectedActiveLeafFromBody(body, chat.activeLeafMessageId);
    if (!requestedActiveLeaf.ok) {
      return Response.json({ error: "expected_active_leaf_invalid" }, { status: 400 });
    }
    const expectedActiveLeafId = await storedExpectedLeaf(deps, chat, requestedActiveLeaf.value);
    // Budgets bind every run; message windows count only the user's own messages, never a Discord turn's
    // (its limits are per Discord author and thread, D-12e).
    const messageLimits = connectorTurnRules(deps.connectorTurn)?.messageLimits ?? true;
    const usageRefusal = await usageLimitRefusal(deps, {
      interactive: !deps.scheduledOccurrence && !wakeUp && messageLimits, stage: "send", userId: auth.userId
    });
    if (usageRefusal) return usageRefusal;
    const scopeFingerprint = chatPdfFingerprint({ chatId: chat.id, memoryMode: chat.memoryMode ?? null });
    const preparation = await prepareRun(deps, {
      body: sendBody,
      // Neither a connector turn nor a wake-up turn is the owner's own web message, so neither takes a computer (D-07).
      ...(deps.connectorTurn ? { origin: deps.connectorTurn } : wakeUp ? { origin: "wake_up" as const } : {}),
      serverAuthoredInput: Boolean(continuationBody) || Boolean(signInBody) || Boolean(wakeUp),
      ...(continuationBody ? { systemTurnKind: MCP_APPROVAL_CONTINUATION_KIND }
        : signInBody ? { systemTurnKind: BROWSER_SIGN_IN_TURN_KIND }
          : wakeUp ? { systemTurnKind: SUBAGENT_CALLBACK_TURN_KIND } : {}),
      ...(continuationBody && body?.systemTurn && typeof body.systemTurn === "object" &&
        typeof (body.systemTurn as Record<string, unknown>).approvalId === "string"
        ? { mcpApprovalId: (body.systemTurn as { approvalId: string }).approvalId } : {}),
      skillCatalogDecision: {
        operationKey: admissionKey,
        authorizeScope: async () => {
          const currentAuth = await deps.resolveAuth(request);
          if (currentAuth?.userId !== auth.userId) throw new SkillCatalogAuthorityChangedError();
          const current = personalChat && personalDraft
            ? await deps.repository.loadPersonalFirstSend?.({ chatId: params.chatId,
                folderId: personalDraft.folderId, memoryMode: personalDraft.memoryMode, userId: auth.userId })
            : await deps.repository.findOwnedChat(params.chatId, auth.userId);
          if (!current || current.activeLeafMessageId !== expectedActiveLeafId ||
            chatPdfFingerprint({ chatId: current.id, memoryMode: current.memoryMode ?? null }) !== scopeFingerprint) {
            throw new SkillCatalogAuthorityChangedError();
          }
        }
      },
      signal: request.signal,
      source: {
        chat: {
          ...chat,
          activeLeafMessageId: expectedActiveLeafId
        },
        ...(continuationBody ? { approvalContinuation: { computer: continuationBody.computer,
          userRequest: continuationBody.userRequest } } : {}),
        ...(personalChat ? { draftPersonalChat: true } : {}),
        kind: "send",
        ...(deps.scheduledOccurrence ? { scheduledOccurrence: deps.scheduledOccurrence } : {})
      },
      userId: auth.userId
    });
    if (!preparation.ok) {
      return runPreparationFailureResponse(preparation);
    }

    const preparedData = materializePreparedRunData(preparation.prepared);
    const engineRefusal = engineAdmissionRefusal(preparedData);
    if (engineRefusal) return Response.json({ error: engineRefusal.code }, { status: engineRefusal.status });
    const researchRefusal = deepResearchAdmissionResponse(deps, preparedData.normalizedRequest);
    if (researchRefusal) return researchRefusal;
    const systemTurn = continuationBody && body?.systemTurn && typeof body.systemTurn === "object"
      ? body.systemTurn as Record<string, unknown> : null;
    const approvalId = typeof systemTurn?.approvalId === "string" ? systemTurn.approvalId : undefined;
    // A send behind the previous answer's Workspace hand-off waits for it, keeping the entry facts its execution needs
    // when the follow-up starts it, among them that a turn that is not the user's own request takes no self-service tools.
    const { userRequest } = preparation.provenance;
    const nativeEntry = { ...(approvalId ? { approvalId } : {}), ...(deps.connectorTurn ? { connectorTurn: deps.connectorTurn } : {}),
      ...(userRequest ? {} : { userRequest: false as const }) };
    const followupSnapshot = () => ({ ...acceptedRunSnapshot(preparedData), native: nativeEntry });
    // With no answer running, the previous answer may still hand its Workspace over (its files exported, its operation
    // closing): admission then keeps the message waiting for it instead of refusing it (operator decision 2026-12-09).
    // A wake-up is left out: refused, it keeps its callbacks for the next attempt, which a run that waits and times out
    // would have claimed (`lib/server/runs/subagentBackground/store.ts`).
    const waitsBehind = predecessorRunId ??
      (followsUp && !activeRun && !wakeUp && preparedData.workspaceAdmissionPlan ? WORKSPACE_FOLLOWUP_PREVIOUS_RUN : null);
    let created: CreatedRun;
    try {
      created = await deps.repository.createRun({
        ...(waitsBehind ? { workspaceFollowup: {
          admissionKey, predecessorRunId: waitsBehind, snapshot: followupSnapshot()
        } } : {}),
        ...deferredPdfInput(preparedData, admissionKey, undefined, nativeEntry),
        ...(preparedData.assistant ? { assistant: preparedData.assistant } : {}),
        ...(preparedData.chatAssistant ? { chatAssistant: preparedData.chatAssistant } : {}),
        ...(preparedData.chatComputer !== undefined ? { chatComputer: preparedData.chatComputer } : {}),
        chatId: preparedData.normalizedRequest.chatId,
        content: preparedData.normalizedRequest.content,
        ...(preparedData.defaults
          ? {
              defaults: {
                ...preparedData.defaults,
                controlDefaults: { ...preparedData.defaults.controlDefaults }
              }
            }
          : {}),
        expectedActiveLeafId: preparedData.expectedActiveLeafId,
        ...(preparedData.initialChatMode
          ? { initialChatMode: preparedData.initialChatMode }
          : {}),
        ...(preparedData.preparedChatMode ? { preparedChatMode: preparedData.preparedChatMode } : {}),
        ...(preparedData.mcpBindings ? { mcpBindings: preparedData.mcpBindings } : {}),
        ...(preparedData.skillBindings ? { skillBindings: preparedData.skillBindings } : {}),
        ...(preparedData.workspaceAdmissionPlan
          ? { workspaceAdmissionPlan: preparedData.workspaceAdmissionPlan }
          : {}),
        workspaceEnabled: preparedData.normalizedRequest.workspace?.enabled === true,
        ...workspaceNotRequestedReason(sendBody, preparedData.normalizedRequest.workspace?.enabled === true),
        providerAdmissionPlan: preparedData.providerAdmissionPlan,
        modelId: preparedData.normalizedRequest.modelId,
        normalizedRequest: preparedData.normalizedRequest,
        ...(personalChat ? { personalChat } : {}),
        ...(preparedData.followupAdmission ? { followupAdmission: preparedData.followupAdmission } : {}),
        provider: preparedData.normalizedRequest.provider,
        providerRequestPreview: preparedData.providerRequestPreview,
        ...(deps.scheduledOccurrence ? {
          scheduledOccurrence: deps.scheduledOccurrence,
          ...(preparedData.scheduledUnavailableSources ? { scheduledUnavailableSources: preparedData.scheduledUnavailableSources } : {})
        } : {}),
        signal: request.signal,
        ...(continuationBody ? { systemTurnKind: MCP_APPROVAL_CONTINUATION_KIND } : {}),
        ...(signInBody ? { systemTurnKind: BROWSER_SIGN_IN_TURN_KIND } : {}),
        ...(wakeUp ? { subagentCallbackClaim: { turns: wakeUp.turns }, systemTurnKind: SUBAGENT_CALLBACK_TURN_KIND } : {}),
        ...(messageLimits ? {} : { messageLimitExempt: true as const }),
        userId: auth.userId
      });
    } catch (error) {
      const duplicate = await deps.workspaceFollowup?.findAdmission(admissionKey, auth.userId) ??
        await deps.chatPdf?.findAdmission(admissionKey, auth.userId);
      if (duplicate) { deps.chatPdf?.kick(); deps.workspaceFollowup?.kick(); return Response.json(duplicate, { status: 202, headers: { "Cache-Control": "no-store" } }); }
      if (isScheduledOccurrenceConflictError(error)) {
        return Response.json({ error: "scheduled_task_occurrence_unavailable" }, { status: 409 });
      }
      if (error instanceof WorkspaceFollowupError) return Response.json({ error: error.code }, { status: 409 });
      if (error instanceof InstructionPresetError) return Response.json({ error: error.code }, { status: 409 });
      if ((error instanceof ChatPdfPreparationError || isChatPdfPolicyUnavailableError(error))) return Response.json({ error: error.code }, { status: 409 });
      if (error instanceof SubagentCallbackClaimConflictError) return Response.json({ error: "subagent_callback_claimed" }, { status: 409 });
      if (isActiveRunConflictError(error)) {
        return activeRunInsertConflictResponse(chat.id, deps.repository, auth.userId);
      }

      if (isActiveLeafConflictError(error)) {
        return Response.json({ error: "active_leaf_changed" }, { status: 409 });
      }

      if (isAttachmentLinkConflictError(error)) {
        return Response.json({ error: "attachment_not_available" }, { status: 409 });
      }

      if (error instanceof McpToolAccessDeniedError) {
        return Response.json({ error: error.code }, { status: 409 });
      }

      if (isMcpRunPlanConflictError(error)) {
        return Response.json({ error: "mcp_not_ready" }, { status: 409 });
      }

      if (isProviderAdmissionConflictError(error)) {
        return Response.json({ error: "provider_admission_changed" }, { status: 409 });
      }

      if (isAssistantRunConflictError(error)) {
        return Response.json({ error: "assistant_not_available" }, { status: 409 });
      }

      if (isSkillRunConflictError(error)) {
        return Response.json({ error: "skill_not_available" }, { status: 409 });
      }

      const admissionConflict = runAdmissionConflictCode(error);
      if (admissionConflict) return Response.json({ error: admissionConflict }, { status: 409 });

      if (isWorkspaceRunConflictError(error)) {
        logEvent("run_http_failed", { stage: "send", code: error.code, cause: error.reason, httpStatus: 409 });
        return Response.json({ error: error.code }, { status: 409 });
      }

      // Saved secrets are frozen at admission: a limit stays until the owner
      // removes secrets, while unreadable storage may recover.
      const secretCode = workspaceSecretAdmissionCode(error);
      if (secretCode) {
        return Response.json({ error: secretCode }, { status: secretCode === "workspace_secret_limit" ? 409 : 503 });
      }

      throw error;
    }
    // Callbacks of sub-agents that ended while no answer ran go into this one (coalesced, after it starts).
    signalSubagentCallbackFlush(created.runId);
    if (created.deferredPdf || created.deferredWorkspace) return admittedPdfResponse(deps, created, auth.userId);
    const runtime = await acceptedRuntimeBinding(
      deps,
      created.runId,
      preparedData.normalizedRequest.searchPlan.options.map((option) => option.optionId)
    );
    return nativeRunResponse(deps.nativeEngine, {
      adapter: runtime?.adapter ?? preparation.adapter,
      ...(approvalId ? { approvalId } : {}),
      ...(deps.chatTitleGenerator ? { chatTitleGenerator: deps.chatTitleGenerator } : {}),
      created, prepared: preparedData, repository: deps.repository,
      ...(deps.scheduledOccurrence ? { scheduled: true } : {}),
      ...(deps.connectorTurn ? { connectorTurn: deps.connectorTurn } : {}),
      ...(runtime?.searchRuntimes ? { searchRuntimes: runtime.searchRuntimes } : {}),
      services: nativeRunServices(deps), userId: auth.userId, userRequest,
      ...(deps.workspaceCoordinator ? { workspace: deps.workspaceCoordinator } : {})
    });
  });
}

export function createRegenerateModelRunHandler(deps: RunHandlerDeps) {
  return protectRunHandler("regenerate", async function POST(
    request: Request,
    context: { params: Promise<{ messageId: string }> | { messageId: string } }
  ): Promise<Response> {
    const config = deps.getConfig?.() ?? getAuthConfig();

    if (!config.configured) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }

    const auth = await deps.resolveAuth(request);
    if (!auth) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }

    const [body, bodyError] = await readJson(request);
    if (bodyError) {
      return bodyError;
    }

    // A Discord answer is never regenerated: a new Discord message is a new turn, admitted only through the send.
    if (deps.connectorTurn === "discord") return Response.json({ error: DISCORD_RUN_REFUSALS.regenerate }, { status: 409 });

    await recoverUserNativeRuns(deps.nativeEngine, deps, auth.userId);

    const params = await context.params;
    const admissionKey = pdfAdmissionKey("regenerate", params.messageId, auth.userId, body);
    const duplicate = await deps.chatPdf?.findAdmission(admissionKey, auth.userId);
    if (duplicate) { deps.chatPdf?.kick(); return Response.json(duplicate, { status: 202, headers: { "Cache-Control": "no-store" } }); }
    const source = await deps.repository.findRegenerationSource(params.messageId, auth.userId);
    if (!source) {
      return Response.json({ error: "message_not_found_or_not_regeneratable" }, { status: 404 });
    }
    // A message sent with Deep research is never answered again from scratch (operator decision 2026-11-06): that is half an hour or
    // more of research, which nobody expects of one click. Its failed answer offers Continue, and an edit starts a new research on purpose,
    // so only a view without the answer's research mark (a tab opened before the release) still asks. An edited message's first run comes
    // through here too, but that message has no run yet. The server's turn after an Allow in a research is refused the same way, since
    // answering it again would run that turn as an ordinary message. A Continue's message is not refused: its regenerate is a Continue
    // again, which picks up what the research it continues recorded, under the same authority (`RunResearch.authorized`).
    if (source.deepResearch === true || source.researchApproval === true) {
      return Response.json({ error: DEEP_RESEARCH_REGENERATE_REFUSAL.code, message: DEEP_RESEARCH_REGENERATE_REFUSAL.message }, { status: 409 });
    }

    const activeRunResponse = await activeRunConflictResponse(source.chat.id, deps.repository, auth.userId);
    if (activeRunResponse) {
      return activeRunResponse;
    }
    // Every regeneration, edit and document retry is a new interactive run.
    const usageRefusal = await usageLimitRefusal(deps, { interactive: true, stage: "regenerate", userId: auth.userId });
    if (usageRefusal) return usageRefusal;

    const retry = body?.retryPdfPreparation === true && source.assistantMessage
      ? await deps.chatPdf?.loadRetry?.({ assistantMessageId: source.assistantMessage.id,
          chatId: source.chat.id, userId: auth.userId, userMessageId: source.userMessage.id })
      : null;
    if (body?.retryPdfPreparation === true && !retry) {
      return Response.json({ error: "pdf_preparation_unavailable" }, { status: 409 });
    }
    if (retry) {
      if (body?.artifactIntent !== undefined && body.artifactIntent !== retry.prepared.normalizedRequest.artifactIntent) return Response.json({ error: "artifact_intent_unavailable" }, { status: 409 });
      // A document retry runs its frozen preparation, Deep research or not: a request for the other is never quietly dropped.
      if (body?.[DEEP_RESEARCH_SEND_FIELD] !== undefined && retry.prepared.normalizedRequest.deepResearch !== true) {
        return Response.json({ error: DEEP_RESEARCH_REFUSALS.unavailable }, { status: 409 });
      }
      const artifactEdit = retry.prepared.normalizedRequest.artifactEdit;
      const requestedEdit = body?.artifactEdit === undefined ? undefined : decodeArtifactEdit(body.artifactEdit);
      if (requestedEdit && (!artifactEdit || requestedEdit.artifactId !== artifactEdit.artifactId || requestedEdit.versionId !== artifactEdit.versionId)) {
        return Response.json({ error: "artifact_edit_unavailable" }, { status: 409 });
      }
      if (artifactEdit) {
        const target = await deps.artifacts?.validateEditTarget({ ...artifactEdit, chatId: source.chat.id, ownerUserId: auth.userId });
        if (!target?.ok) return Response.json({ error: target?.code ?? "artifact_edit_unavailable" }, { status: 409 });
      }
    }
    const scopeFingerprint = chatPdfFingerprint({ chatId: source.chat.id,
      memoryMode: source.chat.memoryMode ?? null, userMessage: source.userMessage });
    // A document retry answers the same message again, so it has that message's provenance.
    const preparation = retry ? await preparePdfRetry(deps, { ...retry, signal: request.signal,
      provenance: turnProvenance({ ...(deps.connectorTurn ? { origin: deps.connectorTurn } : {}),
        source: { kind: "regenerate", source } }),
      userId: auth.userId, userMessageId: source.userMessage.id }) : await prepareRun(deps, {
      body,
      skillCatalogDecision: {
        operationKey: admissionKey,
        authorizeScope: async () => {
          const currentAuth = await deps.resolveAuth(request);
          if (currentAuth?.userId !== auth.userId) throw new SkillCatalogAuthorityChangedError();
          const current = await deps.repository.findRegenerationSource(params.messageId, auth.userId);
          if (!current || chatPdfFingerprint({ chatId: current.chat.id,
            memoryMode: current.chat.memoryMode ?? null, userMessage: current.userMessage }) !== scopeFingerprint) {
            throw new SkillCatalogAuthorityChangedError();
          }
        }
      },
      ...(deps.connectorTurn ? { origin: deps.connectorTurn } : {}),
      signal: request.signal,
      source: {
        kind: "regenerate",
        source
      },
      userId: auth.userId
    });
    if (!preparation.ok) {
      return runPreparationFailureResponse(preparation);
    }

    const preparedData = materializePreparedRunData(preparation.prepared);
    // A PDF retry reuses its frozen preparation: it rechecks that the chat is
    // still bound to the same Assistant but never replays the override change.
    const chatAssistant = preparedData.chatAssistant && retry
      ? { assistantId: preparedData.chatAssistant.assistantId, bind: false, overridesPatch: {} }
      : preparedData.chatAssistant;
    // A document retry runs its frozen preparation again, so the model it froze must still be one the agent can run.
    const engineRefusal = engineAdmissionRefusal(preparedData);
    if (engineRefusal) return Response.json({ error: engineRefusal.code }, { status: engineRefusal.status });
    const researchRefusal = deepResearchAdmissionResponse(deps, preparedData.normalizedRequest);
    if (researchRefusal) return researchRefusal;
    let created: CreatedRun;
    try {
      created = await admitWhileWorkspaceInPassing(request.signal, (deadlineAtMs) => deps.repository.createRegenerationRun({
        ...(deadlineAtMs === undefined ? {} : { deadlineAtMs }),
        ...deferredPdfInput(preparedData, admissionKey, source.assistantMessage?.id, {
          ...(deps.connectorTurn ? { connectorTurn: deps.connectorTurn } : {}),
          ...(preparation.provenance.userRequest ? {} : { userRequest: false as const }) }),
        ...(preparedData.assistant ? { assistant: preparedData.assistant } : {}),
        ...(chatAssistant ? { chatAssistant } : {}),
        // A document retry reuses its frozen preparation and changes no choice again.
        ...(preparedData.chatComputer !== undefined && !retry ? { chatComputer: preparedData.chatComputer } : {}),
        chatId: preparedData.normalizedRequest.chatId,
        ...(preparedData.defaults
          ? {
              defaults: {
                ...preparedData.defaults,
                controlDefaults: { ...preparedData.defaults.controlDefaults }
              }
            }
          : {}),
        ...(preparedData.preparedChatMode ? { preparedChatMode: preparedData.preparedChatMode } : {}),
        ...(preparedData.mcpBindings ? { mcpBindings: preparedData.mcpBindings } : {}),
        ...(preparedData.skillBindings ? { skillBindings: preparedData.skillBindings } : {}),
        ...(preparedData.workspaceAdmissionPlan
          ? { workspaceAdmissionPlan: preparedData.workspaceAdmissionPlan }
          : {}),
        workspaceEnabled: preparedData.normalizedRequest.workspace?.enabled === true,
        ...workspaceNotRequestedReason(body, preparedData.normalizedRequest.workspace?.enabled === true),
        providerAdmissionPlan: preparedData.providerAdmissionPlan,
        modelId: preparedData.normalizedRequest.modelId,
        normalizedRequest: preparedData.normalizedRequest,
        preSendAssistantMessageId: source.assistantMessage?.id ?? null,
        ...(preparedData.followupAdmission ? { followupAdmission: preparedData.followupAdmission } : {}),
        provider: preparedData.normalizedRequest.provider,
        providerRequestPreview: preparedData.providerRequestPreview,
        signal: request.signal,
        userId: auth.userId,
        userMessageId: source.userMessage.id
      }));
    } catch (error) {
      const duplicate = await deps.chatPdf?.findAdmission(admissionKey, auth.userId);
      if (duplicate) { deps.chatPdf?.kick(); return Response.json(duplicate, { status: 202, headers: { "Cache-Control": "no-store" } }); }
      if (error instanceof InstructionPresetError) return Response.json({ error: error.code }, { status: 409 });
      if ((error instanceof ChatPdfPreparationError || isChatPdfPolicyUnavailableError(error))) return Response.json({ error: error.code }, { status: 409 });
      if (isActiveRunConflictError(error)) {
        return activeRunInsertConflictResponse(source.chat.id, deps.repository, auth.userId);
      }

      if (isActiveLeafConflictError(error)) {
        return Response.json({ error: "active_leaf_changed" }, { status: 409 });
      }

      if (error instanceof McpToolAccessDeniedError) {
        return Response.json({ error: error.code }, { status: 409 });
      }

      if (isMcpRunPlanConflictError(error)) {
        return Response.json({ error: "mcp_not_ready" }, { status: 409 });
      }

      if (isProviderAdmissionConflictError(error)) {
        return Response.json({ error: "provider_admission_changed" }, { status: 409 });
      }

      if (isAssistantRunConflictError(error)) {
        return Response.json({ error: "assistant_not_available" }, { status: 409 });
      }

      if (isSkillRunConflictError(error)) {
        return Response.json({ error: "skill_not_available" }, { status: 409 });
      }

      const admissionConflict = runAdmissionConflictCode(error);
      if (admissionConflict) return Response.json({ error: admissionConflict }, { status: 409 });

      if (isWorkspaceRunConflictError(error)) {
        logEvent("run_http_failed", { stage: "regenerate", code: error.code, cause: error.reason, httpStatus: 409 });
        return Response.json({ error: error.code }, { status: 409 });
      }

      const secretCode = workspaceSecretAdmissionCode(error);
      if (secretCode) {
        return Response.json({ error: secretCode }, { status: secretCode === "workspace_secret_limit" ? 409 : 503 });
      }

      throw error;
    }
    if (created.deferredPdf) return admittedPdfResponse(deps, created, auth.userId);
    const runtime = await acceptedRuntimeBinding(
      deps,
      created.runId,
      preparedData.normalizedRequest.searchPlan.options.map((option) => option.optionId)
    );
    return nativeRunResponse(deps.nativeEngine, {
      adapter: runtime?.adapter ?? preparation.adapter,
      ...(deps.chatTitleGenerator ? { chatTitleGenerator: deps.chatTitleGenerator } : {}),
      created, prepared: preparedData, repository: deps.repository,
      ...(runtime?.searchRuntimes ? { searchRuntimes: runtime.searchRuntimes } : {}),
      services: nativeRunServices(deps), userId: auth.userId, userRequest: preparation.provenance.userRequest,
      ...(deps.workspaceCoordinator ? { workspace: deps.workspaceCoordinator } : {})
    });
  });
}

export function createGetModelRunHandler(
  deps: Pick<RunHandlerDeps, "getConfig" | "repository" | "resolveAuth">
) {
  return async function GET(
    request: Request,
    context: { params: Promise<{ runId: string }> | { runId: string } }
  ): Promise<Response> {
    const config = deps.getConfig?.() ?? getAuthConfig();
    if (!config.configured) {
      return modelRunErrorJson({ error: "unauthorized" }, { status: 401 });
    }

    const auth = await deps.resolveAuth(request);
    if (!auth) {
      return modelRunErrorJson({ error: "unauthorized" }, { status: 401 });
    }

    const params = await context.params;
    const run = await deps.repository.getRunOutcomeForUser(params.runId, auth.userId);

    if (!run) {
      return modelRunErrorJson({ error: "model_run_not_found" }, { status: 404 });
    }

    return modelRunJson(serializeRunOutcome(run));
  };
}

export function createCancelModelRunHandler(deps: Omit<RunHandlerDeps, "nativeEngine" | "usageLimits">) {
  return protectRunHandler("cancel", async function POST(
    request: Request,
    context: { params: Promise<{ runId: string }> | { runId: string } }
  ): Promise<Response> {
    const config = deps.getConfig?.() ?? getAuthConfig();
    if (!config.configured) {
      logStopAdmission({ outcome: "unauthorized" });
      return privateModelRunJson({ error: "unauthorized" }, { status: 401 });
    }

    const auth = await deps.resolveAuth(request);
    if (!auth) {
      logStopAdmission({ outcome: "unauthorized" });
      return privateModelRunJson({ error: "unauthorized" }, { status: 401 });
    }

    const params = await context.params;
    let cancellation: Awaited<ReturnType<RunRepository["cancelRun"]>>;
    let cancelTiming: DbTransactionTiming | undefined;
    try {
      ({ value: cancellation, timing: cancelTiming } = await settleRunWrite(() => deps.repository.cancelRun({
        payload: {
          code: "model_run_cancelled",
          message: "Model run cancelled"
        },
        runId: params.runId,
        userId: auth.userId
      })));
    } catch (error) {
      logStopAdmission({ outcome: "failed", prisma_code: runDatabaseFailureCode(error) });
      throw error;
    }

    if (cancellation.kind === "not_found") {
      logStopAdmission({ outcome: "not_found" });
      return privateModelRunJson({ error: "model_run_not_found" }, { status: 404 });
    }

    if (cancellation.kind === "current") {
      logStopAdmission({ run_id: cancellation.run.id, outcome: "not_cancelable" });
      return privateModelRunJson(
        {
          error: "model_run_not_cancelable",
          run: {
            id: cancellation.run.id,
            status: cancellation.run.status
          }
        } satisfies CancelModelRunNotCancelableResponse,
        { status: 409 }
      );
    }

    const run = cancellation.run;
    logStopAdmission({ run_id: run.id, outcome: "accepted" });
    return runWithContext({ run_id: run.id }, async () => {
      logRunPersistence(run.id, "cancel", "confirmed", undefined, cancelTiming);
      await settleCancelledRun(deps, run, auth.userId);
      return privateModelRunJson({
        run: {
          id: run.id,
          status: "cancelled"
        }
      } satisfies CancelModelRunSuccessResponse);
    });
  });
}

type RunStopDeps = Pick<RunHandlerDeps, "providerRuntime" | "providers" | "repository" | "workspaceCoordinator">;
type CancelledRun = Extract<Awaited<ReturnType<RunRepository["cancelRun"]>>, { kind: "cancelled" }>["run"];

/**
 * The rest of Stop once the durable cancellation won: the run executing in
 * this process is aborted and its terminal handling awaited, or a Workspace
 * reservation no executor owns is released; then the provider is asked to
 * cancel its response.
 */
async function settleCancelledRun(deps: RunStopDeps, run: CancelledRun, userId: string): Promise<void> {
  const aborted = activeRunControllerRegistry.abort(run.id);
  const settled = aborted ? activeRunControllerRegistry.settled(run.id) : null;
  if (settled) {
    // Stop means the run's terminal handling (tool cancellation, Workspace
    // quiescence and session settlement) is done before the client re-reads
    // the chat; the wait is bounded so a wedged executor cannot hang Stop.
    await Promise.race([
      settled,
      new Promise<void>((resolve) => setTimeout(resolve, 20_000).unref?.())
    ]);
  } else if (deps.workspaceCoordinator) {
    // PDF preparation may own a controller without an answer settlement
    // promise. Release its Workspace reservation here as well as orphaned work.
    await deps.workspaceCoordinator.settle({
      outcome: "cancelled",
      runId: run.id,
      userId
    }).catch(() => undefined);
  }

  if (run.providerResponseId) {
    try {
      const adapter = deps.providerRuntime
        ? (await deps.providerRuntime.resolve(run.id, "answer")).adapter
        : deps.providers[run.provider];
      if (adapter?.cancel) {
        await adapter.cancel(run.providerResponseId);
      }
    } catch {
      // Durable local cancellation already won; provider cancellation is best effort.
    }
  }
}

/**
 * Stops a run through the Stop path with a server-chosen terminal cause that
 * the run keeps (a scheduled run's deadline records `run_deadline`, not
 * `model_run_cancelled`). Only an active run is stopped; a settled or
 * missing one is left as it is.
 */
export async function stopModelRun(
  deps: RunStopDeps,
  input: Readonly<{ payload: Readonly<{ code: string; message: string }>; runId: string; userId: string }>
): Promise<"stopped" | "not_cancelable" | "not_found"> {
  const { value: cancellation, timing } = await settleRunWrite(() => deps.repository.cancelRun({
    payload: { code: input.payload.code, message: input.payload.message }, runId: input.runId, userId: input.userId
  }));
  if (cancellation.kind === "not_found") return "not_found";
  if (cancellation.kind === "current") return "not_cancelable";
  const run = cancellation.run;
  await runWithContext({ run_id: run.id }, async () => {
    logRunPersistence(run.id, "cancel", "confirmed", undefined, timing);
    await settleCancelledRun(deps, run, input.userId);
  });
  return "stopped";
}

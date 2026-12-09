import { databaseFailureCode, databaseFailureKind, rememberDatabaseFailure } from "../observability/databaseFailure";
import { logEvent } from "../observability";
import type { DbTransactionOperation } from "../observability/events";
import { measureTransaction, transactionTimingFields, transactionTimingOf } from "../observability/transactionTiming";
import { PROXY_UNAVAILABLE_CODE, type ProxyRunPlan } from "@/lib/contracts/proxies";
import type { RunProxies } from "../proxies/runProxies";
import { workspaceRunProxies } from "./secrets/manifest";
import { WorkspaceActivityText, type WorkspaceSecretMatch } from "./activityText";
import { WorkspaceSecretOutputMask } from "./secretOutput";
import { WORKSPACE_CODE_TOKEN_ENV, WORKSPACE_CODE_UNAVAILABLE_ENV } from "./codeMcp";
import { workspaceBrowserEnvironment } from "./browserBinding";
import { WORKSPACE_RESERVED_ENV_PREFIX, isReservedWorkspaceEnvName } from "@/lib/contracts/workspaceSecrets";
import { createPrismaWorkspaceCodeGrantRepository, type WorkspaceCodeGrantIssue, type WorkspaceCodeInvocationKind,
  type WorkspaceCodeRunIdentity } from "./codeMcpStore";
import { workspaceCodeCallActivity, workspaceCodeCallSummaryLine, type WorkspaceCodeCallSummary } from "./codeMcpSummary";
import {
  inheritWorkspaceFailureCause, inheritWorkspaceResultCode, observeWorkspaceAbort, observeWorkspaceToolExecution, retainWorkspaceResultCode
} from "./toolObservability";
import { createHash, randomUUID } from "node:crypto";
import { workspaceSkillPath, type WorkspaceSkillBundles, type WorkspaceSkillPlan } from "../skills/workspaceBundles";
import { Prisma, type PrismaClient } from "@prisma/client";
import type {
  ThreadGeneratedFile,
  ThreadWorkspaceActivityEntry,
  WorkspaceOutputSkips
} from "@/lib/contracts/workspace";
import { isWorkspaceErrorCode, type WorkspaceErrorCode } from "@/lib/contracts/workspace";
import {
  isRetryableWorkspaceExportErrorCode,
  isSafeWorkspaceRelativePath,
  WORKSPACE_EXEC_SESSION_TOOL_NAMES,
  WORKSPACE_MCP_TOOL_ALLOWLIST,
  WORKSPACE_PERMANENT_EXPORT_ERROR_CODES,
  WORKSPACE_EXPORT_MAX_ATTEMPTS,
  workspaceAttachmentPath,
  workspaceMessageManifestPath,
  workspaceToolIsAllowed
} from "@/lib/domain/workspace";
import { uploadFormatForExtension, type UploadKind } from "@/lib/domain/uploadFormats";
import { hashCanonicalMcpValue } from "@/lib/server/mcp/definitions";
import type { NormalizedRunWorkspace } from "@/lib/server/providers/types";
import { workspaceAncestorMessageIds, workspaceInboxAttachmentWhere } from "./inboxSelection";
import { markChatSearchDirty } from "../chatSearch/index/dirty";
import type { ModelToolCall, RunTool, ToolExecutionResult } from "@/lib/server/tools/types";
import {
  getStoredObjectStream,
  type StorageAdapter
} from "@/lib/server/uploads/storage";
import type { WorkspaceConfig } from "./config";
import { outputIdentities, parseOutputCapture, sameOutputIdentities, type WorkspaceOutputCapture, type WorkspaceOutputIdentity } from "./outputManifest";
import {
  UNREGISTERED_WORKSPACE_COMMAND_FILTER,
  isWorkspaceSyncCleanupId,
  acknowledgeWorkspaceCommandsStopped,
  workspaceSyncCleanupId,
  type WorkspaceExecutionRecord,
  type WorkspaceExecutionRegistry
} from "./executionRegistry";
import { quiesceWorkspaceExecutions, type WorkspaceQuiescence } from "./quiescence";
import { createWorkspaceAttachmentAcquisition } from "./attachmentAcquisition";
import { workspaceOperationFailureMessage, type WorkspaceOperationFailureCode } from "@/lib/contracts/workspaceFailure";
import {
  projectWorkspaceActivity,
  workspaceActivityEvent,
  workspaceLifecycleActivity,
  type ExecOutputBuffer
} from "./activityProjection";
import type {
  WorkspaceAttachmentStream,
  WorkspaceBoundTool,
  WorkspaceBrowserLiveReply,
  WorkspaceOutputCollection,
  WorkspaceOutputStream,
  WorkspaceRuntime,
  WorkspaceToolResult
} from "./runtime";
import { WorkspaceRuntimeError } from "./runtime";
import type { BrowserLiveChannelRequest } from "./browserLive";
import type { WorkspaceOperation } from "./operationFence";
import { WORKSPACE_OPERATION_LEASE_MS, failWorkspaceExportsForLostDisk, lockWorkspaceSession, workspaceOperationWhere, workspaceRunOperationOwner } from "./sessionOperation";
import {
  acknowledgeWorkspaceRunCommandsStopped, closeWorkspaceRunOperation, currentWorkspaceAttachments, evictOtherWorkspaceAttachments,
  isWorkspaceRunOperation, recordWorkspaceAttachment, withWorkspaceSessionExclusive, WORKSPACE_ATTACHMENT_ACTIVE_RUN_STATUSES,
  workspaceActiveRunsWhere, workspaceRunAgentIds, workspaceRunHoldsOperation, type WorkspaceAttachedRun
} from "./attachments";
import type { WorkspaceDetachInput, WorkspaceDetachResult } from "../subagents/ports";
import type { WorkspaceAgent } from "../subagents/guestProtocol";
import { WorkspaceBrowserAgentIdentity } from "./browserAgentIdentity";
import { workspaceRunTools } from "./admission";
import { retryWorkspaceExportStep } from "./exportRetry";
import { decryptWorkspaceSecret, type AcceptedWorkspaceSecret } from "./secrets/store";
import { saveWorkspaceBrowserSessions, type WorkspaceBrowserSaveInput } from "./secrets/browserStore";
import { readWorkspaceBrowserCollection } from "./secrets/browserCollection";
import type { WorkspaceBrowserSaveReport } from "./secrets/browserSession";
import {
  namespacedWorkspaceToolName,
  workspaceToolNameFromNamespaced
} from "./toolCatalog";

type WorkspaceAttachmentRecord = Readonly<{
  attachmentId: string;
  byteSize: number;
  checksum: string;
  createdAt?: string;
  origin?: "USER_UPLOAD" | "WORKSPACE_OUTPUT" | "IMAGE_OUTPUT";
  fileName: string;
  kind: "document" | "file" | "image" | "pdf";
  messageId: string;
  mimeType: string;
  storageKey: string;
}>;

export type WorkspaceRunProxyPlan = Readonly<{ generation: number; plan: ProxyRunPlan | null }>;

/** Nesting is one level, so a chain of parents is short; the bound only keeps a damaged chain from looping. */
const PROXY_PLAN_ADMISSION_MAX_HOPS = 8;

/**
 * A run's frozen proxies and the generation that orders them against other runs of the VM: when the plan was frozen, not
 * when this row was made. A background sub-agent's run is created later, with its parent's request copied, so its own
 * `createdAt` would pass off an old plan as new; its generation is the admission of the main run at the top of its chain.
 * The database's clock on one host orders admissions across app restarts and VM stops, and two in one millisecond are
 * equal, which only lets the later install stand.
 */
export async function workspaceRunProxyPlan(db: Readonly<{ modelRun: Readonly<{ findUnique: (args: never) => Promise<unknown> }> }>, runId: string): Promise<WorkspaceRunProxyPlan | null> {
  type Row = { createdAt: Date; normalizedRequest?: unknown; subagentTurn: { parentRunId: string } | null };
  const read = (id: string, select: Record<string, unknown>) => db.modelRun.findUnique({ select, where: { id } } as never) as Promise<Row | null>;
  const parentage = { createdAt: true, subagentTurn: { select: { parentRunId: true } } };
  const accepted = await read(runId, { ...parentage, normalizedRequest: true });
  if (!accepted) return null;
  let admission: Row = accepted;
  for (let hop = 0; admission.subagentTurn && hop < PROXY_PLAN_ADMISSION_MAX_HOPS; hop += 1) {
    const parent = await read(admission.subagentTurn.parentRunId, parentage);
    if (!parent) break;
    admission = parent;
  }
  const plan = (accepted.normalizedRequest as { proxies?: ProxyRunPlan } | null)?.proxies;
  return { generation: admission.createdAt.getTime(), plan: plan && Array.isArray(plan.entries) ? plan : null };
}

export type WorkspaceExecutionBinding = Readonly<{
  assistantMessageId: string;
  chatId: string;
  guestUsed: boolean;
  imageRef: string;
  internetEnabled: boolean;
  mcpVersion: string;
  outputDirectory: string;
  operationOwner: string | null;
  operationGeneration: number;
  /**
   * The run is attached under the session's current run operation (`attachments.ts`), which several runs of the
   * chat share. Absent (test fixtures): the run owns the operation when the owner names it.
   */
  operationAttached?: boolean;
  /** A background sub-agent run's thread: it shares the session, has no output obligations and no answer. */
  subagentThreadId?: string | null;
  /** That thread's name, for the agent identity its commands carry. */
  subagentName?: string | null;
  /** The user message the run answers; a sub-agent run's inputs come from its ancestry. */
  userMessageId?: string;
  policyRevision: number;
  runId: string;
  runtimeSandboxId: string | null;
  runtimeVersion: string;
  sandboxName: string;
  /** The run belongs to a scheduled task (its schedule or Run now); absent means interactive. */
  scheduled?: boolean;
  sessionId: string;
  sessionErrorCode: string | null;
  sessionState: string;
  toolCatalogHash: string;
  toolDefinitions: readonly WorkspaceBoundTool[];
  userId: string;
}>;

/** The agent a run's own commands run for: its background sub-agent thread, or the main agent. */
function runAgent(binding: WorkspaceExecutionBinding): WorkspaceAgent {
  return binding.subagentThreadId && binding.subagentName
    ? { kind: "subagent", name: binding.subagentName, threadId: binding.subagentThreadId }
    : { kind: "main" };
}

/** Whether the run holds guest authority under the binding's operation (shared by the chat's attached runs). */
function runHoldsOperation(binding: WorkspaceExecutionBinding, runId: string): boolean {
  return binding.operationAttached ?? binding.operationOwner === workspaceRunOperationOwner(runId);
}

function ownedOperation(binding: WorkspaceExecutionBinding): WorkspaceOperation {
  if (!binding.operationOwner) {
    throw new WorkspaceRuntimeError("workspace_operation_stale");
  }
  return { generation: binding.operationGeneration, owner: binding.operationOwner };
}

/** Authority returned only by the exact disk-loss transaction. */
class WorkspaceConfirmedSessionLoss extends WorkspaceRuntimeError {
  constructor(readonly operation: WorkspaceOperation) {
    super("workspace_session_lost");
  }
}

/** The runtime's ensure, which looks the sandbox up by its name, found none. */
class WorkspaceSandboxMissing extends WorkspaceRuntimeError {
  constructor() {
    super("workspace_session_lost");
  }
}

/** Content-free names of the export steps, in order. */
type WorkspaceExportStep = "claim" | "initialize" | "quiesce" | "resume" | "collect" | "seal" | "publish";

/**
 * An export meets an unproven loss (a runner without the session in its
 * cache, or a lookup right after the export's own stop) at most once: after
 * this pause it initializes once more within the same lease.
 */
const WORKSPACE_EXPORT_LOSS_RETRY_DELAY_MS = 1_000;

function exportRetryDelay(signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, WORKSPACE_EXPORT_LOSS_RETRY_DELAY_MS);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

/**
 * Result of one atomic export claim. Exactly one worker owns an `EXPORTING`
 * binding at a time through a bounded lease; `busy` means another live lease
 * exists, `complete` returns the settled files, and `failed` marks a permanent
 * error that retries must not repeat.
 */
export type WorkspaceExportClaim =
  | Readonly<{ status: "busy" }>
  | Readonly<{ operation: WorkspaceOperation; status: "claimed"; token: string }>
  | Readonly<{ status: "complete" }>
  | Readonly<{ status: "exhausted" }>
  | Readonly<{ code: string; status: "failed" }>;

/** Lease window for one export attempt; renewed before every long step. */
export const WORKSPACE_EXPORT_LEASE_MS = 120_000;
/**
 * Every export step and lease renewal waits at most this long for any one row
 * lock, then rolls its whole transaction back with 55P03, well inside its
 * explicit budget. Blocked behind a longer holder (a Memory history commit
 * holds the chat row FOR SHARE for seconds), a step thus fails classified and
 * retries within its lease instead of expiring Prisma's default 5-second
 * interactive transaction while it waits.
 */
const WORKSPACE_EXPORT_LOCK_TIMEOUT_MS = 2_000;
const WORKSPACE_EXPORT_TRANSACTION = Object.freeze({ maxWait: 2_000, timeout: 10_000 });
/** The export's timed transactions, one per repository step. */
type WorkspaceExportTransaction = Extract<DbTransactionOperation, `export_${string}`>;
export { WORKSPACE_EXPORT_MAX_ATTEMPTS } from "@/lib/domain/workspace";
/** Retry spacing also bounds repeated storage failures after a durable handoff. */
export const WORKSPACE_EXPORT_RECOVERY_GRACE_MS = 30_000;

export type WorkspaceExportRecoveryCursor = Readonly<{ runId: string; updatedAt: Date }>;

export type WorkspaceExportLease = Readonly<{
  operation: WorkspaceOperation;
  runId: string;
  runtimeSandboxId: string | null;
  sessionId: string;
  token: string;
}>;

export type WorkspaceCoordinatorRepository = Readonly<{
  /**
   * Accepted command calls, in any result state, that own no
   * registry row: the process may be running, so only a VM stop proves
   * quiescence.
   */
  unregisteredCommands(input: Readonly<{ runId: string }>): Promise<number>;
  attachments(binding: WorkspaceExecutionBinding): Promise<readonly WorkspaceAttachmentRecord[]>;
  personalSecrets(binding: WorkspaceExecutionBinding): Promise<readonly AcceptedWorkspaceSecret[]>;
  /** The proxies this run froze at admission and when that was (`workspaceRunProxyPlan`); null, it has no say over the VM's plan. */
  runProxyPlan(binding: WorkspaceExecutionBinding): Promise<WorkspaceRunProxyPlan | null>;
  /**
   * MCP from guest code. Each execution initialization rotates the run's
   * bearer (fencing the previous incarnation's invocations and receipts);
   * every terminal path revokes it before guest authority retires.
   */
  issueCodeGrant?(binding: WorkspaceCodeRunIdentity): Promise<WorkspaceCodeGrantIssue>;
  revokeCodeGrant?(input: Readonly<{ runId: string }>): Promise<void>;
  /** Persisted before dispatch; only that command's environment carries the id. */
  openCodeInvocation?(input: Readonly<{
    kind: WorkspaceCodeInvocationKind; modelRunToolCallId: string; runId: string; sessionId: string;
  }>): Promise<string | null>;
  closeCodeInvocation?(input: Readonly<{ invocationId: string; runId: string }>): Promise<void>;
  codeCallSummary?(input: Readonly<{ runId: string; toolCallId: string }>): Promise<WorkspaceCodeCallSummary | null>;
  saveBrowserSessions(input: WorkspaceBrowserSaveInput): Promise<WorkspaceBrowserSaveReport | null>;
  /** Whether the run's browser sign-ins are saved back to its owner's Secrets after it (`saveBrowserSessions`). */
  browserSaveBack?(input: Readonly<{ runId: string; userId: string }>): Promise<boolean>;
  binding(input: Readonly<{ runId: string; userId: string }>): Promise<WorkspaceExecutionBinding | null>;
  /** Persist before guest I/O, including attempts with an ambiguous result. */
  markGuestUsed(binding: WorkspaceExecutionBinding): Promise<boolean>;
  /**
   * Release an unused run's authority without changing the guest or its activity window. False when the run must
   * settle like any other: it used the guest, or it is the last run of a session whose VM runs or is starting.
   */
  retireUnusedRun(binding: WorkspaceExecutionBinding): Promise<boolean>;
  /**
   * `required`: a scheduled task's rotation carried this seed, so no run of
   * the chat, scheduled or the owner's, goes on with an empty project instead
   * (`workspace_carryover_unavailable`) until a restore succeeds.
   */
  claimContinuationSeed?(input: Readonly<{ chatId: string; operation: WorkspaceOperation; sessionId: string }>): Promise<Readonly<{
    id: string; storageKey: string; checksum: string; byteSize: number; token: string; required?: boolean;
  }> | null>;
  /** `TRANSFERRED` releases a required seed's claim, keeping its archive for a later attempt. */
  settleContinuationSeed?(input: Readonly<{
    id: string; token: string; status: "RESTORED" | "FAILED" | "TRANSFERRED"; failureCode?: string;
  }>): Promise<boolean>;
  /** The run is a scheduled task's run whose chat still awaits the files that task's rotation carried. */
  pendingCarryover?(input: Readonly<{ chatId: string; runId: string }>): Promise<boolean>;
  claimExport(input: Readonly<{
    handoff?: boolean;
    leaseMs: number;
    operation: WorkspaceOperation;
    runId: string;
    runtimeSandboxId: string | null;
    sessionId: string;
  }>): Promise<WorkspaceExportClaim>;
  /**
   * Same atomic claim for background recovery, taken under the session row
   * lock and only while the chat has no active run, so a retry can never
   * overlap a new mutating turn on the same sandbox (admission holds the
   * mirror-image check against a live lease).
   */
  claimExportForRecovery(input: Readonly<{
    generation: number;
    leaseMs: number;
    runId: string;
    runtimeSandboxId: string | null;
    sessionId: string;
  }>): Promise<WorkspaceExportClaim>;
  /**
   * Completed runs whose export is still owed: pending, retryably failed, or
   * left EXPORTING by a worker whose lease expired. Bounded and oldest-first.
   */
  exportRecoveryCandidates(input: Readonly<{
    cursor?: WorkspaceExportRecoveryCursor;
    limit: number;
    staleBefore: Date;
  }>): Promise<readonly Readonly<{ runId: string; updatedAt: Date; userId: string }>[]>;
  generatedFiles(input: Readonly<{ runId: string; userId: string }>): Promise<readonly ThreadGeneratedFile[]>;
  reserveOutputCapture(input: WorkspaceExportLease): Promise<(WorkspaceOutputCapture & Readonly<{ create: boolean }>) | null>;
  sealOutputCapture(input: WorkspaceExportLease & Readonly<{ capture: WorkspaceOutputCapture & { outputs: readonly WorkspaceOutputIdentity[] } }>): Promise<boolean>;
  outputHandoffReady(input: Readonly<{ runId: string; sessionId: string }>): Promise<boolean>;
  markExportPending(input: WorkspaceExportLease): Promise<boolean>;
  markExportComplete(input: WorkspaceExportLease): Promise<boolean>;
  markExportFailed(input: WorkspaceExportLease & Readonly<{ code: string }>): Promise<boolean>;
  /**
   * What the run's export stored, as a restarted process reads its hand-off (`recoverHandoff`): whether its capture is
   * sealed (the run's files fixed, within the download limits), and the code a failed export stored
   * (`markExportFailed`), null while its export has not failed.
   */
  storedExport?(input: Readonly<{ runId: string; sessionId: string }>): Promise<Readonly<{ captured: boolean; failureCode: string | null }>>;
  renewExportLease(input: WorkspaceExportLease & Readonly<{ leaseMs: number }>): Promise<boolean>;
  prepareOutput(input: WorkspaceExportLease & Readonly<{ storageKey: string }>): Promise<boolean>;
  markSessionFailed(input: Readonly<{ code: string; operation: WorkspaceOperation; sessionId: string }>): Promise<void>;
  markSessionLost(input: Readonly<{
    operation: WorkspaceOperation;
    /** The run that found the loss: the only attached run that goes on in the recreated Workspace. */
    runId?: string;
    runtimeSandboxId: string;
    sessionId: string;
  }>): Promise<WorkspaceOperation | null>;
  markSessionRunning(input: Readonly<{
    operation: WorkspaceOperation;
    expiresAt: Date;
    lastActiveAt: Date;
    runtimeSandboxId: string;
    sessionId: string;
  }>): Promise<boolean>;
  markSessionStarting(input: Readonly<{
    operation: WorkspaceOperation;
    expiresAt: Date;
    lastActiveAt: Date;
    sessionId: string;
  }>): Promise<boolean>;
  markSessionReady(input: Readonly<{
    operation: WorkspaceOperation;
    expiresAt: Date;
    lastActiveAt: Date;
    sessionId: string;
  }>): Promise<void>;
  settleOutput(input: Readonly<{
    binding: WorkspaceExecutionBinding;
    output: Omit<WorkspaceOutputStream, "body" | "opaqueFileId">;
    storageKey: string;
    token: string;
  }>): Promise<ThreadGeneratedFile>;
  /** The runs attached under the binding's operation, oldest first (`attachments.ts`); absent: one run per session. */
  attachedRuns?(binding: WorkspaceExecutionBinding): Promise<readonly WorkspaceAttachedRun[]>;
  /**
   * One run leaves a session other runs still use: its attachment goes and, with `stopProven` (the runner proved
   * its processes gone), its executions and unregistered commands are settled with that proof. Guarded by the
   * binding's operation; false when the run no longer holds it.
   */
  detachRun?(input: Readonly<{ binding: WorkspaceExecutionBinding; stopProven: boolean }>): Promise<boolean>;
  /**
   * The settling run is about to stop the VM of its run operation: no run joins it any more
   * (`closeWorkspaceRunOperation`). Without `force`, false when another run attached meanwhile.
   */
  closeRunOperation?(input: Readonly<{ binding: WorkspaceExecutionBinding; force: boolean }>): Promise<boolean>;
  /**
   * A run that just detached from its shared run operation: when no attachment of any other run is left under it
   * (whatever their runs' status, which each writes after its own detach), the operation closes to joins in the same
   * step, and true says this run is the last to leave and settles the session. False when another run is attached
   * or the operation is no longer this binding's.
   */
  closeRunOperationIfLast?(binding: WorkspaceExecutionBinding): Promise<boolean>;
  /**
   * The run's VM is about to stop under the other attached runs: the operation closes to joins and the others lose
   * their attachments in one step, so none dispatches under the stop. Returns the runs that ended with it.
   */
  evictAttachedRuns?(input: Readonly<{ binding: WorkspaceExecutionBinding }>): Promise<readonly string[]>;
  /** The agent ids whose guest processes belong to the run (`workspaceRunAgentIds`). */
  runAgentIds?(input: Readonly<{ runId: string }>): Promise<readonly string[]>;
  /**
   * Guarded terminal transition of a session that no run uses any more.
   * Never touches DELETING, FAILED, or an in-progress archive/idle-stop marker,
   * and never extends the activity window.
   */
  settleSession(input: Readonly<{
    operation: WorkspaceOperation;
    outcome: "pending" | "ready" | "stopped";
    runtimeSandboxId: string | null;
    sessionId: string;
  }>): Promise<boolean>;
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toolDefinitions(value: unknown): WorkspaceBoundTool[] | null {
  if (!Array.isArray(value) || value.length !== WORKSPACE_MCP_TOOL_ALLOWLIST.length) return null;
  const tools = value.map((entry): WorkspaceBoundTool | null => {
    if (
      !isRecord(entry) ||
      typeof entry.description !== "string" ||
      !entry.description.trim() ||
      entry.description.length > 4_096 ||
      !isRecord(entry.inputSchema) ||
      typeof entry.namespacedName !== "string" ||
      !entry.namespacedName.trim() ||
      entry.namespacedName.length > 256 ||
      typeof entry.originalName !== "string" ||
      !workspaceToolIsAllowed(entry.originalName) ||
      entry.namespacedName !== namespacedWorkspaceToolName(entry.originalName)
    ) return null;
    return entry as WorkspaceBoundTool;
  });
  if (tools.some((tool) => tool === null)) return null;
  const parsed = tools as WorkspaceBoundTool[];
  const originalNames = new Set(parsed.map((tool) => tool.originalName));
  return originalNames.size === WORKSPACE_MCP_TOOL_ALLOWLIST.length &&
    WORKSPACE_MCP_TOOL_ALLOWLIST.every((name) => originalNames.has(name))
    ? parsed
    : null;
}

function outputKind(fileName: string): UploadKind {
  return uploadFormatForExtension(fileName, "workspace")?.kind ?? "file";
}

function generatedFile(row: Readonly<{
  attachment: { byteSize: number; fileName: string; id: string; mimeType: string };
  relativePath: string;
}>): ThreadGeneratedFile {
  return {
    attachmentId: row.attachment.id,
    byteSize: row.attachment.byteSize,
    fileName: row.attachment.fileName,
    mimeType: row.attachment.mimeType,
    relativePath: row.relativePath
  };
}

export function createPrismaWorkspaceCoordinatorRepository(
  prisma: PrismaClient
): WorkspaceCoordinatorRepository {
  async function loadBinding(
    runId: string,
    userId: string
  ): Promise<WorkspaceExecutionBinding | null> {
    const run = await prisma.modelRun.findUnique({
      select: {
        assistantMessageId: true,
        chat: { select: { userId: true } },
        chatId: true,
        id: true,
        scheduledTaskId: true,
        subagentThreadId: true,
        subagentTurn: { select: { thread: { select: { name: true } } } },
        subagentTurnId: true,
        userId: true,
        userMessageId: true,
        workspaceRunBinding: {
          select: {
            guestUsedAt: true,
            _count: { select: { toolCalls: true, selectedCaptures: true } },
            imageRef: true,
            internetEnabled: true,
            mcpVersion: true,
            outputDirectory: true,
            policyRevision: true,
            runtimeVersion: true,
            toolCatalogHash: true,
            toolDefinitions: true,
            workspaceSession: {
              select: {
                id: true,
                lastErrorCode: true,
                operationOwner: true,
                version: true,
                runtimeSandboxId: true,
                sandboxName: true,
                state: true
              }
            }
          }
        }
      },
      where: { id: runId }
    });
    // A background sub-agent run answers no message of its own; every other run does.
    const subagent = Boolean(run?.subagentTurnId && run.subagentThreadId);
    if (!run || run.userId !== userId || (!run.assistantMessageId && !subagent) || !run.workspaceRunBinding ||
      run.chat.userId !== userId) {
      return null;
    }
    const definitions = toolDefinitions(run.workspaceRunBinding.toolDefinitions);
    if (
      !definitions ||
      hashCanonicalMcpValue(definitions) !== run.workspaceRunBinding.toolCatalogHash
    ) return null;
    const session = run.workspaceRunBinding.workspaceSession;
    const operationAttached = await workspaceRunHoldsOperation(prisma,
      { chatId: run.chatId, operationOwner: session.operationOwner, version: session.version }, run.id);
    return {
      // A sub-agent run never publishes outputs (`finalize`), so nothing is ever recorded on its user message.
      assistantMessageId: run.assistantMessageId ?? run.userMessageId,
      operationAttached,
      subagentName: subagent ? run.subagentTurn?.thread.name ?? null : null,
      subagentThreadId: subagent ? run.subagentThreadId : null,
      userMessageId: run.userMessageId,
      chatId: run.chatId,
      guestUsed: run.workspaceRunBinding.guestUsedAt !== null ||
        run.workspaceRunBinding._count.toolCalls > 0 || run.workspaceRunBinding._count.selectedCaptures > 0,
      imageRef: run.workspaceRunBinding.imageRef,
      internetEnabled: run.workspaceRunBinding.internetEnabled,
      mcpVersion: run.workspaceRunBinding.mcpVersion,
      outputDirectory: run.workspaceRunBinding.outputDirectory,
      operationOwner: session.operationOwner,
      operationGeneration: session.version,
      policyRevision: run.workspaceRunBinding.policyRevision,
      runId: run.id,
      runtimeSandboxId: session.runtimeSandboxId,
      runtimeVersion: run.workspaceRunBinding.runtimeVersion,
      sandboxName: session.sandboxName,
      scheduled: run.scheduledTaskId !== null,
      sessionId: session.id,
      sessionErrorCode: session.lastErrorCode,
      sessionState: session.state,
      toolCatalogHash: run.workspaceRunBinding.toolCatalogHash,
      toolDefinitions: definitions,
      userId: run.userId
    };
  }

  /** An export step or lease transaction: explicit budget, bounded lock waits, timed (`db_transaction`). */
  function exportTransaction<T>(operation: WorkspaceExportTransaction, work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return measureTransaction({ subsystem: "workspace", operation }, async (tx: Prisma.TransactionClient) => {
      await tx.$queryRaw(Prisma.sql`SELECT set_config('lock_timeout', ${`${WORKSPACE_EXPORT_LOCK_TIMEOUT_MS}ms`}, true)`);
      return work(tx);
    }, (body) => prisma.$transaction(body, WORKSPACE_EXPORT_TRANSACTION));
  }

  return {
    ...createPrismaWorkspaceCodeGrantRepository(prisma),
    saveBrowserSessions: (input) => saveWorkspaceBrowserSessions(prisma, input),
    async browserSaveBack({ runId, userId }) {
      // The same facts the save authorizes by (`browserStore.ts`): the run's accepted sequence in its owner's own chat.
      const binding = await prisma.workspaceRunBinding.findFirst({
        select: { modelRunId: true },
        where: { browserSessionSequence: { not: null }, modelRun: { chat: { userId }, userId }, modelRunId: runId }
      });
      return binding !== null;
    },
    async personalSecrets(binding) {
      const current = await loadBinding(binding.runId, binding.userId);
      if (!current || current.operationOwner !== binding.operationOwner || current.operationGeneration !== binding.operationGeneration) {
        throw new WorkspaceRuntimeError("workspace_operation_stale");
      }
      const owner = await prisma.user.findFirst({ select: { id: true }, where: { id: binding.userId, status: "active" } });
      if (!owner) throw new WorkspaceRuntimeError("workspace_secrets_prepare_failed");
      const bound = await prisma.workspaceRunSecret.findMany({
        select: { valueId: true }, where: { modelRunId: binding.runId }, orderBy: { secretId: "asc" }
      });
      // One ciphertext at a time: browser states can reach the aggregate budget.
      const secrets: AcceptedWorkspaceSecret[] = [];
      for (const { valueId } of bound) {
        secrets.push(decryptWorkspaceSecret(await prisma.workspaceSecretValue.findUniqueOrThrow({ where: { id: valueId } }), binding.userId));
      }
      return secrets;
    },
    async unregisteredCommands({ runId }) {
      return prisma.modelRunToolCall.count({
        where: {
          ...UNREGISTERED_WORKSPACE_COMMAND_FILTER,
          workspaceRunBindingId: runId
        }
      });
    },
    async binding({ runId, userId }) {
      return loadBinding(runId, userId);
    },
    async markGuestUsed(binding) {
      if (!binding.operationOwner) return false;
      return prisma.$transaction(async tx => {
        const session = await lockWorkspaceSession(tx, binding.sessionId);
        if (!session || session.operationOwner !== binding.operationOwner || session.version !== binding.operationGeneration ||
          session.state === "DELETING") return false;
        const row = await tx.workspaceRunBinding.findFirst({
          where: { modelRunId: binding.runId, workspaceSessionId: binding.sessionId }, select: { guestUsedAt: true }
        });
        if (!row) return false;
        if (row.guestUsedAt === null) await tx.workspaceRunBinding.update({
          where: { modelRunId: binding.runId }, data: { guestUsedAt: new Date() }
        });
        return true;
      });
    },
    async retireUnusedRun(binding) {
      if (!binding.operationOwner) return false;
      return prisma.$transaction(async tx => {
        const session = await lockWorkspaceSession(tx, binding.sessionId);
        if (!session || session.operationOwner !== binding.operationOwner || session.version !== binding.operationGeneration ||
          session.state === "DELETING") return false;
        const unused = await tx.workspaceRunBinding.findFirst({
          where: { modelRunId: binding.runId, workspaceSessionId: binding.sessionId, guestUsedAt: null,
            toolCalls: { none: {} }, selectedCaptures: { none: {} } }, select: { modelRunId: true }
        });
        if (!unused) return false;
        const attached = await currentWorkspaceAttachments(tx, session);
        if (attached.some((run) => run.active && run.modelRunId !== binding.runId)) {
          // Other runs of the chat go on under the shared operation: only this run's attachment goes.
          if (!attached.some((run) => run.modelRunId === binding.runId)) return false;
          await tx.workspaceRunAttachment.deleteMany({ where: { modelRunId: binding.runId } });
          return true;
        }
        // A run that left earlier started this VM, and admission refuses a RUNNING or CREATING session with no owner:
        // only the ordinary path closes the operation, stops the VM and frees the chat.
        if (session.state === "RUNNING" || session.state === "CREATING") return false;
        await tx.workspaceRunAttachment.deleteMany({ where: { chatId: session.chatId } });
        await tx.workspaceSession.update({ where: { id: binding.sessionId },
          data: { operationOwner: null, operationExpiresAt: null } });
        return true;
      });
    },
    async claimContinuationSeed({ chatId, operation, sessionId }) {
      return prisma.$transaction(async (tx) => {
        const session = await lockWorkspaceSession(tx, sessionId);
        if (!session || session.chatId !== chatId || session.version !== operation.generation || session.operationOwner !== operation.owner) {
          throw new WorkspaceRuntimeError("workspace_operation_stale");
        }
        const seed = await tx.chatContinuationWorkspaceSeed.findUnique({ where: { newChatId: chatId } });
        if (!seed || !["TRANSFERRED", "RESTORING"].includes(seed.status)) return null;
        // A scheduled task's rotation carried it: whichever run starts the chat's Workspace
        // first restores it or runs nothing, the owner's own runs included. Deleting the
        // task leaves an ordinary continuation seed; a Workspace reset of the chat abandons it.
        const required = seed.scheduledTaskId !== null;
        if (!seed.storageKey || !seed.checksum || !seed.byteSize) {
          throw new WorkspaceRuntimeError(required ? "workspace_carryover_unavailable" : "workspace_archive_invalid");
        }
        const now = new Date();
        if (seed.status === "RESTORING" && seed.leaseExpiresAt && seed.leaseExpiresAt > now) {
          throw new WorkspaceRuntimeError(required ? "workspace_carryover_unavailable" : "workspace_archive_restore_failed");
        }
        const token = randomUUID();
        const claimed = await tx.chatContinuationWorkspaceSeed.updateMany({
          where: { id: seed.id, OR: [
            { status: "TRANSFERRED" },
            { status: "RESTORING", OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }] }
          ] },
          data: { status: "RESTORING", leaseToken: token, leaseExpiresAt: new Date(now.getTime() + WORKSPACE_OPERATION_LEASE_MS),
            restoreStartedAt: now, attemptCount: { increment: 1 } }
        });
        if (claimed.count !== 1) {
          if (required) throw new WorkspaceRuntimeError("workspace_carryover_unavailable");
          return null;
        }
        return { id: seed.id, storageKey: seed.storageKey, checksum: seed.checksum, byteSize: seed.byteSize, token,
          ...(required ? { required: true } : {}) };
      });
    },
    async pendingCarryover({ chatId, runId }) {
      const [row] = await prisma.$queryRaw<Array<{ pending: boolean }>>(Prisma.sql`
        SELECT EXISTS (
          SELECT 1 FROM "ChatContinuationWorkspaceSeed" AS seed
          JOIN "ModelRun" AS run ON run."id" = ${runId} AND run."scheduledTaskId" = seed."scheduledTaskId"
          WHERE seed."newChatId" = ${chatId}
            AND seed."status" IN ('TRANSFERRED'::"ChatContinuationWorkspaceSeedStatus", 'RESTORING'::"ChatContinuationWorkspaceSeedStatus")
        ) AS "pending"
      `);
      return row?.pending === true;
    },
    async settleContinuationSeed({ id, token, status, failureCode }) {
      return prisma.$transaction(async (tx) => {
        const settled = await tx.chatContinuationWorkspaceSeed.updateMany({
          where: { id, leaseToken: token, status: "RESTORING" },
          data: { status, failureCode: failureCode ?? null, leaseToken: null, leaseExpiresAt: null }
        });
        if (settled.count !== 1) return false;
        if (status === "FAILED") {
          const seed = await tx.chatContinuationWorkspaceSeed.findUniqueOrThrow({ where: { id } });
          if (seed.storageKey) await tx.attachmentDeletionJob.upsert({ where: { storageKey: seed.storageKey },
            create: { storageKey: seed.storageKey }, update: {} });
        }
        return true;
      });
    },
    async runProxyPlan(binding) {
      return workspaceRunProxyPlan(prisma, binding.runId);
    },
    async attachments(binding) {
      const accepted = await prisma.modelRun.findUnique({ where: { id: binding.runId }, select: { normalizedRequest: true } });
      const snapshot = accepted?.normalizedRequest as { imageReferences?: Array<{ attachmentId: string }> } | null;
      const imageIds = snapshot?.imageReferences?.map(reference => reference.attachmentId) ?? [];
      // Earlier exported bytes are admitted from this run's immutable message
      // ancestry, not from the mutable current branch or guest output folders.
      // A sub-agent run sees what its parent's answer saw: the user message it shares and that message's ancestry.
      const ancestors = binding.subagentThreadId && binding.userMessageId
        ? await workspaceAncestorMessageIds(prisma, binding.chatId, binding.userMessageId)
        : (await workspaceAncestorMessageIds(prisma, binding.chatId, binding.assistantMessageId))
          .filter(id => id !== binding.assistantMessageId);
      const rows = await prisma.attachment.findMany({
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: {
          byteSize: true,
          checksum: true,
          createdAt: true,
          fileName: true,
          id: true,
          kind: true,
          messageId: true,
          mimeType: true,
          origin: true,
          storageKey: true
        },
        where: workspaceInboxAttachmentWhere({ chatId: binding.chatId, userId: binding.userId,
          ancestorMessageIds: ancestors, imageIds, runId: binding.runId })
      });
      return rows.flatMap((row) =>
        row.checksum && row.messageId &&
        (row.kind === "document" || row.kind === "file" || row.kind === "image" || row.kind === "pdf")
          ? [{
              attachmentId: row.id,
              byteSize: row.byteSize,
              checksum: row.checksum,
              createdAt: row.createdAt.toISOString(),
              fileName: row.fileName,
              kind: row.kind,
              messageId: row.messageId,
              mimeType: row.mimeType,
              origin: row.origin === "IMAGE_OUTPUT" ? "IMAGE_OUTPUT" as const : row.origin === "WORKSPACE_OUTPUT" ? "WORKSPACE_OUTPUT" as const : "USER_UPLOAD" as const,
              storageKey: row.storageKey
            }]
          : []
      );
    },
    async generatedFiles({ runId, userId }) {
      const binding = await loadBinding(runId, userId);
      if (!binding) return [];
      const rows = await prisma.workspaceRunOutput.findMany({
        orderBy: [{ relativePath: "asc" }, { id: "asc" }],
        select: {
          attachment: {
            select: { byteSize: true, fileName: true, id: true, mimeType: true }
          },
          relativePath: true
        },
        where: { workspaceRunBindingId: runId }
      });
      return rows.map(generatedFile);
    },
    async claimExport(request) {
      return exportTransaction("export_claim", async (tx) => {
        const session = await lockWorkspaceSession(tx, request.sessionId);
        if (await exportAlreadyComplete(tx, request, request.handoff === true)) return { status: "complete" as const };
        if (!session || !request.operation || session.operationOwner !== request.operation.owner ||
          session.version !== request.operation.generation || session.runtimeSandboxId !== request.runtimeSandboxId ||
          session.state === "DELETING") return { status: "busy" as const };
        const attached = await currentWorkspaceAttachments(tx, session);
        const runOwner = attached.some((run) => run.modelRunId === request.runId);
        // A crashed foreground capture can be resumed only by that same run,
        // after both durable leases expire. It never adopts another turn.
        const expiredHandoff = request.handoff &&
          session.operationOwner?.startsWith(`export:${request.runId}:`) &&
          session.operationExpiresAt !== null && session.operationExpiresAt <= new Date();
        if (!runOwner && !expiredHandoff) return { status: "busy" as const };
        const claim = await claimExportWith(tx, request);
        // Other runs still use the session: the capture runs under their shared operation, leased on the binding
        // alone, so no new generation drains the VM under them.
        if (runOwner && attached.some((run) => run.active && run.modelRunId !== request.runId)) {
          return claim.status === "claimed" ? { ...claim, operation: request.operation } : claim;
        }
        return ownExportClaim(tx, session, claim, request);
      });
    },
    async claimExportForRecovery(request) {
      return exportTransaction("export_recovery_claim", async (tx) => {
        const session = await lockWorkspaceSession(tx, request.sessionId);
        if (await exportAlreadyComplete(tx, request)) return { status: "complete" as const };
        if (!session) throw new WorkspaceRuntimeError("workspace_output_export_failed");
        if (session.version !== request.generation || session.runtimeSandboxId !== request.runtimeSandboxId || session.state === "DELETING") return { status: "busy" as const };
        // A run that detached from a session its chat's other runs still use publishes its sealed capture under their
        // shared operation; nothing of it runs any more, and its capture is a private copy no later write changes.
        const attached = await currentWorkspaceAttachments(tx, session);
        if (attached.some((run) => run.active) && !attached.some((run) => run.modelRunId === request.runId) &&
          await sealedCapture(tx, request.runId)) {
          const claim = await claimExportWith(tx, { ...request, recovery: true });
          return claim.status === "claimed"
            ? { ...claim, operation: { generation: session.version, owner: session.operationOwner! } } : claim;
        }
        if (session.operationOwner && (!session.operationOwner.startsWith("export:") || !session.operationExpiresAt ||
          session.operationExpiresAt > new Date())) return { status: "busy" as const };
        // Main-agent runs and attached sub-agent runs (`attachments.ts`); a sub-agent run without the Workspace does not wait.
        const active = await tx.modelRun.count({ where: workspaceActiveRunsWhere(session.chatId) });
        if (active > 0) return { status: "busy" as const };
        const claim = await claimExportWith(tx, { ...request, recovery: true });
        return ownExportClaim(tx, session, claim, request);
      });
    },
    async exportRecoveryCandidates({ cursor, limit, staleBefore }) {
      const rows = await prisma.workspaceRunBinding.findMany({
        orderBy: [{ updatedAt: "asc" }, { modelRunId: "asc" }],
        select: { modelRun: { select: { userId: true } }, modelRunId: true, updatedAt: true },
        take: Math.max(1, Math.min(limit, 100)),
        where: {
          ...(cursor ? { AND: [{ OR: [
            { updatedAt: { gt: cursor.updatedAt } },
            { modelRunId: { gt: cursor.runId }, updatedAt: cursor.updatedAt }
          ] }] } : {}),
          exportAttemptCount: { lt: WORKSPACE_EXPORT_MAX_ATTEMPTS },
          modelRun: { status: "complete" },
          updatedAt: { lte: staleBefore },
          OR: [
            { exportState: "PENDING" },
            {
              exportState: "FAILED",
              updatedAt: { lte: new Date(staleBefore.getTime() - WORKSPACE_EXPORT_RECOVERY_GRACE_MS) },
              OR: [
                { lastExportErrorCode: null },
                { lastExportErrorCode: { notIn: [...WORKSPACE_PERMANENT_EXPORT_ERROR_CODES] } }
              ]
            },
            {
              exportState: "EXPORTING",
              OR: [
                { exportLeaseExpiresAt: null },
                { exportLeaseExpiresAt: { lte: new Date() } }
              ]
            }
          ]
        }
      });
      return rows.map((row) => ({ runId: row.modelRunId, updatedAt: row.updatedAt, userId: row.modelRun.userId }));
    },
    async reserveOutputCapture(lease) {
      return exportTransaction("export_reserve", async (tx) => {
        if (!(await hasActiveExportLease(tx, lease))) return null;
        const binding = await tx.workspaceRunBinding.findUniqueOrThrow({ select: { outputCapture: true }, where: { modelRunId: lease.runId } });
        if (binding.outputCapture !== null) return { ...parseOutputCapture(binding.outputCapture), create: false };
        const capture = { id: randomUUID().replaceAll("-", ""), outputs: null };
        await tx.workspaceRunBinding.update({ data: { outputCapture: capture }, where: { modelRunId: lease.runId } });
        return { ...capture, create: true };
      });
    },
    async sealOutputCapture(lease) {
      const outputs = outputIdentities(lease.capture.outputs);
      return exportTransaction("export_seal", async (tx) => {
        if (!(await hasActiveExportLease(tx, lease))) return false;
        const binding = await tx.workspaceRunBinding.findUniqueOrThrow({ select: { outputCapture: true }, where: { modelRunId: lease.runId } });
        const capture = parseOutputCapture(binding.outputCapture);
        if (capture.id !== lease.capture.id) return false;
        if (capture.outputs !== null) return sameOutputIdentities(capture.outputs, outputs);
        await tx.workspaceRunBinding.update({ data: { outputCapture: { id: capture.id, outputs } }, where: { modelRunId: lease.runId } });
        return true;
      });
    },
    async outputHandoffReady({ runId, sessionId }) {
      const binding = await prisma.workspaceRunBinding.findFirst({
        select: { outputCapture: true, workspaceSession: { select: { chatId: true, operationOwner: true, state: true, version: true } } },
        where: { modelRunId: runId, workspaceSessionId: sessionId, exportState: { in: ["PENDING", "COMPLETE"] } }
      });
      if (binding?.outputCapture == null || parseOutputCapture(binding.outputCapture).outputs === null) return false;
      const session = binding.workspaceSession;
      if (session.operationOwner === null) return ["PENDING", "READY", "STOPPED"].includes(session.state);
      // Other runs of the chat keep the shared session: the run has handed off once it is no longer attached.
      const attached = await currentWorkspaceAttachments(prisma, session);
      return attached.some((run) => run.active) && !attached.some((run) => run.modelRunId === runId);
    },
    async markExportPending(lease) {
      return exportTransaction("export_pending", async (tx) => {
        if (!(await hasActiveExportLease(tx, lease))) return false;
        const binding = await tx.workspaceRunBinding.findUniqueOrThrow({ select: { outputCapture: true }, where: { modelRunId: lease.runId } });
        if (binding.outputCapture === null || parseOutputCapture(binding.outputCapture).outputs === null) return false;
        await tx.workspaceRunBinding.update({
          data: { exportState: "PENDING", exportLeaseToken: null, exportLeaseExpiresAt: null,
            exportAttemptCount: { decrement: 1 }, lastExportErrorCode: null },
          where: { modelRunId: lease.runId }
        });
        return true;
      });
    },
    async markExportComplete(lease) {
      return exportTransaction("export_complete", async (tx) => {
        if (!(await hasActiveExportLease(tx, lease))) return false;
        const binding = await tx.workspaceRunBinding.findUniqueOrThrow({
          select: { modelRun: { select: { chatId: true, userId: true } }, outputCapture: true, outputs: { select: {
            byteSize: true, checksum: true, relativePath: true, attachment: { select: { mimeType: true } }
          } } }, where: { modelRunId: lease.runId }
        });
        if (binding.outputCapture === null) return false;
        const capture = parseOutputCapture(binding.outputCapture);
        if (capture.outputs === null || !sameOutputIdentities(capture.outputs,
          binding.outputs.map(({ attachment, ...output }) => ({ ...output, mimeType: attachment.mimeType })))) return false;
        const updated = await tx.workspaceRunBinding.updateMany({
          data: { exportCompletedAt: new Date(), exportLeaseExpiresAt: null, exportLeaseToken: null,
            exportState: "COMPLETE", lastExportErrorCode: null },
          where: { exportLeaseToken: lease.token, exportState: "EXPORTING", modelRunId: lease.runId, workspaceSessionId: lease.sessionId }
        });
        // The answer's files are searchable names in its past-chat passages, and an export may complete after the
        // answer settled. The lease check above locked the chat row first, in the order the index pass takes it.
        if (updated.count === 1 && binding.outputs.length > 0) {
          await markChatSearchDirty(tx, binding.modelRun);
        }
        return updated.count === 1;
      });
    },
    async storedExport({ runId, sessionId }) {
      const binding = await prisma.workspaceRunBinding.findFirst({
        select: { exportState: true, lastExportErrorCode: true, outputCapture: true }, where: { modelRunId: runId, workspaceSessionId: sessionId }
      });
      return {
        captured: binding?.outputCapture != null && parseOutputCapture(binding.outputCapture).outputs !== null,
        failureCode: binding?.exportState === "FAILED" ? binding.lastExportErrorCode ?? "workspace_output_export_failed" : null
      };
    },
    async markExportFailed(lease) {
      return exportTransaction("export_failed", async (tx) => {
        if (!(await hasActiveExportLease(tx, lease))) return false;
        const updated = await tx.workspaceRunBinding.updateMany({
          data: { exportLeaseExpiresAt: null, exportLeaseToken: null, exportState: "FAILED", lastExportErrorCode: lease.code.slice(0, 64) },
          where: { exportLeaseToken: lease.token, exportState: "EXPORTING", modelRunId: lease.runId, workspaceSessionId: lease.sessionId }
        });
        return updated.count === 1;
      });
    },
    async renewExportLease(lease) {
      return exportTransaction("export_renew", async (tx) => {
        if (!(await hasActiveExportLease(tx, lease))) return false;
        const expiresAt = new Date(Date.now() + lease.leaseMs);
        const updated = await tx.workspaceRunBinding.updateMany({
          data: { exportLeaseExpiresAt: expiresAt },
          where: { exportLeaseToken: lease.token, exportState: "EXPORTING", modelRunId: lease.runId, workspaceSessionId: lease.sessionId }
        });
        if (updated.count !== 1) return false;
        if (!isWorkspaceRunOperation(lease.operation.owner)) {
          await tx.workspaceSession.update({ data: { operationExpiresAt: expiresAt }, where: { id: lease.sessionId } });
        }
        await tx.attachmentDeletionJob.updateMany({ data: { claimedAt: new Date() }, where: { claimToken: lease.token } });
        return true;
      });
    },
    async prepareOutput(lease) {
      return exportTransaction("export_prepare_output", async (tx) => {
        if (!(await hasActiveExportLease(tx, lease))) return false;
        // A crashed upload retains a leased cleanup obligation. Publication
        // deletes it atomically; otherwise normal retention reclaims it.
        await tx.attachmentDeletionJob.createMany({ data: {
          claimedAt: new Date(), claimToken: lease.token, storageKey: lease.storageKey
        }, skipDuplicates: true });
        const jobs = await tx.$queryRaw<Array<{ claimToken: string | null }>>`
          SELECT "claimToken" FROM "AttachmentDeletionJob" WHERE "storageKey" = ${lease.storageKey} FOR UPDATE`;
        return jobs[0]?.claimToken === lease.token;
      });
    },
    async attachedRuns(binding) {
      return currentWorkspaceAttachments(prisma,
        { chatId: binding.chatId, operationOwner: binding.operationOwner, version: binding.operationGeneration });
    },
    async detachRun({ binding, stopProven }) {
      return prisma.$transaction(async (tx) => {
        const session = await lockWorkspaceSession(tx, binding.sessionId);
        if (!session || session.operationOwner !== binding.operationOwner || session.version !== binding.operationGeneration ||
          !(await workspaceRunHoldsOperation(tx, session, binding.runId))) return false;
        if (stopProven) await acknowledgeWorkspaceRunCommandsStopped(tx, { runId: binding.runId, sessionId: binding.sessionId });
        await tx.workspaceRunAttachment.deleteMany({ where: { modelRunId: binding.runId } });
        await tx.workspaceSession.update({ data: { lastActiveAt: new Date() }, where: { id: session.id } });
        return true;
      });
    },
    runAgentIds: ({ runId }) => workspaceRunAgentIds(prisma, runId),
    async evictAttachedRuns({ binding }) {
      if (!binding.operationOwner) return [];
      const owner = binding.operationOwner;
      return prisma.$transaction((tx) => evictOtherWorkspaceAttachments(tx, { generation: binding.operationGeneration,
        owner, runId: binding.runId, sessionId: binding.sessionId }));
    },
    async closeRunOperation({ binding, force }) {
      if (!binding.operationOwner) return false;
      const owner = binding.operationOwner;
      return prisma.$transaction((tx) => closeWorkspaceRunOperation(tx, { force, generation: binding.operationGeneration,
        owner, runId: binding.runId, sessionId: binding.sessionId }));
    },
    async closeRunOperationIfLast(binding) {
      if (!isWorkspaceRunOperation(binding.operationOwner)) return false;
      const owner = binding.operationOwner;
      return prisma.$transaction(async (tx) => {
        const session = await lockWorkspaceSession(tx, binding.sessionId);
        if (!session || session.operationOwner !== owner || session.version !== binding.operationGeneration) return false;
        // Rows of other active runs, never the owner's own run: a run operation no active run is attached to is held by
        // nobody. A row of an ended run is stale (a detach that failed, a recovery that gave up) and goes with the
        // session's settlement.
        const left = await tx.workspaceRunAttachment.count({ where: { chatId: session.chatId,
          modelRun: { status: { in: [...WORKSPACE_ATTACHMENT_ACTIVE_RUN_STATUSES] } }, modelRunId: { not: binding.runId },
          operationGeneration: session.version } });
        // Exactly one leaver closes it: a run that finds it closing already leaves the settlement to that one.
        if (left > 0 || session.operationExpiresAt !== null) return false;
        await tx.workspaceSession.update({ data: { operationExpiresAt: new Date(Date.now() + WORKSPACE_OPERATION_LEASE_MS) },
          where: { id: session.id } });
        // The leaver holds the closing operation again until the session settles (which removes every row), so a
        // retry after a failed VM stop still finds its authority; the expiry already refuses joins.
        await recordWorkspaceAttachment(tx, { chatId: session.chatId, generation: session.version, runId: binding.runId });
        return true;
      });
    },
    async markSessionFailed({ code, operation, sessionId }) {
      await prisma.workspaceSession.updateMany({
        data: { lastErrorCode: code.slice(0, 64), state: "FAILED" },
        where: { ...workspaceOperationWhere(operation), id: sessionId, state: { not: "DELETING" } }
      });
    },
    async markSessionLost({ operation, runId, runtimeSandboxId, sessionId }) {
      return prisma.$transaction(async (tx) => {
        const session = await lockWorkspaceSession(tx, sessionId);
        if (!session || session.version !== operation.generation || session.operationOwner !== operation.owner ||
          session.runtimeSandboxId !== runtimeSandboxId || session.state === "DELETING") return null;
        const updated = await tx.workspaceSession.updateMany({
          data: {
            lastErrorCode: "workspace_session_lost",
            runtimeSandboxId: null,
            state: "FAILED",
            version: { increment: 1 }
          },
          where: {
            ...workspaceOperationWhere(operation),
            id: sessionId,
            runtimeSandboxId,
            state: { not: "DELETING" }
          }
        });
        if (updated.count === 1) await failWorkspaceExportsForLostDisk(tx, sessionId,
          operation.owner.startsWith("run:") ? operation.owner.slice(4) : undefined);
        // Only the run that found the loss goes on, in the recreated Workspace; the others' processes and files went
        // with the disk, so they lose their authority and end interrupted, never silently start over empty.
        if (updated.count === 1) {
          const discoverer = runId ? await tx.workspaceRunAttachment.updateMany({
            data: { operationGeneration: operation.generation + 1 },
            where: { chatId: session.chatId, modelRunId: runId, operationGeneration: operation.generation }
          }) : { count: 0 };
          await tx.workspaceRunAttachment.deleteMany({ where: { chatId: session.chatId,
            ...(discoverer.count === 1 && runId ? { modelRunId: { not: runId } } : {}) } });
        }
        return updated.count === 1 ? { generation: operation.generation + 1, owner: operation.owner } : null;
      });
    },
    async markSessionRunning({ expiresAt, lastActiveAt, operation, runtimeSandboxId, sessionId }) {
      const updated = await prisma.workspaceSession.updateMany({
        data: {
          expiresAt,
          lastActiveAt,
          lastErrorCode: null,
          runtimeSandboxId,
          state: "RUNNING",
          stoppedAt: null
        },
        where: {
          ...workspaceOperationWhere(operation),
          id: sessionId,
          OR: [
            { runtimeSandboxId: null },
            { runtimeSandboxId }
          ],
          state: { not: "DELETING" }
        }
      });
      return updated.count === 1;
    },
    async markSessionStarting({ expiresAt, lastActiveAt, operation, sessionId }) {
      const updated = await prisma.workspaceSession.updateMany({
        data: {
          expiresAt,
          lastActiveAt,
          lastErrorCode: null,
          state: "CREATING",
          stoppedAt: null
        },
        where: { ...workspaceOperationWhere(operation), id: sessionId, state: { not: "DELETING" } }
      });
      return updated.count === 1;
    },
    async markSessionReady({ expiresAt, lastActiveAt, operation, sessionId }) {
      await prisma.workspaceSession.updateMany({
        data: { expiresAt, lastActiveAt, state: "READY", stoppedAt: null },
        where: { ...workspaceOperationWhere(operation), id: sessionId, state: { in: ["CREATING", "RUNNING", "READY"] } }
      });
    },
    async settleSession({ operation, outcome, runtimeSandboxId, sessionId }) {
      return prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "WorkspaceSession" WHERE "id" = ${sessionId} FOR UPDATE`;
        if (!(await tx.workspaceSession.findFirst({
          select: { id: true }, where: { ...workspaceOperationWhere(operation), id: sessionId, runtimeSandboxId }
        }))) return false;
        await acknowledgeWorkspaceCommandsStopped(tx, sessionId);
        // The operation ends for every run attached under it: each one's authority goes with it.
        await tx.workspaceRunAttachment.deleteMany({ where: { workspaceSession: { id: sessionId } } });
        const updated = await tx.workspaceSession.updateMany({
          data: {
            operationOwner: null, operationExpiresAt: null,
            ...(outcome === "stopped"
              ? { state: "STOPPED" as const, stoppedAt: new Date() }
              : { state: outcome === "ready" ? "READY" as const : "PENDING" as const, stoppedAt: null })
          },
          where: {
            ...workspaceOperationWhere(operation),
            id: sessionId,
            runtimeSandboxId,
            state: { not: "DELETING" }
          }
        });
        return updated.count === 1;
      });
    },
    async settleOutput({ binding, output, storageKey, token }) {
      if (!isSafeWorkspaceRelativePath(output.relativePath)) {
        throw new WorkspaceRuntimeError("workspace_output_limit_exceeded");
      }
      const lease = { operation: ownedOperation(binding), runId: binding.runId, runtimeSandboxId: binding.runtimeSandboxId,
        sessionId: binding.sessionId, token };
      const reuse = (existing: Parameters<typeof generatedFile>[0] & { byteSize: number; checksum: string }) => {
        // Same path with different bytes means the output changed after it was
        // settled: fail closed instead of silently replacing a delivered file.
        if (existing.byteSize !== output.byteSize || existing.checksum !== output.checksum) {
          throw new WorkspaceRuntimeError("workspace_output_export_failed");
        }
        return generatedFile(existing);
      };
      // The session lock serializes all publishers of this binding/path.
      return exportTransaction("export_settle_output", async (tx) => {
        if (!(await hasActiveExportLease(tx, lease))) throw new WorkspaceRuntimeError("workspace_operation_stale");
        const captureRow = await tx.workspaceRunBinding.findUniqueOrThrow({ select: { outputCapture: true }, where: { modelRunId: binding.runId } });
        const owed = parseOutputCapture(captureRow.outputCapture).outputs?.find((entry) => entry.relativePath === output.relativePath);
        if (!owed || !sameOutputIdentities([owed], [output])) throw new WorkspaceRuntimeError("workspace_output_export_failed");
        const existing = await tx.workspaceRunOutput.findUnique({
          include: {
            attachment: {
              select: { byteSize: true, fileName: true, id: true, mimeType: true }
            }
          },
          where: {
            workspaceRunBindingId_relativePath: {
              relativePath: output.relativePath,
              workspaceRunBindingId: binding.runId
            }
          }
        });
        if (existing) return reuse(existing);
        const jobs = await tx.$queryRaw<Array<{ claimToken: string | null }>>`
          SELECT "claimToken" FROM "AttachmentDeletionJob" WHERE "storageKey" = ${storageKey} FOR UPDATE`;
        if (jobs[0]?.claimToken !== token) throw new WorkspaceRuntimeError("workspace_operation_stale");
        const fileName = output.relativePath.split("/").at(-1)!;
        const attachment = await tx.attachment.create({
          data: {
            byteSize: output.byteSize,
            chatId: binding.chatId,
            checksum: output.checksum,
            extractedText: null,
            fileName,
            kind: outputKind(fileName),
            messageId: binding.assistantMessageId,
            metadata: {} satisfies Prisma.InputJsonValue,
            mimeType: output.mimeType,
            origin: "WORKSPACE_OUTPUT",
            processingErrorCode: null,
            producerModelRunId: binding.runId,
            userId: binding.userId,
            status: "ready",
            storageKey
          }
        });
        const row = await tx.workspaceRunOutput.create({
          data: {
            attachmentId: attachment.id,
            byteSize: output.byteSize,
            checksum: output.checksum,
            relativePath: output.relativePath,
            workspaceRunBindingId: binding.runId
          },
          include: {
            attachment: {
              select: { byteSize: true, fileName: true, id: true, mimeType: true }
            }
          }
        });
        await tx.attachmentDeletionJob.delete({ where: { storageKey } });
        return generatedFile(row);
      });
    }
  };
}

/** All export writers take the same Chat -> session lock before the binding. */
async function hasActiveExportLease(tx: Prisma.TransactionClient, lease: WorkspaceExportLease): Promise<boolean> {
  const session = await lockWorkspaceSession(tx, lease.sessionId);
  if (!session || !lease.operation || session.operationOwner !== lease.operation.owner || session.version !== lease.operation.generation ||
    session.runtimeSandboxId !== lease.runtimeSandboxId || session.state === "DELETING") return false;
  const now = new Date();
  // An export under the chat's shared run operation is leased on its binding alone: the session's operation is
  // the attached runs', which never expires while they run.
  if (!isWorkspaceRunOperation(session.operationOwner) && (!session.operationExpiresAt || session.operationExpiresAt <= now)) return false;
  return await tx.workspaceRunBinding.count({ where: {
    exportLeaseExpiresAt: { gt: now }, exportLeaseToken: lease.token, exportState: "EXPORTING",
    modelRunId: lease.runId, workspaceSessionId: lease.sessionId
  } }) === 1;
}

type WorkspaceBindingExportClaim = Exclude<WorkspaceExportClaim, { status: "claimed" }> |
  Readonly<{ status: "claimed"; token: string }>;

async function exportAlreadyComplete(tx: Prisma.TransactionClient, request: { runId: string; sessionId: string }, handoff = false): Promise<boolean> {
  const binding = await tx.workspaceRunBinding.findUnique({
    select: { exportState: true, workspaceSessionId: true }, where: { modelRunId: request.runId }
  });
  if (!binding || binding.workspaceSessionId !== request.sessionId) throw new WorkspaceRuntimeError("workspace_output_export_failed");
  // A failed capture may already have retired its session owner. Report its
  // terminal result before the owner check can misclassify it as still busy.
  if (handoff && binding.exportState === "FAILED") throw new WorkspaceRuntimeError("workspace_output_export_failed");
  return binding.exportState === "COMPLETE";
}

/** The run's capture is sealed: its outputs are fixed in the runner's private copy. */
async function sealedCapture(tx: Prisma.TransactionClient, runId: string): Promise<boolean> {
  const binding = await tx.workspaceRunBinding.findUnique({ select: { outputCapture: true }, where: { modelRunId: runId } });
  return binding?.outputCapture != null && parseOutputCapture(binding.outputCapture).outputs !== null;
}

async function ownExportClaim(
  tx: Prisma.TransactionClient, session: { id: string; version: number }, claim: WorkspaceBindingExportClaim,
  request: { leaseMs: number; runId: string }
): Promise<WorkspaceExportClaim> {
  if (claim.status !== "claimed") return claim;
  const operation = { generation: session.version + 1, owner: `export:${request.runId}:${claim.token}` };
  await tx.workspaceSession.update({ data: {
    version: operation.generation, operationOwner: operation.owner, operationExpiresAt: new Date(Date.now() + request.leaseMs)
  }, where: { id: session.id } });
  return { ...claim, operation };
}

async function claimExportWith(
  client: Prisma.TransactionClient | PrismaClient,
  input: Readonly<{ leaseMs: number; recovery?: boolean; runId: string; sessionId: string }>
): Promise<WorkspaceBindingExportClaim> {
  const now = new Date();
  const token = randomUUID().replaceAll("-", "");
  // One conditional UPDATE is the whole claim: a pending binding, a retryable
  // failure, or an expired/absent lease may be taken; a live lease or a
  // settled binding may not.
  const claimed = await client.workspaceRunBinding.updateMany({
    data: {
      exportAttemptCount: { increment: 1 },
      exportLeaseExpiresAt: new Date(now.getTime() + input.leaseMs),
      exportLeaseToken: token,
      exportStartedAt: now,
      exportState: "EXPORTING",
      lastExportErrorCode: null
    },
    where: {
      ...(input.recovery ? { exportAttemptCount: { lt: WORKSPACE_EXPORT_MAX_ATTEMPTS } } : {}),
      modelRunId: input.runId,
      workspaceSessionId: input.sessionId,
      OR: [
        { exportState: "PENDING" },
        {
          exportState: "FAILED",
          OR: [
            { lastExportErrorCode: null },
            { lastExportErrorCode: { notIn: [...WORKSPACE_PERMANENT_EXPORT_ERROR_CODES] } }
          ]
        },
        {
          exportState: "EXPORTING",
          OR: [
            { exportLeaseExpiresAt: null },
            { exportLeaseExpiresAt: { lte: now } }
          ]
        }
      ]
    }
  });
  if (claimed.count === 1) return { status: "claimed", token };
  const binding = await client.workspaceRunBinding.findUnique({
    select: { exportAttemptCount: true, exportState: true, lastExportErrorCode: true, workspaceSessionId: true },
    where: { modelRunId: input.runId }
  });
  if (!binding || binding.workspaceSessionId !== input.sessionId) {
    throw new WorkspaceRuntimeError("workspace_output_export_failed");
  }
  if (binding.exportState === "COMPLETE") return { status: "complete" };
  if (input.recovery && binding.exportAttemptCount >= WORKSPACE_EXPORT_MAX_ATTEMPTS) return { status: "exhausted" };
  if (binding.exportState === "FAILED") {
    return {
      code: binding.lastExportErrorCode ?? "workspace_output_export_failed",
      status: "failed"
    };
  }
  return { status: "busy" };
}

export type WorkspaceExportResult =
  | Readonly<{ status: "pending" }>
  | Readonly<{ files: readonly ThreadGeneratedFile[]; status: "complete" }>
  | Readonly<{ reason: "access_unavailable" | "attempts_exhausted" | "cancelled"; status: "deferred" }>
  | Readonly<{ status: "busy" }>
  | Readonly<{ code: WorkspaceRuntimeError["code"]; retryable: boolean; status: "failed" }>;

export type WorkspaceSettlementOutcome = "cancelled" | "completed" | "failed" | "timed_out";

export type WorkspaceActivityListener = (entry: ThreadWorkspaceActivityEntry) => Promise<void>;

export type WorkspaceSettlementResult = Readonly<{
  /** Every execution of the run is provably gone (closed, or the VM was stopped). */
  quiesced: boolean;
  sessionSettled: boolean;
  stoppedVm: boolean;
  /** Other attached runs that ended with this run's VM stop (an unknown execution it could not stop alone). */
  interruptedRunIds?: readonly string[];
  /** Runs still attached to the shared session after this one; absent when the session settled. */
  remainingRuns?: number;
}>;

export type WorkspaceCoordinator = Readonly<{
  /** Stage authorized immutable images into an already running operation. */
  imagePath?(input: Readonly<{
    attachmentId: string; runId: string; userId: string; workspace: NormalizedRunWorkspace; signal?: AbortSignal;
  }>): Promise<string>;
  /** Deliver only a frozen, server-resolved bundle after the tool result budget accepts it. */
  skillBundlePath?(input: Readonly<{
    alias: string;
    install: boolean;
    onActivity?: WorkspaceActivityListener;
    runId: string;
    signal?: AbortSignal;
    userId: string;
    workspace: NormalizedRunWorkspace;
  }>): Promise<string>;
  accepts(input: Readonly<{ name: string; workspace: NormalizedRunWorkspace }>): boolean;
  /**
   * One request of a run's live browser channel (`browserLive.ts`), under the run's own operation, on the guest
   * this process started for the run: `workspace_session_lost` before that guest runs and after the run settled.
   * It never starts, resumes or recreates a guest, and never becomes a model tool.
   */
  browserLive?(input: Readonly<{ request: BrowserLiveChannelRequest; runId: string; signal?: AbortSignal }>): Promise<WorkspaceBrowserLiveReply>;
  /** Whether the run's browser sign-ins are saved to its owner's Secrets after the turn. */
  browserSaveBack?(input: Readonly<{ runId: string; userId: string }>): Promise<boolean>;
  /**
   * Before a scheduled run's first model request: starts the Workspace and
   * restores the files its task's monthly rotation carried into the chat,
   * so no tool or command of the run meets an empty carried project. A
   * restore that cannot complete throws `workspace_carryover_unavailable`.
   * Does nothing for any other run.
   */
  prepareCarryover?(input: Readonly<{
    onActivity?: WorkspaceActivityListener;
    runId: string;
    signal?: AbortSignal;
    userId: string;
    workspace: NormalizedRunWorkspace;
  }>): Promise<void>;
  /**
   * Before a call that reads guest files without running a command (a
   * direct view, a System Vision capture): starts the Workspace for the run
   * the way its first command does, with the run's inputs staged.
   */
  prepareExecution?(input: Readonly<{
    onActivity?: WorkspaceActivityListener;
    runId: string;
    signal?: AbortSignal;
    userId: string;
    workspace: NormalizedRunWorkspace;
  }>): Promise<void>;
  execute(input: Readonly<{
    /**
     * Who the command runs for: a foreground sub-agent turn's thread inside its parent's run. Absent: the run's own
     * agent (`main`, or a background sub-agent run's thread). Its processes live in that agent's cgroup.
     */
    agent?: WorkspaceAgent;
    call: ModelToolCall;
    modelRunToolCallId: string;
    /** Receives client-safe activity entries in timeline order (lifecycle, then the running step). */
    onActivity?: WorkspaceActivityListener;
    runId: string;
    signal?: AbortSignal;
    userId: string;
    workspace: NormalizedRunWorkspace;
  }>): Promise<ToolExecutionResult>;
  /**
   * Quiesce, pin private bytes and release session ownership before answer completion. An export that failed in a way
   * export recovery repeats, with the run's authority retired, is `export_retrying`: the answer still completes (an
   * export failure keeps the answer) and `recoverExports` delivers its files; any other failure throws.
   */
  handoff(input: Readonly<{
    onActivity?: WorkspaceActivityListener;
    runId: string;
    signal?: AbortSignal;
    userId: string;
    workspace: NormalizedRunWorkspace;
  }>): Promise<Readonly<{ status: "busy" | "ready" }> | Readonly<{ failure: WorkspaceRuntimeError; status: "export_retrying" }>>;
  /**
   * Leased, idempotent output export. Never throws for export trouble: the
   * answer stays complete and the binding records the export state instead.
   */
  finalize(input: Readonly<{
    /** Internal capture phase used by handoff; it never transfers objects. */
    handoff?: boolean;
    onActivity?: WorkspaceActivityListener;
    recovery?: boolean;
    runId: string;
    signal?: AbortSignal;
    userId: string;
    workspace?: NormalizedRunWorkspace;
  }>): Promise<WorkspaceExportResult>;
  /**
   * The hand-off of a run whose answer was published before its process ended (`lib/server/engine/recovery.ts`), so the
   * run ends as its hand-off would have ended it. A hand-off that stored nothing (it never began, or its process ended
   * before it sealed the files or recorded a failure) runs now, while the run or its export still holds the Workspace,
   * and its outcome ends the run; `busy` until a stopped export's lease runs out, or while another recovery of this
   * process runs it. Otherwise the run's authority is retired first, the hold its export took included, by that hold's
   * stored generation. A failure the hand-off stored that export recovery does not repeat throws again, as does a
   * retirement left unconfirmed; otherwise the answer completes and export recovery owns the files.
   */
  recoverHandoff(input: Readonly<{ runId: string; userId: string; workspace: NormalizedRunWorkspace }>): Promise<Readonly<{ status: "busy" | "ready" }>>;
  /** Retries owed exports of completed runs whose chats are idle. */
  recoverExports(input: Readonly<{ limit?: number; signal?: AbortSignal }>): Promise<Readonly<{
    attempted: number;
    completed: number;
  }>>;
  /**
   * Idempotent terminal settlement for any run outcome: quiesce the run's
   * executions (falling back to a VM stop), then move the session out of
   * RUNNING/CREATING. Safe to call more than once and without a runtime.
   */
  settle(input: Readonly<{
    onActivity?: WorkspaceActivityListener;
    /** Captured by an export attempt; a retry must never adopt a successor. */
    operation?: WorkspaceOperation;
    /** Export/recovery finalizers must not write personal session settings. */
    skipBrowserSave?: boolean;
    outcome: WorkspaceSettlementOutcome;
    runId: string;
    userId: string;
    workspace?: NormalizedRunWorkspace;
  }>): Promise<WorkspaceSettlementResult>;
  /**
   * The `WorkspaceAttachments.detach` of a run (`attachments.ts`): its settlement, checked against the chat. Only
   * this run's processes stop while other runs stay attached; an unproven stop ends them all with the VM.
   */
  detach?(input: WorkspaceDetachInput): Promise<WorkspaceDetachResult>;
  /** Whether the run still holds its chat's Workspace (the live channel's `attached`, `browserLive.ts`). */
  holdsWorkspace?(input: Readonly<{ runId: string; userId: string }>): Promise<boolean>;
  /**
   * Releases one agent's browser slot in the run's guest when its turn or run ends (`WorkspaceBrowserAgentIdentity`):
   * only in the guest this process prepared for the run under its current operation, and a no-op otherwise or once the
   * run no longer holds the Workspace. Never starts a guest.
   */
  releaseBrowserAgent?(input: Readonly<{ agent: WorkspaceAgent; runId: string; signal?: AbortSignal; userId: string }>): Promise<void>;
  tools(input: Readonly<{
    runId: string;
    userId: string;
    workspace: NormalizedRunWorkspace;
  }>): Promise<readonly RunTool[]>;
}>;

/** The error behind a failed export, so the handoff failure retains its
 * content-free telemetry facts; the result itself stays a plain code and status. */
const exportFailureCauses = new WeakMap<object, unknown>();

function failedExport(result: Extract<WorkspaceExportResult, { status: "failed" }>, cause: unknown): WorkspaceExportResult {
  exportFailureCauses.set(result, cause);
  return result;
}

/**
 * A hand-off export failure export recovery repeats, which keeps the answer complete (`agent_docs/RUN_CONTRACTS.md`,
 * production 2026-12-09): the export calls it retryable, and its obligation stays on the binding for `recoverExports`
 * (pending, failed with a retryable code, or exporting under a lease that runs out). An unconfirmed cleanup keeps its
 * failure and wording.
 */
function exportRecoveryRepeats(result: Extract<WorkspaceExportResult, { status: "failed" }>): boolean {
  return result.retryable && !handoffFailureStands(result.code);
}

/** A hand-off failure that fails the answer: one export recovery never repeats, or an unconfirmed cleanup. */
function handoffFailureStands(code: string): boolean {
  return !isRetryableWorkspaceExportErrorCode(code) || code === "workspace_execution_cleanup_failed";
}

/**
 * Runs whose hand-off a recovery in this process is running (`recoverHandoff`). The chat routes, admission and the
 * recovery scheduler each hold a coordinator, and another pass that meets the run meanwhile leaves it to a later one
 * instead of releasing the hold that hand-off's export works under.
 */
const handoffsInRecovery = new Set<string>();

function runtimeCode(error: unknown): WorkspaceRuntimeError["code"] {
  return error instanceof WorkspaceRuntimeError
    ? error.code
    : "workspace_runtime_unavailable";
}

/** The runner could not read a run's saved environment back, so it dispatched nothing (`microsandboxRuntime.ts`). */
const SECRET_ENVIRONMENT_REFUSALS = ["workspace_secret_env_invalid", "workspace_secret_env_missing", "workspace_secret_env_output_limit",
  "workspace_secret_env_read_failed", "workspace_secret_env_read_timeout", "workspace_secret_env_unreadable"] as const satisfies readonly WorkspaceOperationFailureCode[];
const RUN_PREPARATION_REFUSALS = ["workspace_secrets_prepare_failed", "workspace_skill_bundle_invalid", "workspace_skill_bundle_limit_exceeded",
  "workspace_skill_conflict", "workspace_skill_run_stale", "workspace_skills_prepare_failed", ...SECRET_ENVIRONMENT_REFUSALS] as const satisfies readonly WorkspaceOperationFailureCode[];

/** What the model reads when a command's cleanup obligation could not be recorded before dispatch: nothing was sent. */
const WORKSPACE_COMMAND_NOT_RECORDED = "This command was not sent: the Workspace could not record it first, so nothing ran. " +
  "Sending it again is safe; tell the user if this keeps happening.";

/** One run's Skills or environment could not be prepared: nothing of its call was dispatched, and the guest other runs share is intact. */
function runPreparationRefusal(error: unknown): (typeof RUN_PREPARATION_REFUSALS)[number] | undefined {
  return error instanceof WorkspaceRuntimeError ? RUN_PREPARATION_REFUSALS.find((code) => code === error.code) : undefined;
}

function isSecretEnvironmentRefusal(error: unknown): boolean {
  return error instanceof WorkspaceRuntimeError && SECRET_ENVIRONMENT_REFUSALS.some((code) => code === error.code);
}

function activityErrorCode(code: WorkspaceRuntimeError["code"]): WorkspaceErrorCode {
  if (isWorkspaceErrorCode(code)) return code;
  if (code === "workspace_operation_stale") return "workspace_busy";
  if (code === "workspace_session_lost_before_dispatch") return "workspace_session_lost";
  return "workspace_runtime_unavailable";
}

function exactBinding(
  binding: WorkspaceExecutionBinding,
  workspace: NormalizedRunWorkspace
): boolean {
  return binding.imageRef === workspace.imageRef &&
    binding.internetEnabled === workspace.internetEnabled &&
    binding.mcpVersion === workspace.mcpVersion &&
    binding.outputDirectory === workspace.outputDirectory &&
    binding.runtimeVersion === workspace.runtimeVersion &&
    binding.sessionId === workspace.sessionId &&
    binding.toolCatalogHash === workspace.toolCatalogHash;
}

function outputStorageKey(binding: WorkspaceExecutionBinding, output: WorkspaceOutputStream, token: string): string {
  const pathHash = createHash("sha256").update(output.relativePath).digest("hex");
  return `${binding.userId}/workspace-outputs/${binding.runId}/${token}/${pathHash}-${output.checksum}`;
}

async function objectMatches(
  storage: StorageAdapter,
  storageKey: string,
  output: WorkspaceOutputStream,
  signal?: AbortSignal,
  expectMissing = false
): Promise<boolean> {
  if (!storage.inspectObject) return false;
  try {
    const inspected = await storage.inspectObject(storageKey, {
      expectMissing,
      maxBytes: output.byteSize,
      sampleBytes: 1,
      signal
    });
    return inspected.byteSize === output.byteSize && inspected.checksum === output.checksum;
  } catch {
    return false;
  }
}

const EXEC_SESSION_TOOLS = new Set<string>(WORKSPACE_EXEC_SESSION_TOOL_NAMES);
/**
 * Settlement and handoff share one browser autosave window, sized for the
 * aggregate state budget. States committed before it ends remain saved and an
 * unfinished save is recorded in the run's visible autosave outcome.
 */
const BROWSER_SESSION_SAVE_TIMEOUT_MS = 30_000;
/** One agent stop of a run in a shared VM, its proof included (`agentProcessGuest.ts`). */
const WORKSPACE_AGENT_STOP_WAIT_MS = 20_000;
/** How long an agent's turn end waits for its browser slot's release in the guest. */
export const WORKSPACE_BROWSER_RELEASE_WAIT_MS = 3_000;

function isExecSessionTool(name: string): boolean {
  return EXEC_SESSION_TOOLS.has(name);
}

function executionErrorResult(
  call: ModelToolCall,
  text: string,
  code: "operation_failed" | "workspace_shell_syntax_requires_shell" | WorkspaceOperationFailureCode = "operation_failed"
): ToolExecutionResult {
  return retainWorkspaceResultCode({
    callId: call.id,
    content: [{ text: JSON.stringify({ error: { code, message: text }, ok: false }), type: "text" }],
    name: call.name,
    rawPreview: { truncated: false },
    status: "error"
  }, code);
}

function withActivity(
  result: ToolExecutionResult,
  entry: ThreadWorkspaceActivityEntry | null
): ToolExecutionResult {
  return inheritWorkspaceResultCode(result, entry
    ? { ...result, artifacts: [...(result.artifacts ?? []), workspaceActivityEvent(entry)] }
    : result);
}

function resultFromRuntime(call: ModelToolCall, result: WorkspaceToolResult, secretMasked = false): ToolExecutionResult {
  const content: ToolExecutionResult["content"] = [];
  for (const entry of result.content) {
    if (entry.type === "text" && typeof entry.text === "string") {
      content.push({ text: entry.text, type: "text" });
    } else if (entry.type === "json") {
      content.push({ type: "json", value: entry.value });
    }
  }
  const projected: ToolExecutionResult = {
    callId: call.id,
    content,
    name: call.name,
    rawPreview: {
      ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
      ...(result.originalByteCount === undefined
        ? {}
        : { originalByteCount: result.originalByteCount }),
      // Content-free: tells activity that the run's code bearer was masked.
      ...(secretMasked ? { secretMasked: true } : {}),
      truncated: result.truncated === true
    },
    status: result.status
  };
  return inheritWorkspaceFailureCause(result, result.errorCode ? retainWorkspaceResultCode(projected, result.errorCode) : projected);
}

/**
 * One compact, content-free line for the model about the MCP calls the
 * command's code made, and the same facts for activity. Never arguments,
 * results or endpoints.
 */
function withCodeCallSummary(result: ToolExecutionResult, summary: WorkspaceCodeCallSummary | null): ToolExecutionResult {
  if (!summary) return result;
  return inheritWorkspaceResultCode(result, {
    ...result,
    content: [...result.content, { text: workspaceCodeCallSummaryLine(summary), type: "text" }],
    rawPreview: { ...result.rawPreview, codeMcp: workspaceCodeCallActivity(summary) }
  });
}

function codeCallSignature(summary: WorkspaceCodeCallSummary): string {
  return `${summary.calls}:${summary.failed}:${summary.unknown}:${summary.refused}`;
}

export function createWorkspaceCoordinator(input: Readonly<{
  config: WorkspaceConfig;
  /** One export attempt's lease (default `WORKSPACE_EXPORT_LEASE_MS`); it also bounds that attempt's database retries. */
  exportLeaseMs?: number;
  /**
   * Other runs attached to a shared session ended when a run's unknown execution forced the VM to stop: they end
   * as interrupted, with Continue (wired to the run pipeline's stop; their next guest call is refused regardless).
   */
  onAttachedRunsInterrupted?(input: Readonly<{ chatId: string; runIds: readonly string[]; userId: string }>): Promise<void>;
  registry: WorkspaceExecutionRegistry;
  repository: WorkspaceCoordinatorRepository;
  /** Credentials of a run's frozen proxies, delivered to its VM with the secrets; absent, a run's proxies read as unavailable. */
  runProxies?: RunProxies;
  runtime: WorkspaceRuntime;
  skills?: WorkspaceSkillBundles;
  storage: StorageAdapter;
}>): WorkspaceCoordinator {
  const exportLeaseMs = input.exportLeaseMs ?? WORKSPACE_EXPORT_LEASE_MS;
  const initializing = new Map<string, Promise<WorkspaceExecutionBinding>>();
  const initialized = new Map<string, WorkspaceExecutionBinding>();
  const skillPlans = new Map<string, WorkspaceSkillPlan>();
  // Projection state for the activity timeline: original inbox filenames per
  // guest path and bounded output buffers per long-lived execution.
  const inboxNamesByRun = new Map<string, Map<string, string>>();
  const execOutputsByRun = new Map<string, Map<string, ExecOutputBuffer>>();
  const activityTextByRun = new Map<string, WorkspaceActivityText>();
  const outputMaskByRun = new Map<string, WorkspaceSecretOutputMask>();
  // Exec sessions report their code calls on the first poll that changes them.
  const reportedCodeCallsByRun = new Map<string, Map<string, string>>();
  const lifecycleOrdinal = new Map<string, number>();
  let recoveryCursor: WorkspaceExportRecoveryCursor | undefined;
  let recoveryScanBefore: Date | undefined;
  let recoveryWork: Promise<Readonly<{ attempted: number; completed: number }>> | null = null;

  function nextLifecycleOrdinal(runId: string): number {
    const value = (lifecycleOrdinal.get(runId) ?? 0) + 1;
    lifecycleOrdinal.set(runId, value);
    return value;
  }

  function forgetRun(runId: string): void {
    initializing.delete(runId);
    initialized.delete(runId);
    skillPlans.delete(runId);
    inboxNamesByRun.delete(runId);
    execOutputsByRun.delete(runId);
    activityTextByRun.delete(runId);
    outputMaskByRun.delete(runId);
    reportedCodeCallsByRun.delete(runId);
    lifecycleOrdinal.delete(runId);
  }

  /**
   * MCP from guest code: the run environment of this initialization (a fresh
   * bearer with the relay origin, or why there is none). A failure grants
   * nothing and leaves the Workspace usable; a stale operation still fails.
   */
  async function issueCodeGrant(binding: WorkspaceExecutionBinding): Promise<WorkspaceCodeGrantIssue | null> {
    if (!input.repository.issueCodeGrant) return null;
    try {
      return await input.repository.issueCodeGrant(binding);
    } catch (error) {
      if (error instanceof WorkspaceRuntimeError) throw error;
      logEvent("runtime_lifecycle", { subsystem: "workspace", stage: "prepare", outcome: "degraded",
        code: "workspace_code_grant_unavailable", prisma_code: databaseFailureCode(error), action: "degrade" });
      return { environment: { [WORKSPACE_CODE_UNAVAILABLE_ENV]: "gateway_unavailable" } };
    }
  }

  async function revokeCodeGrant(runId: string): Promise<void> {
    await input.repository.revokeCodeGrant?.({ runId }).catch((error: unknown) => {
      logEvent("runtime_lifecycle", { subsystem: "workspace", stage: "release", outcome: "failed",
        code: "workspace_code_grant_unavailable", prisma_code: databaseFailureCode(error), action: "skip" });
    });
  }

  /** Every code call of an accepted sandbox tool call; exec polls report only changes. */
  async function codeCallSummary(runId: string, toolCallId: string | null, onlyChanges: boolean): Promise<WorkspaceCodeCallSummary | null> {
    if (!toolCallId || !input.repository.codeCallSummary) return null;
    const summary = await input.repository.codeCallSummary({ runId, toolCallId }).catch(() => null);
    if (!summary) return null;
    const reported = reportedCodeCallsByRun.get(runId) ?? new Map<string, string>();
    reportedCodeCallsByRun.set(runId, reported);
    const signature = codeCallSignature(summary);
    if (onlyChanges && reported.get(toolCallId) === signature) return null;
    reported.set(toolCallId, signature);
    return summary;
  }

  function activityWindow(): Readonly<{ expiresAt: Date; lastActiveAt: Date }> {
    const lastActiveAt = new Date();
    return {
      expiresAt: new Date(lastActiveAt.getTime() + input.config.retentionSeconds * 1_000),
      lastActiveAt
    };
  }

  async function requireBinding(
    runId: string,
    userId: string,
    workspace: NormalizedRunWorkspace
  ): Promise<WorkspaceExecutionBinding> {
    const binding = await input.repository.binding({ runId, userId });
    if (!binding || !exactBinding(binding, workspace)) {
      throw new WorkspaceRuntimeError("workspace_runtime_incompatible");
    }
    if (!runHoldsOperation(binding, runId)) throw new WorkspaceRuntimeError("workspace_operation_stale");
    ownedOperation(binding);
    return binding;
  }

  async function stageInputs(binding: WorkspaceExecutionBinding, signal?: AbortSignal, onActivity?: WorkspaceActivityListener, requiredImageId?: string) {
    if (!binding.runtimeSandboxId) throw new WorkspaceRuntimeError("workspace_runtime_unavailable");
    signal?.throwIfAborted();
    const lifecycle = (entry: Parameters<typeof workspaceLifecycleActivity>[0]) =>
      onActivity?.(workspaceLifecycleActivity(entry)).catch(() => undefined) ?? Promise.resolve();
    const attachments = await input.repository.attachments(binding);
    if (requiredImageId && !attachments.some(attachment => attachment.attachmentId === requiredImageId && attachment.kind === "image")) {
      throw new WorkspaceRuntimeError("workspace_attachment_unavailable");
    }
    const prepareStartedAt = new Date();
    const prepareOrdinal = nextLifecycleOrdinal(binding.runId);
    const entries = attachments.map((attachment) => ({
      attachmentId: attachment.attachmentId,
      byteSize: attachment.byteSize,
      checksum: attachment.checksum,
      createdAt: attachment.createdAt,
      kind: attachment.kind,
      messageId: attachment.messageId,
      mimeType: attachment.mimeType,
      originalName: attachment.fileName,
      source: attachment.origin === "WORKSPACE_OUTPUT" || attachment.origin === "IMAGE_OUTPUT" ? "export" : "upload",
      sandboxPath: workspaceAttachmentPath({
        attachmentId: attachment.attachmentId,
        messageId: attachment.messageId,
        originalName: attachment.fileName
      }),
      storageKey: attachment.storageKey
    }));
    // Incremental staging: the guest index says which originals already
    // exist as intact files; only missing or changed ones are read from
    // private storage and written again. A fresh or recreated sandbox
    // has no index and receives everything.
    const staged = await input.runtime.listStagedAttachments({
      attachments: entries.map(({ attachmentId, byteSize, checksum, sandboxPath }) => ({ attachmentId, byteSize, checksum, sandboxPath })),
      runtimeSandboxId: binding.runtimeSandboxId,
      operation: ownedOperation(binding), sessionId: binding.sessionId,
      signal
    }).catch(() => []);
    const missing = entries.filter(entry => !staged.some((candidate) =>
        candidate.attachmentId === entry.attachmentId &&
        candidate.byteSize === entry.byteSize &&
        candidate.checksum === entry.checksum &&
        candidate.sandboxPath === entry.sandboxPath));
    if (missing.reduce((sum, entry) => sum + entry.byteSize, 0) + 16 * 1024 * 1024 > input.config.diskMiB * 1024 * 1024) {
      throw new WorkspaceRuntimeError("workspace_storage_full");
    }
    // Originals open lazily, one storage connection at a time, as the runtime
    // consumes them; opening every body up front exhausted the shared pool.
    const acquisition = createWorkspaceAttachmentAcquisition({ signal, storage: input.storage });
    const streams: WorkspaceAttachmentStream[] = missing.map((entry) => ({
      attachmentId: entry.attachmentId,
      body: acquisition.body(entry),
      byteSize: entry.byteSize,
      checksum: entry.checksum,
      kind: entry.kind,
      messageId: entry.messageId,
      mimeType: entry.mimeType,
      originalName: entry.originalName,
      sandboxPath: entry.sandboxPath
    }));
    // Only originals that actually transfer are "prepared"; an unchanged
    // inbox produces no row at all.
    if (streams.length > 0) {
      await lifecycle({
        count: streams.length,
        kind: "attachments_prepare",
        ordinal: prepareOrdinal,
        phase: "running",
        runId: binding.runId,
        startedAt: prepareStartedAt
      });
    }
    const byMessage = new Map<string, typeof entries>();
    for (const entry of entries) {
      const values = byMessage.get(entry.messageId) ?? [];
      values.push(entry);
      byMessage.set(entry.messageId, values);
    }
    const project = (entry: (typeof entries)[number]) => ({
      attachmentId: entry.attachmentId,
      byteSize: entry.byteSize,
      checksum: entry.checksum,
      createdAt: entry.createdAt,
      kind: entry.kind,
      mimeType: entry.mimeType,
      originalName: entry.originalName,
      messageId: entry.messageId,
      source: entry.source,
      sandboxPath: entry.sandboxPath
    });
    // The index, every message manifest, and the current run's output
    // directory are always rewritten so the guest view stays complete.
    try {
      await input.runtime.stageAttachments({
        attachments: streams,
        inboxIndex: {
          attachments: entries.map(project),
          manifests: [...byMessage.keys()].sort().map((messageId) => ({
            messageId,
            path: workspaceMessageManifestPath(messageId)
          })),
          version: 1
        },
        manifests: [...byMessage.entries()].map(([messageId, values]) => ({
          body: { attachments: values.map(project), messageId, version: 1 },
          messageId
        })),
        outputDirectory: binding.outputDirectory,
        runtimeSandboxId: binding.runtimeSandboxId,
        operation: ownedOperation(binding), sessionId: binding.sessionId,
        signal
      });
      if (signal?.aborted) throw new WorkspaceRuntimeError("workspace_tool_cancelled");
    } catch (error) {
      // A runtime reports a failed body as its own transport error; the
      // acquisition knows whether storage was missing, stalled or cancelled.
      const failure = acquisition.failure() ?? error;
      if (streams.length > 0) {
        await lifecycle({
          ...(signal?.aborted ? {} : { errorCode: activityErrorCode(runtimeCode(failure)) }),
          count: streams.length,
          durationMs: Date.now() - prepareStartedAt.getTime(),
          kind: "attachments_prepare",
          ordinal: prepareOrdinal,
          phase: signal?.aborted ? "cancelled" : "failed",
          runId: binding.runId,
          startedAt: prepareStartedAt
        });
      }
      throw failure;
    } finally {
      await acquisition.close();
    }
    inboxNamesByRun.set(
      binding.runId,
      new Map(entries.map((entry) => [entry.sandboxPath, entry.originalName]))
    );
    if (streams.length > 0) {
      await lifecycle({
        count: streams.length,
        durationMs: Date.now() - prepareStartedAt.getTime(),
        kind: "attachments_prepare",
        ordinal: prepareOrdinal,
        phase: "succeeded",
        runId: binding.runId,
        startedAt: prepareStartedAt
      });
    }
    return entries;
  }

  async function initialize(
    binding: WorkspaceExecutionBinding,
    purpose: "execution" | "export",
    signal?: AbortSignal,
    onActivity?: WorkspaceActivityListener,
    predecessor?: WorkspaceOperation,
    browserEnvironment: Readonly<Record<string, string>> = {}
  ): Promise<WorkspaceExecutionBinding> {
    ownedOperation(binding);
    const ready = initialized.get(binding.runId);
    if (
      ready &&
      ready.operationGeneration === binding.operationGeneration &&
      ready.operationOwner === binding.operationOwner &&
      ready.runtimeSandboxId !== null &&
      ready.runtimeSandboxId === binding.runtimeSandboxId &&
      (purpose === "export" || skillPlans.has(binding.runId))
    ) {
      return ready;
    }
    const pending = initializing.get(binding.runId);
    if (pending) {
      const resolved = await pending;
      if (purpose === "export" || skillPlans.has(binding.runId)) return resolved;
      return initialize(resolved, purpose, signal, onActivity, undefined, browserEnvironment);
    }
    skillPlans.delete(binding.runId);
    const operation = (async () => {
      if (!await input.repository.markGuestUsed(binding)) throw new WorkspaceRuntimeError("workspace_operation_stale");
      const startedAt = new Date();
      const startOrdinal = nextLifecycleOrdinal(binding.runId);
      const lifecycle = (entry: Parameters<typeof workspaceLifecycleActivity>[0]) =>
        onActivity?.(workspaceLifecycleActivity(entry)).catch(() => undefined) ?? Promise.resolve();
      await lifecycle({
        kind: "workspace_start",
        ordinal: startOrdinal,
        phase: "running",
        runId: binding.runId,
        startedAt
      });
      if (!(await input.repository.markSessionStarting({
        ...activityWindow(),
        operation: ownedOperation(binding), sessionId: binding.sessionId
      }))) {
        throw new WorkspaceRuntimeError("workspace_session_lost");
      }
      try {
        // VM create or start and the continuation restore run one at a time for the session, beside the exec calls of
        // the other runs attached to it.
        const session = await withWorkspaceSessionExclusive(binding.sessionId, signal, async () => {
          const started = await input.runtime.ensureSession({
            cpus: input.config.cpus,
            diskMiB: input.config.diskMiB,
            imageRef: binding.imageRef,
            internetEnabled: binding.internetEnabled,
            memoryMiB: input.config.memoryMiB,
            runtimeSandboxId: binding.runtimeSandboxId,
            sandboxName: binding.sandboxName,
            operation: ownedOperation(binding), ...(predecessor ? { predecessor } : {}), sessionId: binding.sessionId,
            signal
          }).catch((error: unknown) => {
            throw error instanceof WorkspaceRuntimeError && error.code === "workspace_session_lost" ? new WorkspaceSandboxMissing() : error;
          });
          const continuationSeed = await input.repository.claimContinuationSeed?.({
            chatId: binding.chatId, operation: ownedOperation(binding), sessionId: binding.sessionId
          });
          if (continuationSeed) {
            // A scheduled task's carried files never give way to an empty project:
            // the claim is released with its archive kept for a later run.
            const releaseRequired = async () => {
              if (!await input.repository.settleContinuationSeed?.({ id: continuationSeed.id, token: continuationSeed.token,
                status: "TRANSFERRED" })) throw new WorkspaceRuntimeError("workspace_execution_cleanup_failed");
              throw new WorkspaceRuntimeError("workspace_carryover_unavailable");
            };
            if (!input.runtime.restoreProjectArchive) {
              if (continuationSeed.required) await releaseRequired();
              await input.repository.settleContinuationSeed?.({ id: continuationSeed.id, token: continuationSeed.token,
                status: "FAILED", failureCode: "workspace_archive_restore_failed" });
              throw new WorkspaceRuntimeError("workspace_archive_restore_failed");
            }
            let restored = false;
            try {
              const archive = await getStoredObjectStream(input.storage, continuationSeed.storageKey, {
                maxBytes: input.config.outputTotalMaxBytes, signal
              });
              if (archive.byteSize !== continuationSeed.byteSize) {
                await archive.body.cancel().catch(() => undefined);
                throw new WorkspaceRuntimeError("workspace_archive_invalid");
              }
              await input.runtime.restoreProjectArchive({ archive: archive.body, byteSize: continuationSeed.byteSize,
                checksum: continuationSeed.checksum, runtimeSandboxId: started.runtimeSandboxId,
                operation: ownedOperation(binding), sessionId: binding.sessionId, signal });
              restored = true;
            } catch (error) {
              // Restore is transactional at the runtime boundary: it validates
              // before touching the project and removes its own staging. Only an
              // unproven cleanup keeps the claim, so lease expiry retries it;
              // otherwise the original bytes are never retried automatically.
              if (error instanceof WorkspaceRuntimeError && error.code === "workspace_execution_cleanup_failed") throw error;
              if (continuationSeed.required) await releaseRequired();
              if (!await input.repository.settleContinuationSeed?.({ id: continuationSeed.id, token: continuationSeed.token,
                status: "FAILED", failureCode: error instanceof WorkspaceRuntimeError ? error.code : "workspace_archive_restore_failed" })) {
                throw new WorkspaceRuntimeError("workspace_execution_cleanup_failed");
              }
            }
            // A lost settlement response can already have committed RESTORED.
            // Never erase proven files because a database acknowledgement failed.
            if (restored && !await input.repository.settleContinuationSeed?.({
              id: continuationSeed.id, token: continuationSeed.token, status: "RESTORED"
            })) throw new WorkspaceRuntimeError("workspace_operation_stale");
          }
          return started;
        });
        if (!(await input.repository.markSessionRunning({
          ...activityWindow(),
          runtimeSandboxId: session.runtimeSandboxId,
          operation: ownedOperation(binding), sessionId: binding.sessionId
        }))) {
          throw new WorkspaceRuntimeError("workspace_session_lost");
        }
        await lifecycle({
          durationMs: Date.now() - startedAt.getTime(),
          kind: "workspace_start",
          ordinal: startOrdinal,
          phase: "succeeded",
          runId: binding.runId,
          startedAt
        });
        try {
          const secrets = await input.repository.personalSecrets(binding);
          // Only an execution initialization of the run itself mints guest-code
          // MCP authority. It travels in the same run-bound managed environment. Saved
          // secret values are not masked (operator decision 2026-10-22,
          // `agent_docs/SECURITY.md`); this run-scoped bearer is an AIQSA
          // credential, so its exact value stays masked in output and activity.
          const code = purpose === "execution" ? await issueCodeGrant(binding) : null;
          const matches: WorkspaceSecretMatch[] = code?.token ? [{ name: WORKSPACE_CODE_TOKEN_ENV, value: code.token }] : [];
          activityTextByRun.set(binding.runId, new WorkspaceActivityText(matches));
          outputMaskByRun.set(binding.runId, new WorkspaceSecretOutputMask(matches));
          // The run's admitted browser language and time zone ride in the same environment.
          const runEnvironment = purpose === "execution" ? { ...code?.environment, ...browserEnvironment } : {};
          // Only an execution with internet needs them: Off denies a proxy too, so no password reaches that VM. A store that cannot
          // load them leaves every proxy unavailable, so a site that matches one fails visibly and never goes direct.
          const planned = purpose === "execution" && binding.internetEnabled ? await input.repository.runProxyPlan(binding) : null;
          const frozen = planned?.plan ?? null;
          const proxyPlan = planned ? { generation: planned.generation, proxies: frozen ? workspaceRunProxies(frozen, await input.runProxies?.load({ plan: frozen, userId: binding.userId }).catch(() => null) ??
            { connections: [], unavailable: frozen.entries.filter((entry) => entry.active).map(({ id, name }) => ({ code: PROXY_UNAVAILABLE_CODE, id, name })) }) : [] } : null;
          // Each install rewrites the guest's one environment file, so two at once would lose a run's entry. The wait
          // for the other run touches no guest, so a cancellation here stops nothing.
          await withWorkspaceSessionExclusive(binding.sessionId, signal, () => input.runtime.syncPersonalSecrets({
            secrets, modelRunId: binding.runId, agent: runAgent(binding),
            ...(Object.keys(runEnvironment).length > 0 ? { runEnvironment } : {}),
            ...(proxyPlan ? { proxyPlan } : {}),
            // Unattended runs keep the chat's package cache bounded; interactive ones are left alone.
            ...(purpose === "execution" && binding.scheduled ? { boundUvCache: true } : {}),
            runtimeSandboxId: session.runtimeSandboxId, operation: ownedOperation(binding), sessionId: binding.sessionId, signal
          }));
        } catch (error) {
          if (error instanceof WorkspaceRuntimeError) throw error;
          throw new WorkspaceRuntimeError("workspace_secrets_prepare_failed");
        }
        await stageInputs({ ...binding, runtimeSandboxId: session.runtimeSandboxId }, signal, onActivity);
        // Export settles an accepted output obligation, including after access
        // revocation. It must not authorize or redeliver Skill instructions.
        if (purpose === "execution") {
          const skillPlan = input.skills ? await input.skills.plan({ runId: binding.runId, userId: binding.userId })
            : { initial: [], manifestHash: hashCanonicalMcpValue({ version: 1, skills: [] }) };
          const skillIdentity = { modelRunId: binding.runId, manifestHash: skillPlan.manifestHash,
            runtimeSandboxId: session.runtimeSandboxId, operation: ownedOperation(binding), sessionId: binding.sessionId, signal };
          const skillState = await input.runtime.prepareSkillRun({ ...skillIdentity, initial: skillPlan.initial });
          // The guest's durable marker is authoritative after app/runner restart.
          // Replaying a settled load must preserve edits in that same guest.
          if (skillState.state !== "ready") {
            for (const expected of skillPlan.initial) {
              const archive = await input.skills!.archive({ runId: binding.runId, userId: binding.userId, alias: expected.alias, signal });
              if (hashCanonicalMcpValue(archive.bundle) !== hashCanonicalMcpValue(expected)) {
                await archive.archive.cancel().catch(() => undefined);
                throw new WorkspaceRuntimeError("workspace_skill_bundle_invalid");
              }
              const installed = await input.runtime.installSkillBundle({ ...skillIdentity, ...archive });
              if (installed.workspacePath !== workspaceSkillPath(expected.alias)) throw new WorkspaceRuntimeError("workspace_skill_bundle_invalid");
            }
            await input.runtime.completeSkillRunPreparation(skillIdentity);
          }
          skillPlans.set(binding.runId, skillPlan);
        }
        const catalog = await input.runtime.loadBoundTools({
          runtimeSandboxId: session.runtimeSandboxId,
          operation: ownedOperation(binding), sessionId: binding.sessionId,
          signal
        });
        if (
          catalog.hash !== binding.toolCatalogHash ||
          catalog.mcpVersion !== binding.mcpVersion ||
          catalog.runtimeVersion !== binding.runtimeVersion ||
          hashCanonicalMcpValue(catalog.tools) !== hashCanonicalMcpValue(binding.toolDefinitions)
        ) {
          throw new WorkspaceRuntimeError("workspace_runtime_incompatible");
        }
        const readyBinding = {
          ...binding,
          runtimeSandboxId: session.runtimeSandboxId,
          sessionState: "RUNNING"
        };
        initialized.set(binding.runId, readyBinding);
        return readyBinding;
      } catch (error) {
        initialized.delete(binding.runId);
        // A cancelled turn is not a runtime failure: the row keeps its
        // CREATING/RUNNING state so terminal settlement can resolve it, and a
        // sandbox that did get created is reconnected by name on the next turn.
        if (
          signal?.aborted ||
          (error instanceof WorkspaceRuntimeError && error.code === "workspace_tool_cancelled")
        ) {
          await lifecycle({
            kind: "workspace_start",
            ordinal: startOrdinal,
            phase: "cancelled",
            runId: binding.runId,
            startedAt
          });
          throw new WorkspaceRuntimeError("workspace_tool_cancelled");
        }
        await lifecycle({
          errorCode: activityErrorCode(runtimeCode(error)),
          kind: "workspace_start",
          ordinal: startOrdinal,
          phase: "failed",
          runId: binding.runId,
          startedAt
        });
        let lostOperation: WorkspaceOperation | null = null;
        // An export confirms a loss itself, only through a second lookup within its lease.
        if (
          purpose === "execution" &&
          error instanceof WorkspaceRuntimeError &&
          error.code === "workspace_session_lost" &&
          binding.runtimeSandboxId
        ) {
          const others = await otherAttachedRuns(binding);
          lostOperation = await input.repository.markSessionLost({
            runId: binding.runId, runtimeSandboxId: binding.runtimeSandboxId,
            operation: ownedOperation(binding), sessionId: binding.sessionId
          }).catch(() => null);
          if (lostOperation) await interruptAttachedRuns(binding, others);
        }
        if (!runPreparationRefusal(error)) {
          await input.repository.markSessionFailed({
            code: runtimeCode(error),
            operation: ownedOperation(binding), sessionId: binding.sessionId
          }).catch(() => undefined);
        }
        if (lostOperation) throw new WorkspaceConfirmedSessionLoss(lostOperation);
        throw error;
      }
    })().finally(() => initializing.delete(binding.runId));
    initializing.set(binding.runId, operation);
    return operation;
  }

  async function initializeWithLostSessionRecovery(
    binding: WorkspaceExecutionBinding,
    workspace: NormalizedRunWorkspace,
    signal?: AbortSignal,
    onActivity?: WorkspaceActivityListener
  ): Promise<Readonly<{ binding: WorkspaceExecutionBinding; recreated: boolean }>> {
    let recreated = binding.runtimeSandboxId === null && binding.sessionErrorCode === "workspace_session_lost";
    let ready: WorkspaceExecutionBinding;
    const browserEnvironment = workspaceBrowserEnvironment(workspace.browser);
    try {
      ready = await initialize(binding, "execution", signal, onActivity, undefined, browserEnvironment);
    } catch (error) {
      if (
        !(error instanceof WorkspaceRuntimeError) ||
        error.code !== "workspace_session_lost" ||
        !binding.runtimeSandboxId
      ) {
        throw error;
      }
      const fresh = await requireBinding(binding.runId, binding.userId, workspace);
      if (fresh.runtimeSandboxId !== null) throw error;
      ready = await initialize(fresh, "execution", signal, onActivity, undefined, browserEnvironment);
      recreated = true;
    }
    if (recreated) {
      // Loss may have been confirmed by the previous answer's handoff.
      await onActivity?.(workspaceLifecycleActivity({
        kind: "workspace_recreated",
        ordinal: nextLifecycleOrdinal(binding.runId),
        phase: "succeeded",
        runId: binding.runId,
        startedAt: new Date()
      })).catch(() => undefined);
    }
    return { binding: ready, recreated };
  }

  const SHELL_SYNTAX = /&&|\|\||[|;<>`$\n]|\s/u;
  // Commands whose own `env` reaches the guest; a few reserved names are named back, bounded.
  const ENV_TOOLS = new Set(["sandbox_shell", "sandbox_exec", "sandbox_exec_start"]);
  const reservedEnvNames = (env: unknown): string[] => env && typeof env === "object" && !Array.isArray(env)
    ? Object.keys(env).filter(isReservedWorkspaceEnvName).slice(0, 5).map((name) => name.slice(0, 64)) : [];

  function projectionState(runId: string): Map<string, ExecOutputBuffer> {
    const existing = execOutputsByRun.get(runId);
    if (existing) return existing;
    const created = new Map<string, ExecOutputBuffer>();
    execOutputsByRun.set(runId, created);
    return created;
  }

  async function quiesceRun(
    binding: WorkspaceExecutionBinding,
    signal?: AbortSignal
  ): Promise<WorkspaceQuiescence> {
    if (!binding.runtimeSandboxId) {
      if (binding.sessionState === "CREATING" || binding.sessionState === "FAILED") {
        // An aborted remote bootstrap can have acquired a VM without returning
        // its identity. The runner retains that exact handle and waits for its
        // accepted initializer before acknowledging this cleanup.
        try {
          await input.runtime.stopSession({ runtimeSandboxId: null, operation: ownedOperation(binding), sessionId: binding.sessionId });
        } catch {
          return { proven: false, stoppedVm: false, failureCode: "workspace_execution_stop_failed" };
        }
      }
      return { proven: true, stoppedVm: false };
    }
    return quiesceWorkspaceExecutions({
      unregisteredCommands: await input.repository.unregisteredCommands({ runId: binding.runId }),
      modelRunId: binding.runId,
      registry: input.registry,
      runtime: input.runtime,
      runtimeSandboxId: binding.runtimeSandboxId,
      operation: ownedOperation(binding), sessionId: binding.sessionId,
      signal
    });
  }

  /** The other active runs attached under the binding's shared run operation. */
  async function otherAttachedRuns(binding: WorkspaceExecutionBinding): Promise<readonly string[]> {
    if (!isWorkspaceRunOperation(binding.operationOwner)) return [];
    return (await input.repository.attachedRuns?.(binding).catch(() => null) ?? [])
      .filter((run) => run.active && run.modelRunId !== binding.runId).map((run) => run.modelRunId);
  }

  /** Runs whose processes a VM stop or a lost disk ended under them end as interrupted, never silently. */
  async function interruptAttachedRuns(binding: WorkspaceExecutionBinding, runIds: readonly string[]): Promise<void> {
    if (runIds.length === 0) return;
    await input.onAttachedRunsInterrupted?.({ chatId: binding.chatId, runIds, userId: binding.userId }).catch((error: unknown) =>
      logEvent("runtime_lifecycle", { error, subsystem: "workspace", stage: "settle", outcome: "failed",
        code: "workspace_attached_runs_interrupt_failed", action: "skip" }));
  }

  /**
   * Stops this run's guest processes in a VM other attached runs keep using, with the runner's proof
   * (`terminateAgentProcesses`, per agent id of the run): its long-lived executions are ended through their handles
   * first, then every process of its agents goes. False proves nothing, and the caller stops the VM.
   */
  async function stopRunProcesses(binding: WorkspaceExecutionBinding): Promise<boolean> {
    if (!binding.runtimeSandboxId) return true;
    if (!input.runtime.terminateAgentProcesses || !input.repository.runAgentIds) return false;
    const scope = { operation: ownedOperation(binding), runtimeSandboxId: binding.runtimeSandboxId, sessionId: binding.sessionId };
    const agentIds = await input.repository.runAgentIds({ runId: binding.runId }).catch(() => null);
    if (!agentIds || agentIds.length === 0) return false;
    const open = await input.registry.listOpen({ modelRunId: binding.runId, operation: scope.operation, sessionId: binding.sessionId })
      .catch(() => null);
    const handles = open?.filter((execution) => !isWorkspaceSyncCleanupId(execution.runtimeExecSessionId)) ?? [];
    if (handles.length > 0) {
      // Their outcome is not the proof; it only releases the runtime's handles before the agent stop.
      await input.runtime.terminateExecutions({ ...scope, executions: handles.map((execution) => ({
        modelRunId: execution.modelRunId, runtimeExecSessionId: execution.runtimeExecSessionId })) }).catch(() => null);
    }
    for (const agentId of agentIds) {
      const stopped = await input.runtime.terminateAgentProcesses({ ...scope, agentId, signal: AbortSignal.timeout(WORKSPACE_AGENT_STOP_WAIT_MS) })
        .catch(() => ({ outcome: "unknown" as const }));
      if (stopped.outcome !== "closed") return false;
    }
    return true;
  }

  async function persistBrowserSessions(binding: WorkspaceExecutionBinding, signal: AbortSignal, handoffToken?: string): Promise<void> {
    if (!binding.runtimeSandboxId || !binding.operationOwner) return;
    let collection: Awaited<ReturnType<WorkspaceRuntime["collectBrowserSessions"]>> | null = null;
    try {
      try {
        collection = await input.runtime.collectBrowserSessions({ modelRunId: binding.runId, runtimeSandboxId: binding.runtimeSandboxId,
          operation: ownedOperation(binding), sessionId: binding.sessionId, signal });
      } catch {
        collection = null;
      }
      // States stream one at a time into the store after it authorizes this
      // run; an expired deadline is recorded there as an unfinished save.
      const report = await input.repository.saveBrowserSessions({
        files: collection ? readWorkspaceBrowserCollection(collection, signal) : [],
        skipped: collection ? collection.skipped : signal.aborted ? [] : ["browser_session_read_failed"],
        runId: binding.runId, userId: binding.userId, sessionId: binding.sessionId, runtimeSandboxId: binding.runtimeSandboxId,
        operation: ownedOperation(binding), handoffToken, signal
      });
      if (report?.failure) {
        logEvent("runtime_lifecycle", { subsystem: "workspace", stage: "write", outcome: "failed",
          code: "workspace_browser_session_save_failed", action: "skip" });
      }
    } catch (error) {
      // Cache failure must not fail an otherwise completed task or expose file data.
      logEvent("runtime_lifecycle", { error, subsystem: "workspace", stage: "write", outcome: "failed",
        code: "workspace_browser_session_save_failed", prisma_code: databaseFailureCode(error), action: "skip" });
    } finally {
      if (collection) {
        await Promise.allSettled(collection.files.map((file) => file.body.cancel()));
        for (const batchId of new Set(collection.files.flatMap((file) => file.batchId ? [file.batchId] : []))) {
          await input.runtime.releaseOutputs?.({ batchId, operation: ownedOperation(binding), runtimeSandboxId: binding.runtimeSandboxId,
            sessionId: binding.sessionId, signal: AbortSignal.timeout(2_000) }).catch(() => undefined);
        }
      }
    }
  }

  async function ownedExecution(
    binding: WorkspaceExecutionBinding,
    execSessionId: unknown
  ): Promise<WorkspaceExecutionRecord | null> {
    if (typeof execSessionId !== "string") return null;
    const record = await input.registry.find({
      runtimeExecSessionId: execSessionId,
      operation: ownedOperation(binding), sessionId: binding.sessionId
    });
    return record?.modelRunId === binding.runId ? record : null;
  }

  async function registerExecution(
    binding: WorkspaceExecutionBinding,
    modelRunToolCallId: string,
    result: WorkspaceToolResult
  ): Promise<boolean> {
    const runtimeSandboxId = binding.runtimeSandboxId;
    if (!runtimeSandboxId) return false;
    const execSessionId = result.execSessionId;
    const registered = execSessionId
      ? await input.registry.register({
          modelRunId: binding.runId,
          modelRunToolCallId,
          runtimeExecSessionId: execSessionId,
          operation: ownedOperation(binding), sessionId: binding.sessionId
        }).catch(() => "conflict" as const)
      : "conflict";
    if (registered === "registered") return true;
    // Ownership is not durable: kill the process now, or stop the VM when even
    // that cannot be proven, before the model is told anything.
    const terminated = execSessionId
      ? await input.runtime.terminateExecutions({
          executions: [{ modelRunId: binding.runId, runtimeExecSessionId: execSessionId }],
          runtimeSandboxId,
          operation: ownedOperation(binding), sessionId: binding.sessionId
        }).catch(() => null)
      : null;
    if (!terminated?.some((entry) => entry.runtimeExecSessionId === execSessionId && entry.outcome === "closed")) {
      try {
        await input.runtime.stopSession({ runtimeSandboxId, operation: ownedOperation(binding), sessionId: binding.sessionId });
      } catch {
        throw new WorkspaceRuntimeError("workspace_execution_cleanup_failed");
      }
      initialized.delete(binding.runId);
      // The run still owns this operation. Only terminal settlement may
      // retire the receiver and release admission to a successor.
    }
    return false;
  }

  /**
   * Retires the authority of a run whose answer was published, with proof, before the answer completes. A run still
   * holding its operation (its export's claim failed, or its process ended before the hand-off) settles as any ending
   * run; a hold its export took and kept (that export's own settlement failed, or its process ended first) settles by
   * the hold's stored generation (review 2026-12-09). Only stopped processes with a settled session or detach count;
   * a run that holds nothing any more is retired already.
   */
  async function retireHandedOffRun(coordinator: Pick<WorkspaceCoordinator, "settle">, request: Readonly<{
    onActivity?: WorkspaceActivityListener; runId: string; userId: string; workspace: NormalizedRunWorkspace;
  }>): Promise<boolean> {
    const current = await input.repository.binding(request).catch(() => null);
    if (!current) return false;
    const exportHold = current.operationOwner?.startsWith(`export:${request.runId}:`) ? ownedOperation(current) : undefined;
    if (!exportHold && !runHoldsOperation(current, request.runId)) return true;
    const settled = await coordinator.settle({ ...(request.onActivity ? { onActivity: request.onActivity } : {}), outcome: "completed",
      runId: request.runId, userId: request.userId, workspace: request.workspace,
      ...(exportHold ? { operation: exportHold, skipBrowserSave: true } : {}) }).catch(() => null);
    return settled !== null && settled.quiesced && settled.sessionSettled;
  }

  return {
    async imagePath(request) {
      const binding = await requireBinding(request.runId, request.userId, request.workspace);
      if (!binding.runtimeSandboxId || binding.sessionState !== "RUNNING") throw new WorkspaceRuntimeError("workspace_session_lost");
      if (!await input.repository.markGuestUsed(binding)) throw new WorkspaceRuntimeError("workspace_operation_stale");
      const entries = await stageInputs(binding, request.signal, undefined, request.attachmentId);
      const image = entries.find(entry => entry.attachmentId === request.attachmentId && entry.kind === "image");
      if (!image) throw new WorkspaceRuntimeError("workspace_attachment_unavailable");
      request.signal?.throwIfAborted();
      return image.sandboxPath;
    },
    async skillBundlePath(request) {
      if (!input.skills) throw new WorkspaceRuntimeError("workspace_skills_prepare_failed");
      const initial = await requireBinding(request.runId, request.userId, request.workspace);
      const { binding } = await initializeWithLostSessionRecovery(initial, request.workspace, request.signal, request.onActivity);
      const plan = skillPlans.get(request.runId);
      if (!binding.runtimeSandboxId || !plan) throw new WorkspaceRuntimeError("workspace_skills_prepare_failed");
      const path = workspaceSkillPath(request.alias);
      if (!request.install) {
        const current = await input.skills.plan({ runId: request.runId, userId: request.userId });
        if (current.manifestHash !== plan.manifestHash || !current.initial.some(bundle => bundle.alias === request.alias)) {
          throw new WorkspaceRuntimeError("workspace_skill_bundle_invalid");
        }
        return path;
      }
      const archive = await input.skills.archive({ runId: request.runId, userId: request.userId,
        alias: request.alias, currentAccess: true, signal: request.signal });
      if (archive.bundle.alias !== request.alias) {
        await archive.archive.cancel().catch(() => undefined);
        throw new WorkspaceRuntimeError("workspace_skill_bundle_invalid");
      }
      const installed = await input.runtime.installSkillBundle({ ...archive,
        modelRunId: request.runId, manifestHash: plan.manifestHash, runtimeSandboxId: binding.runtimeSandboxId,
        operation: ownedOperation(binding), sessionId: binding.sessionId, signal: request.signal }).catch((error: unknown) => {
        // This run counts as initialized but has lost its receipt: its next call prepares it again.
        if (runPreparationRefusal(error) === "workspace_skill_run_stale") skillPlans.delete(request.runId);
        throw error;
      });
      if (installed.workspacePath !== path) throw new WorkspaceRuntimeError("workspace_skill_bundle_invalid");
      return path;
    },
    accepts({ name, workspace }) {
      return workspace.enabled && workspaceToolNameFromNamespaced(name) !== null;
    },
    async browserLive({ request, runId, signal }) {
      // Only the guest this process initialized for the run, under the run's own operation: nothing starts one here.
      const binding = initialized.get(runId);
      if (!binding?.runtimeSandboxId || !input.runtime.browserLive) {
        throw new WorkspaceRuntimeError(input.runtime.browserLive ? "workspace_session_lost" : "workspace_runtime_incompatible");
      }
      return input.runtime.browserLive({ ...request, modelRunId: runId, operation: ownedOperation(binding),
        runtimeSandboxId: binding.runtimeSandboxId, sessionId: binding.sessionId, ...(signal ? { signal } : {}) });
    },
    async browserSaveBack({ runId, userId }) {
      return await input.repository.browserSaveBack?.({ runId, userId }) ?? false;
    },
    async settle({ onActivity, operation: expectedOperation, outcome, runId, userId, workspace, skipBrowserSave }) {
      // Every terminal path ends guest-code MCP authority first, before any
      // quiescence wait. A terminal run's bearer is refused by status anyway.
      await revokeCodeGrant(runId);
      const receipt = async (closed: boolean, errorCode?: WorkspaceErrorCode) => {
        await onActivity?.(workspaceLifecycleActivity({ kind: "execution_status", runId,
          phase: closed ? "closed" : "unknown", ...(errorCode ? { errorCode } : {}) })).catch(() => undefined);
      };
      const binding = await input.repository.binding({ runId, userId });
      const cached = initialized.get(runId);
      const expected = expectedOperation ?? (cached ? ownedOperation(cached) : null);
      // A run operation is the attached runs' shared one: only a run still attached under it may settle there.
      if (!binding || (expected
        ? binding.operationOwner !== expected.owner || binding.operationGeneration !== expected.generation ||
          (isWorkspaceRunOperation(binding.operationOwner) && !runHoldsOperation(binding, runId))
        : !runHoldsOperation(binding, runId)) || (workspace && !exactBinding(binding, workspace))) {
        forgetRun(runId);
        await receipt(false);
        return { quiesced: false, sessionSettled: false, stoppedVm: false };
      }
      const current = binding.runtimeSandboxId === null && cached?.runtimeSandboxId
        ? { ...binding, runtimeSandboxId: cached.runtimeSandboxId }
        : binding;
      if (!current.guestUsed && await input.repository.retireUnusedRun(current)) {
        forgetRun(runId);
        return { quiesced: true, sessionSettled: true, stoppedVm: false };
      }
      // Other active runs of the chat still use the session: this run retires only its own guest authority, its
      // processes stopped with the runner's proof, and the VM and the other runs go on.
      let others = await otherAttachedRuns(current);
      // The last run closes the operation before its VM stops, so no run joins it in between; a run that attached
      // meanwhile keeps the operation, and this run detaches from it instead.
      if (others.length === 0 && isWorkspaceRunOperation(current.operationOwner) && input.repository.closeRunOperation &&
        !(await input.repository.closeRunOperation({ binding: current, force: false }).catch(() => true))) {
        others = await otherAttachedRuns(current);
      }
      // A run that never used the guest made no sign-in of its own, and the chat waits on this settlement.
      let browserSaveOwed = !skipBrowserSave && current.guestUsed;
      if (others.length > 0) {
        if (await stopRunProcesses(current)) {
          if (browserSaveOwed) await persistBrowserSessions(current, AbortSignal.timeout(BROWSER_SESSION_SAVE_TIMEOUT_MS));
          browserSaveOwed = false;
          const detached = await input.repository.detachRun?.({ binding: current, stopProven: true }).catch(() => false) ?? false;
          // Runs that end together each saw the others still attached (a run's status is written after its detach), so
          // none would take the last run's path: the one whose detach leaves no attachment closes the operation, in one
          // step under the session lock the detaches and joins take, and settles the session below.
          const lastToLeave = detached && input.repository.closeRunOperationIfLast !== undefined &&
            await input.repository.closeRunOperationIfLast(current).catch(() => false);
          if (!lastToLeave) {
            forgetRun(runId);
            await receipt(detached, detached ? undefined : "workspace_execution_settlement_failed");
            return { quiesced: true, remainingRuns: others.length, sessionSettled: detached, stoppedVm: false };
          }
          others = [];
        } else {
          // Not proven: the VM stops below as it does for a single run, and every other attached run ends with it.
          logEvent("runtime_lifecycle", { subsystem: "workspace", stage: "quiesce", outcome: "degraded",
            code: "workspace_agent_stop_unproven", action: "stop" });
          // Fence first: no run joins the closing operation and none dispatches under it while the VM stops.
          others = await input.repository.evictAttachedRuns?.({ binding: current }).catch(() => null) ?? others;
        }
      }
      let quiescence = await quiesceRun(current);
      if (quiescence.proven && browserSaveOwed && isWorkspaceRunOperation(current.operationOwner)) {
        await persistBrowserSessions(current, AbortSignal.timeout(BROWSER_SESSION_SAVE_TIMEOUT_MS));
      }
      try {
        const operation = { operation: ownedOperation(current), runtimeSandboxId: current.runtimeSandboxId, sessionId: current.sessionId };
        if (!input.runtime.claimSessionOperation || !input.runtime.retireSessionOperation) {
          throw new WorkspaceRuntimeError("workspace_execution_cleanup_failed");
        }
        // A retry may find the same receiver operation already retired; only
        // its idempotent retirement can then acknowledge that exact owner.
        await input.runtime.claimSessionOperation(operation).catch(() => undefined);
        await input.runtime.retireSessionOperation(operation);
        quiescence = { proven: true, stoppedVm: current.runtimeSandboxId !== null };
      } catch (error) {
        const failureCode = quiescence.stoppedVm ? "workspace_execution_settlement_failed" : "workspace_execution_stop_failed";
        logEvent("runtime_lifecycle", { error, subsystem: "workspace", stage: "release", outcome: "failed",
          code: failureCode, prisma_code: databaseFailureCode(error), action: "wait" });
        quiescence = { proven: false, stoppedVm: quiescence.stoppedVm, failureCode };
      }
      if (quiescence.proven && (outcome === "cancelled" || outcome === "timed_out") && cached) {
        await onActivity?.(workspaceLifecycleActivity({
          kind: "workspace_stopped",
          ordinal: nextLifecycleOrdinal(runId),
          phase: "cancelled",
          runId,
          startedAt: new Date()
        })).catch(() => undefined);
      }
      forgetRun(runId);
      if (!quiescence.proven) {
        // The session stays RUNNING on purpose: maintenance retries the
        // backstop later instead of reporting a live process as idle.
        await receipt(false, quiescence.failureCode);
        return { quiesced: false, sessionSettled: false, stoppedVm: quiescence.stoppedVm };
      }
      const sessionSettled = await input.repository.settleSession({
        outcome: quiescence.stoppedVm ? "stopped" : current.runtimeSandboxId ? "ready" : "pending",
        runtimeSandboxId: current.runtimeSandboxId,
        operation: ownedOperation(binding), sessionId: binding.sessionId
      }).catch(async error => {
        await receipt(false, "workspace_execution_settlement_failed");
        const failure = new WorkspaceRuntimeError("workspace_execution_settlement_failed");
        rememberDatabaseFailure(failure, databaseFailureCode(error));
        logEvent("runtime_lifecycle", { subsystem: "workspace", stage: "settle", outcome: "failed",
          code: failure.code, prisma_code: databaseFailureCode(failure), action: "wait" });
        throw failure;
      });
      await receipt(sessionSettled, sessionSettled ? undefined : "workspace_execution_settlement_failed");
      const interruptedRunIds = others;
      await interruptAttachedRuns(binding, interruptedRunIds);
      return { quiesced: true, sessionSettled, stoppedVm: quiescence.stoppedVm, ...(interruptedRunIds.length > 0 ? { interruptedRunIds } : {}) };
    },
    async holdsWorkspace({ runId, userId }) {
      const binding = await input.repository.binding({ runId, userId });
      return binding !== null && runHoldsOperation(binding, runId);
    },
    async releaseBrowserAgent({ agent, runId, signal, userId }) {
      // The release is a guest command of the run, so it goes only where this process prepared the run: the runner
      // refuses before dispatch any command of a run whose saved environment the guest does not hold
      // (`workspace_secret_env_missing`), and an agent of a run that never prepared there ran nothing in it, so it holds
      // no slot. Every background sub-agent attaches at launch: without this, one that only searched would send its
      // release at each turn's end under a run with no environment in the guest, and start a stopped VM to be refused.
      const prepared = initialized.get(runId);
      if (!prepared?.runtimeSandboxId) return;
      const binding = await input.repository.binding({ runId, userId }).catch(() => null);
      if (!binding?.runtimeSandboxId || !binding.operationOwner || !runHoldsOperation(binding, runId)) return;
      if (binding.runtimeSandboxId !== prepared.runtimeSandboxId || binding.operationOwner !== prepared.operationOwner ||
        binding.operationGeneration !== prepared.operationGeneration) return;
      // Bounded: a turn's end never waits on a slow guest, whose idle release frees the slot anyway.
      const bound = AbortSignal.timeout(WORKSPACE_BROWSER_RELEASE_WAIT_MS);
      const release = new WorkspaceBrowserAgentIdentity({ operation: ownedOperation(binding), runtime: input.runtime,
        runtimeSandboxId: binding.runtimeSandboxId, sessionId: binding.sessionId })
        .release({ agent, chatId: binding.chatId, modelRunId: runId, signal: signal ? AbortSignal.any([signal, bound]) : bound, userId });
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([release, new Promise<void>((resolve) => {
        timer = setTimeout(resolve, WORKSPACE_BROWSER_RELEASE_WAIT_MS);
        timer.unref?.();
      })]).finally(() => clearTimeout(timer));
    },
    async detach({ chatId, execution, modelRunId, userId }) {
      const binding = await input.repository.binding({ runId: modelRunId, userId });
      if (!binding || binding.chatId !== chatId) return { interruptedRunIds: [], kind: "detached", remainingRuns: 0 };
      // Unknown or settled, the rule is the same: the run's processes stop with proof, or the VM stops.
      const result = await this.settle({ outcome: execution === "unknown" ? "failed" : "completed", runId: modelRunId, userId });
      return { interruptedRunIds: result.interruptedRunIds ?? [], kind: "detached", remainingRuns: result.remainingRuns ?? 0 };
    },
    async execute({ agent, call, modelRunToolCallId, onActivity, runId, signal, userId, workspace }) {
      return observeWorkspaceToolExecution(async () => {
        const initial = await requireBinding(runId, userId, workspace);
        const definitionByName = initial.toolDefinitions.find((tool) => tool.namespacedName === call.name);
        if (definitionByName?.originalName === "sandbox_exec" &&
          typeof call.arguments.command === "string" &&
          SHELL_SYNTAX.test(call.arguments.command)) {
          // Direct exec spawns `command` as one program: pipes, operators,
          // redirects, and embedded arguments belong to sandbox_shell.
          const shellToolName = initial.toolDefinitions.find((tool) =>
            tool.originalName === "sandbox_shell"
          )?.namespacedName ?? "sandbox_shell";
          const rejected = executionErrorResult(
            call,
            `This command uses shell syntax, but ${call.name} does not invoke a shell. ` +
            `Use ${shellToolName}, or pass only the program in \`command\` and its arguments in \`args\`.`,
            "workspace_shell_syntax_requires_shell"
          );
          const entry = projectWorkspaceActivity({
            arguments: call.arguments,
            text: activityTextByRun.get(runId) ?? new WorkspaceActivityText(),
            callId: modelRunToolCallId,
            originalName: "sandbox_exec",
            result: rejected,
            runId,
            startedAt: new Date()
          }, "settled");
          return withActivity(rejected, entry);
        }
        const reserved = definitionByName && ENV_TOOLS.has(definitionByName.originalName) ? reservedEnvNames(call.arguments.env) : [];
        if (definitionByName && reserved.length) {
          // Only AIQSA sets these (the browser's admitted language and zone): refused before anything starts.
          const rejected = executionErrorResult(call, `Environment names starting with ${WORKSPACE_RESERVED_ENV_PREFIX} are reserved ` +
            `for the Workspace browser, which takes its language and time zone from AIQSA. Remove ${reserved.join(", ")} from \`env\`.`);
          const entry = projectWorkspaceActivity({
            arguments: call.arguments,
            text: activityTextByRun.get(runId) ?? new WorkspaceActivityText(),
            callId: modelRunToolCallId,
            originalName: definitionByName.originalName,
            result: rejected,
            runId,
            startedAt: new Date()
          }, "settled");
          return withActivity(rejected, entry);
        }
        let initializedBinding: Awaited<ReturnType<typeof initializeWithLostSessionRecovery>>;
        try {
          initializedBinding = await initializeWithLostSessionRecovery(initial, workspace, signal, onActivity);
        } catch (error) {
          // Thrown, this would read as a command whose effect is unknown, and the model could never send it again.
          const refused = runPreparationRefusal(error);
          if (refused) return executionErrorResult(call, workspaceOperationFailureMessage(refused), refused);
          throw error;
        }
        let binding = initializedBinding.binding;
        const definition = binding.toolDefinitions.find((tool) => tool.namespacedName === call.name);
        if (!definition || !binding.runtimeSandboxId) {
          throw new WorkspaceRuntimeError("workspace_runtime_incompatible");
        }
        const startedAt = new Date();
        // The durable owner also supplies logical command identity after cache loss.
        const execution = isExecSessionTool(definition.originalName)
          ? await ownedExecution(binding, call.arguments.execSessionId) : null;
        if (isExecSessionTool(definition.originalName) && !execution) {
          return executionErrorResult(call, "This execution does not belong to the current run.");
        }
        if (execution?.state === "LOST") {
          const code = execution.stopConfirmed ? "workspace_execution_stopped" : "workspace_execution_outcome_unknown";
          return executionErrorResult(call, workspaceOperationFailureMessage(code), code);
        }
        const projectionInput = {
          arguments: call.arguments,
          text: activityTextByRun.get(runId),
          callId: modelRunToolCallId,
          execOutputs: projectionState(runId),
          ...(execution ? { executionStartCallId: execution.modelRunToolCallId } : {}),
          inboxNames: inboxNamesByRun.get(runId),
          originalName: definition.originalName,
          runId,
          startedAt
        };
        const requested = projectWorkspaceActivity(projectionInput, "running");
        if (requested) await onActivity?.(requested).catch(() => undefined);
        const observeAbort = observeWorkspaceAbort();
        logEvent("tool_deadline", { tool_kind: "workspace", configured_timeout_ms: workspace.syncToolTimeoutSeconds * 1_000,
          effective_timeout_ms: workspace.syncToolTimeoutSeconds * 1_000 });
        const timeout = new AbortController();
        const timer = setTimeout(
          () => timeout.abort(new WorkspaceRuntimeError("workspace_tool_timeout")),
          workspace.syncToolTimeoutSeconds * 1_000
        );
        const combined = signal
          ? AbortSignal.any([signal, timeout.signal])
          : timeout.signal;
        const onAbort = () => observeAbort({ stage: "delivery", deadline_kind: "operation",
          abort_source: timeout.signal.aborted && combined.reason === timeout.signal.reason ? "workspace_deadline" : "parent_signal",
          timeout_ms: workspace.syncToolTimeoutSeconds * 1_000 });
        if (combined.aborted) observeAbort({ stage: "before_start", abort_source: "unknown", deadline_kind: "operation", timeout_ms: workspace.syncToolTimeoutSeconds * 1_000 });
        else combined.addEventListener("abort", onAbort, { once: true });
        // Every dispatched command or exec session is one code invocation:
        // only its environment carries the id, and its code's MCP calls are
        // attributed to it. A synchronous command's invocation closes with it.
        const codeKind: WorkspaceCodeInvocationKind | null = definition.originalName === "sandbox_exec_start" ? "session"
          : definition.originalName === "sandbox_shell" || definition.originalName === "sandbox_exec" ? "command" : null;
        let invocationId: string | null = null;
        const openInvocation = async (active: WorkspaceExecutionBinding) => codeKind && input.repository.openCodeInvocation
          ? await input.repository.openCodeInvocation({ kind: codeKind, modelRunToolCallId, runId: active.runId,
            sessionId: active.sessionId }).catch(() => null)
          : null;
        const closeInvocation = async () => {
          if (codeKind !== "command" || !invocationId) return;
          const closing = invocationId;
          invocationId = null;
          await input.repository.closeCodeInvocation?.({ invocationId: closing, runId }).catch(() => undefined);
        };
        try {
          if (definition.originalName === "sandbox_shell" || definition.originalName === "sandbox_exec") {
            // The command's cleanup obligation is recorded before it is sent; the registry itself repeats an attempt a
            // lost deadlock rolled back. A command still unrecorded was never sent: an ordinary failure the model may send
            // again, never an effect left unknown. A row whose commit a lost reply hid stays an ordinary cleanup obligation.
            let registered: "conflict" | "registered" = "conflict";
            let failure: unknown;
            try {
              registered = await input.registry.register({
                modelRunId: binding.runId,
                modelRunToolCallId,
                runtimeExecSessionId: workspaceSyncCleanupId(modelRunToolCallId),
                operation: ownedOperation(binding), sessionId: binding.sessionId
              });
            } catch (error) {
              failure = error;
            }
            if (registered !== "registered") {
              logEvent("runtime_lifecycle", { ...(failure === undefined ? {} : { error: failure, prisma_code: databaseFailureCode(failure) }),
                subsystem: "workspace", stage: "dispatch", outcome: "failed", code: "workspace_execution_registry_unavailable", action: "skip" });
              // A fence the registry refused (the session moved to another owner, a Reset) fails the call as every other
              // stale fence before dispatch does; only a database failure or exhausted conflicts make "send it again" right.
              if (failure instanceof WorkspaceRuntimeError) throw failure;
              const rejected = executionErrorResult(call, WORKSPACE_COMMAND_NOT_RECORDED);
              return withActivity(rejected, projectWorkspaceActivity({ ...projectionInput, durationMs: Date.now() - startedAt.getTime(),
                result: rejected }, "settled"));
            }
          }
          invocationId = await openInvocation(binding);
          const dispatch = (active: WorkspaceExecutionBinding) =>
            input.runtime.callBoundTool({
              agent: agent ?? runAgent(active),
              arguments: call.arguments,
              ...(invocationId ? { invocationId } : {}),
              modelRunId: active.runId,
              modelRunToolCallId,
              originalName: definition.originalName,
              runtimeSandboxId: active.runtimeSandboxId!,
              operation: ownedOperation(active), sessionId: active.sessionId,
              signal: combined
            });
          // Nothing reached the guest when the runner refuses over the run's environment: it goes back in, once, and the
          // call is sent. A concurrent call of this run may have done that already, and a second install would rotate
          // the bearer that call just got. A recovery that fails leaves the refusal, which the model can act on.
          const dispatchRestoringEnvironment = async (): Promise<WorkspaceToolResult> => {
            try {
              return await dispatch(binding);
            } catch (error) {
              if (!isSecretEnvironmentRefusal(error) || combined.aborted) throw error;
              if (initialized.get(binding.runId) === binding) initialized.delete(binding.runId);
              initializedBinding = await requireBinding(runId, userId, workspace)
                .then((fresh) => initializeWithLostSessionRecovery(fresh, workspace, combined, onActivity))
                .catch((recovery: unknown) => { throw combined.aborted ? recovery : error; });
              binding = initializedBinding.binding;
              invocationId = await openInvocation(binding);
              return dispatch(binding);
            }
          };
          let result: WorkspaceToolResult;
          try {
            result = await dispatchRestoringEnvironment();
          } catch (error) {
            if (
              !(error instanceof WorkspaceRuntimeError) ||
              error.code !== "workspace_session_lost_before_dispatch" ||
              !binding.runtimeSandboxId ||
              combined.aborted ||
              isExecSessionTool(definition.originalName)
            ) {
              throw error;
            }
            initialized.delete(binding.runId);
            const others = await otherAttachedRuns(binding);
            if (!(await input.repository.markSessionLost({
              runId: binding.runId, runtimeSandboxId: binding.runtimeSandboxId,
              operation: ownedOperation(binding), sessionId: binding.sessionId
            }))) {
              throw error;
            }
            await interruptAttachedRuns(binding, others);
            const fresh = await requireBinding(runId, userId, workspace);
            initializedBinding = await initializeWithLostSessionRecovery(
              fresh,
              workspace,
              combined,
              onActivity
            );
            binding = initializedBinding.binding;
            // Recreation rotated the bearer and fenced the undispatched invocation.
            invocationId = await openInvocation(binding);
            result = await dispatch(binding);
            initializedBinding = { binding, recreated: true };
          }
          if (definition.originalName === "sandbox_exec_start" && result.status === "complete") {
            const registered = await registerExecution(binding, modelRunToolCallId, result);
            if (!registered) {
              const rejected = executionErrorResult(
                call,
                "The long-running execution could not be registered and was stopped. Its exit outcome is unknown; do not repeat an uncertain action."
              );
              return withActivity(rejected, projectWorkspaceActivity({
                ...projectionInput,
                durationMs: Date.now() - startedAt.getTime(),
                result: rejected
              }, "settled"));
            }
          }
          // The single normalization point for guest output: the persisted
          // row, provider projection, observation and activity all derive from
          // this result, with the run's code bearer masked. The mask is set by
          // this process's initialization of the run, which precedes any call.
          const mask = outputMaskByRun.get(runId);
          const output = mask ? mask.result(result, input.config.toolOutputMaxBytes) : { masked: false, result };
          inheritWorkspaceFailureCause(result, output.result);
          // A returned command's code can no longer call MCP; then summarize.
          await closeInvocation();
          const settled = withCodeCallSummary(resultFromRuntime(call, output.result, output.masked),
            await codeCallSummary(runId, codeKind ? modelRunToolCallId
              : definition.originalName === "sandbox_exec_poll" ? execution?.modelRunToolCallId ?? null : null,
            codeKind === null));
          // MCP close only disposes the observation handle. The durable cleanup
          // obligation survives until terminal process/VM proof.
          const projected = withActivity(
            settled,
            projectWorkspaceActivity({
              ...projectionInput,
              durationMs: Date.now() - startedAt.getTime(),
              result: settled
            }, "settled")
          );
          return initializedBinding.recreated
            ? {
                ...projected,
                content: [{
                  text: "Workspace storage was unavailable and a clean workspace was recreated from the original attachments.",
                  type: "text"
                }, ...projected.content]
              }
            : projected;
        } catch (error) {
          if (combined.aborted) {
            if (binding.runtimeSandboxId) {
              await input.runtime.cancelToolCall({
                modelRunId: binding.runId,
                modelRunToolCallId,
                runtimeSandboxId: binding.runtimeSandboxId,
                operation: ownedOperation(binding), sessionId: binding.sessionId
              }).catch(() => undefined);
            }
            if (timeout.signal.aborted) {
              throw new WorkspaceRuntimeError("workspace_tool_timeout");
            }
            throw new WorkspaceRuntimeError("workspace_tool_cancelled");
          }
          // Thrown, this would read as a command whose effect is unknown, and the model could never send it again.
          const refused = runPreparationRefusal(error);
          if (refused) {
            const rejected = executionErrorResult(call, workspaceOperationFailureMessage(refused), refused);
            return withActivity(rejected, projectWorkspaceActivity({ ...projectionInput, durationMs: Date.now() - startedAt.getTime(),
              result: rejected }, "settled"));
          }
          throw error;
        } finally {
          clearTimeout(timer);
          combined.removeEventListener("abort", onAbort);
          await closeInvocation();
        }
      });
    },
    async handoff(request) {
      request.signal?.throwIfAborted();
      await revokeCodeGrant(request.runId);
      const binding = await input.repository.binding(request);
      if (!binding || !exactBinding(binding, request.workspace)) throw new WorkspaceRuntimeError("workspace_runtime_incompatible");
      const obligation = { runId: request.runId, sessionId: binding.sessionId };
      // Covers a crash after retirement/DB handoff but before run completion.
      // No guest or provider I/O is needed to acknowledge that same obligation.
      const acknowledge = async () => {
        if (binding.guestUsed) await request.onActivity?.(workspaceLifecycleActivity({ kind: "execution_status", runId: request.runId,
          phase: "closed" })).catch(() => undefined);
        return { status: "ready" as const };
      };
      // A sub-agent run owes no outputs: its hand-off is its own retirement.
      if (binding.subagentThreadId) {
        if (!(await this.settle({ ...request, outcome: "completed" })).quiesced) throw new WorkspaceRuntimeError("workspace_execution_cleanup_failed");
        return acknowledge();
      }
      if (await input.repository.outputHandoffReady(obligation)) return acknowledge();
      const result = await this.finalize({ ...request, handoff: true });
      request.signal?.throwIfAborted();
      if (result.status === "busy") return result;
      if (result.status === "failed") {
        const cause = exportFailureCauses.get(result);
        const failure = new WorkspaceRuntimeError(result.code, { factsOf: cause });
        if (!exportRecoveryRepeats(result)) throw failure;
        // The answer completes only once the run's authority is retired: a successful turn leaves no background
        // processes. Unconfirmed, the answer fails as any hand-off whose cleanup could not be confirmed.
        if (!(await retireHandedOffRun(this, request))) throw new WorkspaceRuntimeError("workspace_execution_cleanup_failed", { factsOf: cause });
        return { failure, status: "export_retrying" };
      }
      if ((result.status !== "pending" && result.status !== "complete") ||
        !(await input.repository.outputHandoffReady(obligation))) {
        throw new WorkspaceRuntimeError("workspace_execution_cleanup_failed");
      }
      return acknowledge();
    },
    async recoverHandoff(request) {
      if (handoffsInRecovery.has(request.runId)) return { status: "busy" };
      handoffsInRecovery.add(request.runId);
      try {
        const binding = await input.repository.binding(request);
        if (!binding || !exactBinding(binding, request.workspace)) throw new WorkspaceRuntimeError("workspace_runtime_incompatible");
        const stored = await input.repository.storedExport?.({ runId: request.runId, sessionId: binding.sessionId }) ??
          { captured: false, failureCode: null };
        // The hand-off stored nothing: it never began, or its process ended before its export sealed the files or recorded
        // a failure, even one it had found. While the run or its export still holds the Workspace, the ordinary hand-off
        // runs now and its outcome ends the run, so files over the download limit fail it with that wording, as they fail
        // the live run (verifier 2026-12-09: a restart had completed it and the limit surfaced only in export recovery).
        // A stopped export's claim stays busy until its lease runs out.
        if (stored.failureCode === null && !stored.captured &&
          (runHoldsOperation(binding, request.runId) || binding.operationOwner?.startsWith(`export:${request.runId}:`))) {
          const handedOff = await this.handoff(request);
          return { status: handedOff.status === "busy" ? "busy" : "ready" };
        }
        const retired = await retireHandedOffRun(this, request);
        if (stored.failureCode !== null && handoffFailureStands(stored.failureCode)) {
          throw new WorkspaceRuntimeError(stored.failureCode as WorkspaceRuntimeError["code"]);
        }
        if (!retired) throw new WorkspaceRuntimeError("workspace_execution_cleanup_failed");
        return { status: "ready" };
      } finally {
        handoffsInRecovery.delete(request.runId);
      }
    },
    async finalize({ handoff, onActivity, recovery, runId, signal, userId, workspace }) {
      if (signal?.aborted) return { reason: "cancelled", status: "deferred" };
      let initial = await input.repository.binding({ runId, userId });
      if (recovery && !initial) return { reason: "access_unavailable", status: "deferred" };
      if (!initial || (workspace && !exactBinding(initial, workspace))) {
        return { code: "workspace_runtime_incompatible", retryable: false, status: "failed" };
      }
      // Downloads come only from the main agent: a sub-agent run's files stay on the shared disk for its main agent.
      if (initial.subagentThreadId) return { files: [], status: "complete" };
      const leaseInput = { generation: initial.operationGeneration, leaseMs: exportLeaseMs, runId, runtimeSandboxId: initial.runtimeSandboxId, sessionId: initial.sessionId };
      if (signal?.aborted) return { reason: "cancelled", status: "deferred" };
      // A conservative local view of the durable lease: a claim or renewal
      // stores an expiry no earlier than its attempt's start plus the lease.
      // Before the claim, an attempt retries for at most one lease length.
      let leaseValidUntil = Date.now() + exportLeaseMs;
      // A rollback-safe database failure repeats the step while the lease
      // holds; each step is idempotent (seal compares output identities).
      const databaseStep = <T>(stage: WorkspaceExportStep | "heartbeat", abort: AbortSignal | undefined, work: () => Promise<T>) =>
        retryWorkspaceExportStep(work, {
          leaseValidUntil: () => leaseValidUntil,
          onRetry: ({ delayMs, error, kind, retry }) => logEvent("runtime_lifecycle", { error, subsystem: "workspace", stage: "export",
            work_stage: stage, outcome: "degraded", code: "workspace_output_export_failed", prisma_code: databaseFailureCode(error),
            db_failure: kind, attempt: retry, delay_ms: delayMs, action: "retry", run_id: runId,
            ...transactionTimingFields(transactionTimingOf(error)) }),
          signal: abort
        });
      const liveClaim = recovery ? null : { ...leaseInput, ...(handoff ? { handoff: true } : {}), operation: {
        generation: initial.operationGeneration,
        owner: (handoff || runHoldsOperation(initial, runId)) && initial.operationOwner ? initial.operationOwner : workspaceRunOperationOwner(runId)
      } };
      let claim: WorkspaceExportClaim;
      let claimedFrom = Date.now();
      try {
        claim = await databaseStep("claim", signal, () => {
          claimedFrom = Date.now();
          return liveClaim ? input.repository.claimExport(liveClaim) : input.repository.claimExportForRecovery(leaseInput);
        });
      } catch (error) {
        logEvent("runtime_lifecycle", { error, subsystem: "workspace", stage: "export", work_stage: "claim", outcome: "failed",
          code: runtimeCode(error), prisma_code: databaseFailureCode(error), db_failure: databaseFailureKind(error),
          action: handoff ? "fail" : "retry", run_id: runId, ...transactionTimingFields(transactionTimingOf(error)) });
        return failedExport({ code: runtimeCode(error), retryable: true, status: "failed" }, error);
      }
      if (claim.status === "complete") {
        // Empty capture publication and authority retirement are separate
        // durable steps. Finish the latter after a crash, without touching a
        // successor's operation or contacting the runner.
        if (!initial.guestUsed && (runHoldsOperation(initial, runId) ||
          initial.operationOwner?.startsWith(`export:${runId}:`))) {
          await input.repository.retireUnusedRun(initial);
        }
        return { files: await input.repository.generatedFiles({ runId, userId }), status: "complete" };
      }
      if (claim.status === "failed") {
        return {
          code: claim.code === "workspace_output_limit_exceeded"
            ? "workspace_output_limit_exceeded"
            : "workspace_output_export_failed",
          retryable: false,
          status: "failed"
        };
      }
      if (claim.status === "busy") return { status: "busy" };
      if (claim.status === "exhausted") return { reason: "attempts_exhausted", status: "deferred" };
      // The same run's operation this export continues. Its receiver may hand
      // over without a VM stop, because quiescence below stops whatever the run
      // may have left running before any guest byte is read.
      const predecessor = runHoldsOperation(initial, runId) ||
        initial.operationOwner?.startsWith(`export:${runId}:`)
        ? { generation: initial.operationGeneration, owner: initial.operationOwner! } : undefined;
      // Other attached runs keep the session: the capture runs under their shared run operation, and only this
      // run's own processes stop before its outputs are read.
      const sharedExport = isWorkspaceRunOperation(claim.operation.owner);
      initial = { ...initial, operationGeneration: claim.operation.generation, operationOwner: claim.operation.owner };
      leaseValidUntil = claimedFrom + exportLeaseMs;
      const lease = { operation: ownedOperation(initial), runId, runtimeSandboxId: initial.runtimeSandboxId, sessionId: initial.sessionId, token: claim.token };
      let retirementOperation = lease.operation;
      let leaseLost = false;
      const heartbeat = new AbortController();
      const exportSignal = signal ? AbortSignal.any([signal, heartbeat.signal]) : heartbeat.signal;
      let step: WorkspaceExportStep = "claim";
      const exportStep = <T>(work: () => Promise<T>) => databaseStep(step, exportSignal, work);
      const renewal: { pending: Promise<void> | null } = { pending: null };
      const renew = (): Promise<void> => {
        renewal.pending ??= (async () => {
          exportSignal.throwIfAborted();
          if (leaseLost) throw new WorkspaceRuntimeError("workspace_output_export_failed");
          let renewedFrom = Date.now();
          if (!(await databaseStep("heartbeat", exportSignal, () => {
            renewedFrom = Date.now();
            return input.repository.renewExportLease({ ...lease, leaseMs: exportLeaseMs });
          }))) {
            leaseLost = true;
            throw new WorkspaceRuntimeError("workspace_output_export_failed");
          }
          leaseValidUntil = Math.max(leaseValidUntil, renewedFrom + exportLeaseMs);
          exportSignal.throwIfAborted();
        })().finally(() => { renewal.pending = null; });
        return renewal.pending;
      };
      // A worker whose lease was reclaimed, or could not be renewed before it
      // ran out, stops touching the database; the owner-guarded terminal
      // updates would refuse it anyway.
      const heartbeatTimer = setInterval(() => {
        void renew().catch((error: unknown) => heartbeat.abort(new WorkspaceRuntimeError("workspace_output_export_failed", { factsOf: error })));
      }, Math.max(1_000, Math.floor(exportLeaseMs / 3)));
      heartbeatTimer.unref?.();
      let batch: Readonly<{ batchId: string; runtimeSandboxId: string }> | null = null;
      const exportStartedAt = new Date();
      const exportOrdinal = nextLifecycleOrdinal(runId);
      let exportCount = 0;
      // Links and special files the capture left out, once it is read; every
      // later update of this row repeats them, since the newest one wins.
      let exportSkipped: WorkspaceOutputSkips | undefined;
      const exportActivity = (
        phase: "failed" | "running" | "succeeded",
        errorCode?: WorkspaceRuntimeError["code"]
      ) => onActivity?.(workspaceLifecycleActivity({
        count: exportCount,
        ...(phase === "running" ? {} : { durationMs: Date.now() - exportStartedAt.getTime() }),
        ...(errorCode ? { errorCode: activityErrorCode(errorCode) } : {}),
        kind: "outputs_export",
        ordinal: exportOrdinal,
        phase,
        runId,
        ...(exportSkipped ? { skipped: exportSkipped } : {}),
        startedAt: exportStartedAt
      })).catch(() => undefined) ?? Promise.resolve();
      try {
        exportSignal.throwIfAborted();
        const capture = await exportStep(() => input.repository.reserveOutputCapture(lease));
        if (!capture) throw new WorkspaceRuntimeError("workspace_operation_stale");
        // The claim fences new dispatches. Re-read after it to include a guest
        // operation that raced our initial binding read.
        const current = await input.repository.binding({ runId, userId });
        if (!current || current.operationOwner !== lease.operation.owner || current.operationGeneration !== lease.operation.generation) {
          throw new WorkspaceRuntimeError("workspace_operation_stale");
        }
        const runtimeSandboxId = initial.runtimeSandboxId;
        if (!current.guestUsed || !runtimeSandboxId) {
          step = "seal";
          if (!(await exportStep(() => input.repository.sealOutputCapture({ ...lease, capture: { id: capture.id, outputs: [] } })))) {
            throw new WorkspaceRuntimeError("workspace_output_export_failed");
          }
          if (!(await exportStep(() => input.repository.markExportComplete(lease)))) {
            throw new WorkspaceRuntimeError("workspace_output_export_failed");
          }
          return { files: [], status: "complete" };
        }
        let quiesced = false;
        let browserSessionsSaved = !handoff;
        // A provider-complete run may be finalized by a fresh app process after
        // the runner itself was restarted. Reconnect and restage originals
        // before collecting output, but never recreate a genuinely lost VM:
        // doing so would silently turn missing deliverables into a success.
        const collect = async (): Promise<Readonly<{
          binding: WorkspaceExecutionBinding & Readonly<{ runtimeSandboxId: string }>; outputs: WorkspaceOutputCollection;
        }>> => {
          step = "initialize";
          // Its guest-use marker and seed claim take the chat row too; a
          // rollback-safe failure of either repeats the whole initialization,
          // whose steps are idempotent for this same operation.
          const binding = await exportStep(() => initialize(initial, "export", exportSignal, undefined, predecessor));
          if (!binding.runtimeSandboxId) throw new WorkspaceRuntimeError("workspace_session_lost");
          const sandbox = binding.runtimeSandboxId;
          // Other runs still use the shared VM: only this run's processes stop, with proof. Without it the VM stops,
          // so first no run may join or dispatch under it, every affected run ends, and stop, restart and capture run
          // as one exclusive step before any execution resumes.
          let fenced = false;
          const others = !quiesced && sharedExport ? await otherAttachedRuns(binding) : [];
          if (others.length > 0) {
            step = "quiesce";
            if (await stopRunProcesses(binding)) {
              quiesced = true;
            } else {
              const evicted = await input.repository.evictAttachedRuns?.({ binding }).catch(() => null) ?? others;
              await interruptAttachedRuns(binding, evicted);
              fenced = true;
            }
          }
          const finish = async () => {
            if (!quiesced) {
              // Freeze the output set: no process of this run may still be writing
              // between the listing/hash and the upload. The proof outlives a
              // later attempt, which starts no process of the run either.
              step = "quiesce";
              const quiescence = await quiesceRun(binding, exportSignal);
              if (!quiescence.proven) throw new WorkspaceRuntimeError(quiescence.failureCode ?? "workspace_execution_cleanup_failed");
              quiesced = true;
              if (quiescence.stoppedVm) {
                // Stopping proves descendants are gone; resume only this exact disk
                // for file I/O. No accepted command is dispatched again.
                step = "resume";
                const resumed = await input.runtime.ensureSession({
                  cpus: input.config.cpus, diskMiB: input.config.diskMiB, imageRef: binding.imageRef,
                  internetEnabled: binding.internetEnabled, memoryMiB: input.config.memoryMiB,
                  runtimeSandboxId: binding.runtimeSandboxId, sandboxName: binding.sandboxName,
                  operation: ownedOperation(binding), sessionId: binding.sessionId, signal: exportSignal
                });
                if (resumed.runtimeSandboxId !== binding.runtimeSandboxId || resumed.sandboxName !== binding.sandboxName) {
                  throw new WorkspaceRuntimeError("workspace_runtime_incompatible");
                }
              }
            }
            step = "collect";
            await renew();
            if (!browserSessionsSaved) {
              browserSessionsSaved = true;
              await persistBrowserSessions(binding, AbortSignal.any([exportSignal, AbortSignal.timeout(BROWSER_SESSION_SAVE_TIMEOUT_MS)]), claim.token);
            }
            return { binding: { ...binding, runtimeSandboxId: sandbox }, outputs: await input.runtime.collectOutputs({
              capture: { create: capture.create, id: capture.id },
              modelRunId: runId,
              outputDirectory: binding.outputDirectory,
              runtimeSandboxId: sandbox,
              operation: ownedOperation(binding), sessionId: binding.sessionId,
              signal: exportSignal
            }) };
          };
          return fenced ? withWorkspaceSessionExclusive(binding.sessionId, exportSignal, finish) : finish();
        };
        let collected: Awaited<ReturnType<typeof collect>>;
        try {
          collected = await collect();
        } catch (error) {
          // Unproven: the runner may not hold the session in its cache, or a
          // lookup came right after this export's own stop. Initialize once
          // more in this lease; only that lookup by name may prove the loss.
          if (!(error instanceof WorkspaceRuntimeError) || error.code !== "workspace_session_lost" || exportSignal.aborted) throw error;
          logEvent("runtime_lifecycle", { subsystem: "workspace", stage: "export", work_stage: step, outcome: "degraded",
            code: error.code, action: "retry", run_id: runId });
          initialized.delete(runId);
          await exportRetryDelay(exportSignal);
          await renew();
          try {
            collected = await collect();
          } catch (retryError) {
            if (!(retryError instanceof WorkspaceSandboxMissing) || exportSignal.aborted) throw retryError;
            // The second lookup by name in this lease proves the disk gone.
            await renew();
            const others = await otherAttachedRuns(initial);
            const lost = await input.repository.markSessionLost({ operation: lease.operation, runId, runtimeSandboxId, sessionId: initial.sessionId });
            if (lost) await interruptAttachedRuns(initial, others);
            throw lost ? new WorkspaceConfirmedSessionLoss(lost) : retryError;
          }
        }
        const { binding, outputs } = collected;
        const batchId = outputs.find((output) => output.batchId)?.batchId;
        if (batchId) batch = { batchId, runtimeSandboxId: binding.runtimeSandboxId };
        exportCount = outputs.length;
        exportSkipped = outputs.skipped;
        if (outputs.length > 0) await exportActivity("running");
        const total = outputs.reduce((sum, output) => sum + output.byteSize, 0);
        if (
          outputs.length > input.config.outputMaxFiles ||
          total > input.config.outputTotalMaxBytes ||
          outputs.some((output) =>
            output.byteSize < 1 ||
            output.byteSize > input.config.outputFileMaxBytes ||
            !/^[a-f0-9]{64}$/u.test(output.checksum) ||
            !isSafeWorkspaceRelativePath(output.relativePath)
          )
        ) {
          throw new WorkspaceRuntimeError("workspace_output_limit_exceeded");
        }
        step = "seal";
        const identities = outputIdentities(outputs, input.config);
        if (!(await exportStep(() => input.repository.sealOutputCapture({ ...lease, capture: { id: capture.id, outputs: identities } })))) {
          throw new WorkspaceRuntimeError("workspace_output_export_failed");
        }
        if (handoff) {
          // Returned streams are lazy transport handles; all protected bytes
          // already live in the receiver's durable capture at this boundary.
          await Promise.allSettled(outputs.map((output) => output.body.cancel()));
          const recorded = await exportStep(() => outputs.length === 0
            ? input.repository.markExportComplete(lease)
            : input.repository.markExportPending(lease));
          if (!recorded) throw new WorkspaceRuntimeError("workspace_output_export_failed");
          if (outputs.length === 0) {
            await input.runtime.releaseOutputCapture?.({ captureId: capture.id, modelRunId: runId,
              operation: lease.operation, runtimeSandboxId: binding.runtimeSandboxId, sessionId: binding.sessionId,
              signal: exportSignal }).catch(() => undefined);
            // Nothing to transfer, but the reader learns what was left out.
            if (exportSkipped) await exportActivity("succeeded");
            return { status: "complete", files: [] };
          }
          return { status: "pending" };
        }
        step = "publish";
        const files: ThreadGeneratedFile[] = [];
        for (const output of outputs) {
          await renew();
          const storageKey = outputStorageKey(binding, output, lease.token);
          if (!(await exportStep(() => input.repository.prepareOutput({ ...lease, storageKey })))) {
            throw new WorkspaceRuntimeError("workspace_operation_stale");
          }
          // A first export of this key finds no object: that miss is the
          // write-once check's expected answer, not a storage failure.
          if (!(await objectMatches(input.storage, storageKey, output, exportSignal, true))) {
            if (!input.storage.putObjectStream) {
              throw new WorkspaceRuntimeError("workspace_output_export_failed");
            }
            try {
              await input.storage.putObjectStream({
                body: output.body,
                byteSize: output.byteSize,
                checksum: output.checksum,
                contentType: output.mimeType,
                signal: exportSignal,
                storageKey
              });
            } catch (error) {
              if (!(await objectMatches(input.storage, storageKey, output, exportSignal))) throw error;
            }
          }
          if (!(await objectMatches(input.storage, storageKey, output, exportSignal))) {
            throw new WorkspaceRuntimeError("workspace_output_export_failed");
          }
          await renew();
          files.push(await exportStep(() => input.repository.settleOutput({
            binding, token: lease.token,
            output: {
              byteSize: output.byteSize,
              checksum: output.checksum,
              mimeType: output.mimeType,
              relativePath: output.relativePath
            },
            storageKey
          })));
        }
        await renew();
        if (!(await exportStep(() => input.repository.markExportComplete(lease)))) {
          throw new WorkspaceRuntimeError("workspace_output_export_failed");
        }
        await input.runtime.releaseOutputCapture?.({ captureId: capture.id, modelRunId: runId,
          operation: lease.operation, runtimeSandboxId: binding.runtimeSandboxId, sessionId: binding.sessionId,
          signal: exportSignal }).catch(() => undefined);
        // Under the attached runs' shared operation the session stays theirs, and running.
        if (!sharedExport) {
          await input.repository.markSessionReady({
            ...activityWindow(),
            operation: ownedOperation(binding), sessionId: binding.sessionId
          });
        }
        if (files.length > 0 || exportSkipped) await exportActivity("succeeded");
        return { files, status: "complete" };
      } catch (error) {
        if (error instanceof WorkspaceConfirmedSessionLoss) retirementOperation = error.operation;
        // A lost lease or a loss this export did not confirm is an ordinary
        // failed attempt, never a missing disk.
        const code: WorkspaceRuntimeError["code"] = leaseLost || !(error instanceof WorkspaceRuntimeError) ||
          (error.code === "workspace_session_lost" && !(error instanceof WorkspaceConfirmedSessionLoss))
          ? "workspace_output_export_failed" : error.code;
        await exportActivity("failed", code === "workspace_output_limit_exceeded" ? code : "workspace_output_export_failed");
        // An unconfirmed cleanup keeps its code, so a restarted process ends the run with its wording too (`recoverHandoff`).
        const recorded = code === "workspace_output_limit_exceeded" ||
          code === "workspace_session_lost" ||
          code === "workspace_runtime_incompatible" ||
          code === "workspace_execution_cleanup_failed"
          ? code
          : "workspace_output_export_failed";
        const retryable = isRetryableWorkspaceExportErrorCode(recorded);
        logEvent("runtime_lifecycle", { error, subsystem: "workspace", stage: "export", work_stage: step,
          outcome: leaseLost ? "lost_lease" : "failed", code, prisma_code: databaseFailureCode(error),
          db_failure: databaseFailureKind(error), action: handoff || !retryable ? "fail" : "retry", run_id: runId,
          ...transactionTimingFields(transactionTimingOf(error)) });
        if (!leaseLost) {
          await exportStep(() => input.repository.markExportFailed({ ...lease, code: recorded })).catch(() => undefined);
        }
        // A runner stream that broke off reaches the run as the export failure it is; the record above names it.
        return failedExport({ code: code === "workspace_output_stream_incomplete" ? "workspace_output_export_failed" : code,
          retryable, status: "failed" }, error);
      } finally {
        clearInterval(heartbeatTimer);
        // A renewal still retrying stops after its current attempt.
        heartbeat.abort();
        await renewal.pending?.catch(() => undefined);
        if (batch && input.runtime.releaseOutputs) {
          await input.runtime.releaseOutputs({
            operation: lease.operation,
            batchId: batch.batchId,
            runtimeSandboxId: batch.runtimeSandboxId,
            sessionId: initial.sessionId,
            signal: AbortSignal.timeout(10_000)
          }).catch(() => undefined);
        }
        await this.settle({ onActivity, operation: retirementOperation, outcome: "completed", runId, userId, skipBrowserSave: true }).catch(() => undefined);
      }
    },
    async recoverExports({ limit, signal }) {
      if (recoveryWork) return recoveryWork;
      recoveryWork = (async () => {
        if (signal?.aborted) return { attempted: 0, completed: 0 };
        const batchLimit = limit !== undefined && Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 100) : 10;
        // Keep a fixed horizon for a sweep: new/retimestamped rows cannot
        // prevent reaching its end and revisiting previously deferred items.
        recoveryScanBefore ??= new Date();
        const candidates = await input.repository.exportRecoveryCandidates({
          ...(recoveryCursor ? { cursor: recoveryCursor } : {}),
          limit: batchLimit,
          staleBefore: recoveryScanBefore
        });
        let attempted = 0;
        let completed = 0;
        for (const candidate of candidates) {
          if (signal?.aborted) break;
          attempted += 1;
          try {
            const result = await this.finalize({ recovery: true, runId: candidate.runId, signal, userId: candidate.userId });
            if (result.status === "complete") completed += 1;
          } catch {
            // One unavailable binding must not monopolize later candidates.
          } finally {
            recoveryCursor = { runId: candidate.runId, updatedAt: candidate.updatedAt };
          }
        }
        if (candidates.length < batchLimit && !signal?.aborted) {
          recoveryCursor = undefined;
          recoveryScanBefore = undefined;
        }
        return { attempted, completed };
      })().finally(() => { recoveryWork = null; });
      return recoveryWork;
    },
    async prepareExecution({ onActivity, runId, signal, userId, workspace }) {
      const { binding } = await initializeWithLostSessionRecovery(await requireBinding(runId, userId, workspace), workspace, signal, onActivity);
      if (!binding.runtimeSandboxId) throw new WorkspaceRuntimeError("workspace_runtime_unavailable");
    },
    async prepareCarryover({ onActivity, runId, signal, userId, workspace }) {
      const initial = await input.repository.binding({ runId, userId });
      if (!initial || !exactBinding(initial, workspace) || !input.repository.pendingCarryover ||
        !await input.repository.pendingCarryover({ chatId: initial.chatId, runId })) return;
      try {
        await initializeWithLostSessionRecovery(await requireBinding(runId, userId, workspace), workspace, signal, onActivity);
      } catch (error) {
        // A cancellation stays one; any other start failure leaves the carried files unrestored.
        if (signal?.aborted || (error instanceof WorkspaceRuntimeError &&
          (error.code === "workspace_tool_cancelled" || error.code === "workspace_carryover_unavailable"))) throw error;
        throw new WorkspaceRuntimeError("workspace_carryover_unavailable");
      }
    },
    async tools({ runId, userId, workspace }) {
      // Reading the immutable catalog must also work after a capture handed
      // ownership back, so terminal provider recovery can finish that run.
      const binding = await input.repository.binding({ runId, userId });
      if (!binding || !exactBinding(binding, workspace)) throw new WorkspaceRuntimeError("workspace_runtime_incompatible");
      return workspaceRunTools(binding.toolDefinitions);
    }
  };
}

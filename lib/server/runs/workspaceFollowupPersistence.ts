import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { activeModelRunStatuses, json } from "./prismaRepositoryShared";
import {
  ActiveRunConflictError, WorkspaceRunConflictError, type PreparingRunAdmissionInput, type PreparingRunAdmissionResult
} from "./runRepositoryContract";

export const WORKSPACE_FOLLOWUP_WAIT_MS = 120_000;
export const WORKSPACE_FOLLOWUP_LEASE_MS = 30_000;

export class WorkspaceFollowupError extends Error {
  constructor(readonly code: "workspace_followup_invalid" | "workspace_followup_unavailable" |
    "workspace_followup_expired" | "workspace_followup_predecessor_failed" | "workspace_followup_interrupted" |
    "context_compaction_policy_retired" | "workspace_busy") {
    super(code);
    this.name = "WorkspaceFollowupError";
  }
}

/**
 * Refusals of a run's Workspace reservation that only mean the chat's previous run is still handing its Workspace
 * over (operator decision 2026-12-09, after 409s for messages sent right after an answer): its files are still being
 * exported, under a live export lease or a live export operation, or its run operation is closing. A send waits for
 * them as a successor (`prepareWorkspaceFollowupAdmission`) and a Regenerate briefly on the server
 * (`lib/server/runs/handlers.ts`). Every other refusal (maintenance, Reset, continuation, idle stop, deletion, open work,
 * an active main run, a failed session) refuses the message as before, and so does a hold whose lease lapsed, since its
 * takeover waits for every run of the chat, a waiting one included (`workspaceJoinRefusal`), or a hold over a Workspace
 * that is busy for real (`workspaceBusyForReal` in `lib/server/runs/prismaRepositoryPreparation.ts`).
 */
export const WORKSPACE_HELD_IN_PASSING: ReadonlySet<string> = new Set([
  "workspace_busy_live_export", "workspace_busy_join_export", "workspace_busy_join_closing"
]);

/** Whether a reservation was refused only because the chat's Workspace is held in passing (`WORKSPACE_HELD_IN_PASSING`). */
export function workspaceHeldInPassing(error: unknown): boolean {
  const conflict = error instanceof WorkspaceRunConflictError ||
    (error instanceof Error && error.name === "WorkspaceRunConflictError") ? error as WorkspaceRunConflictError : null;
  return conflict?.code === "workspace_busy" && conflict.reason !== undefined && WORKSPACE_HELD_IN_PASSING.has(conflict.reason);
}

/**
 * The predecessor a send names when the chat had no active run: admission waits behind the chat's previous main-agent
 * run, and only while the Workspace is held in passing (`WorkspaceFollowupAdmission.waitsFor`).
 */
export const WORKSPACE_FOLLOWUP_PREVIOUS_RUN = "previous";

export type WorkspaceFollowupClaim = Readonly<{ claimToken: string; runId: string; userId: string }>;
export type WorkspaceFollowupAdmission = Readonly<{
  admissionKey: string;
  predecessorRunId: string;
  snapshot: unknown;
  /**
   * `predecessor`: the run waits behind its chat's active run, whose answer is shown, and starts only as that run
   * releases it (`predecessorReleasesSuccessor`). `workspace`: the predecessor had settled when the message came, so
   * the run waits only while the chat's Workspace is held in passing, whatever that run's outcome; admission decides at
   * the reservation whether it waits at all (`insertAcceptedWorkspaceRunBinding`).
   */
  waitsFor: "predecessor" | "workspace";
}>;

/**
 * A successor starts after a complete predecessor, or after one whose
 * Workspace disk its own export proved lost: nothing of that disk is left to
 * hand over, and the successor's start recreates the Workspace with its
 * originals. Any other failure keeps the successor from starting (operator
 * decision 2026-10-26).
 */
export function predecessorReleasesSuccessor(predecessor: Readonly<{ errorPayload: unknown; status: string }>): boolean {
  if (predecessor.status === "complete") return true;
  const payload = predecessor.errorPayload;
  return predecessor.status === "error" && typeof payload === "object" && payload !== null && !Array.isArray(payload) &&
    (payload as Record<string, unknown>).code === "workspace_session_lost";
}

/** The stored snapshot's mark of a successor that waits only for the Workspace (`WorkspaceFollowupAdmission.waitsFor`). */
const WAITS_FOR_WORKSPACE = "waitsForWorkspace";

/** Whether a stored successor waits only for its chat's Workspace held in passing, not for its predecessor. */
export function followupWaitsForWorkspace(snapshot: unknown): boolean {
  return typeof snapshot === "object" && snapshot !== null && (snapshot as Record<string, unknown>)[WAITS_FOR_WORKSPACE] === true;
}

/** Whether a stored successor may start: one that waits only for the Workspace never depends on its predecessor's outcome. */
export function followupReleased(job: Readonly<{ predecessor: Readonly<{ errorPayload: unknown; status: string }>; snapshot: unknown }>): boolean {
  return followupWaitsForWorkspace(job.snapshot) || predecessorReleasesSuccessor(job.predecessor);
}

/** The failure of a successor whose wait ran out: one that waited only for the Workspace found it still busy. */
export function followupExpired(snapshot: unknown): WorkspaceFollowupError {
  return new WorkspaceFollowupError(followupWaitsForWorkspace(snapshot) ? "workspace_busy" : "workspace_followup_expired");
}

/** The caller holds the chat lock. Acceptance permits one waiting successor,
 * never another executor. A completed predecessor takes the ordinary path,
 * unless its Workspace is still held in passing (`waitsFor: "workspace"`). */
export async function prepareWorkspaceFollowupAdmission(
  tx: Prisma.TransactionClient, input: PreparingRunAdmissionInput
): Promise<WorkspaceFollowupAdmission | null> {
  // The main agent's runs only: background sub-agents run beside them and never hold off the user's next message
  // (one active run per thread, `agent_docs/RUN_CONTRACTS.md`).
  const active = await tx.modelRun.findMany({
    select: { id: true, workspaceWaitPending: true },
    where: { chatId: input.chatId, status: { in: activeModelRunStatuses }, subagentTurnId: null }
  });
  if (active.some((run) => run.workspaceWaitPending)) throw new ActiveRunConflictError();
  const followup = input.workspaceFollowup;
  if (!followup) {
    if (active.length) throw new ActiveRunConflictError();
    return null;
  }
  if (input.admissionKind !== "NORMAL_SEND" || !/^[a-f0-9]{64}$/u.test(followup.admissionKey)) {
    throw new WorkspaceFollowupError("workspace_followup_invalid");
  }
  if (followup.predecessorRunId === WORKSPACE_FOLLOWUP_PREVIOUS_RUN) {
    if (active.length) throw new ActiveRunConflictError();
    const [previous] = await tx.modelRun.findMany({
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { id: true }, take: 1,
      where: { chatId: input.chatId, subagentTurnId: null }
    });
    return previous ? workspaceOnlyWait(input, { ...followup, predecessorRunId: previous.id }) : null;
  }
  const [previous] = await tx.$queryRaw<Array<{
    answerCompletedAt: Date | null;
    assistantMessageId: string | null;
    status: string;
    workspaceSessionId: string | null;
  }>>(Prisma.sql`
    SELECT r."answerCompletedAt", r."assistantMessageId", r."status", w."workspaceSessionId"
    FROM "ModelRun" r LEFT JOIN "WorkspaceRunBinding" w ON w."modelRunId" = r."id"
    WHERE r."id" = ${followup.predecessorRunId} AND r."chatId" = ${input.chatId}
    FOR UPDATE OF r
  `);
  if (!previous?.answerCompletedAt || !previous.workspaceSessionId ||
    previous.assistantMessageId !== input.expectedActiveLeafId ||
    (input.workspaceAdmissionPlan && input.workspaceAdmissionPlan.sessionId !== previous.workspaceSessionId) ||
    active.some((run) => run.id !== followup.predecessorRunId)) {
    throw new ActiveRunConflictError();
  }
  if (previous.status === "complete") return workspaceOnlyWait(input, followup);
  if (!active.some((run) => run.id === followup.predecessorRunId)) {
    throw new WorkspaceFollowupError("workspace_followup_predecessor_failed");
  }
  return { ...followup, waitsFor: "predecessor" };
}

/**
 * A send after its predecessor settled may wait only for a Workspace held in passing, so it needs a Workspace to
 * reserve; otherwise it takes the ordinary path. The caller already refused it beside another active main-agent run,
 * and background sub-agent runs may go on beside it (`check_workspace_followup_ownership`,
 * `prisma/migrations/20261209190000_workspace_followup_beside_subagents/migration.sql`). A sub-agent wake-up never
 * waits this way, even when the answer it was sent behind settled before this transaction: a wait that times out would
 * keep its callbacks claimed by a run that never read them, while a refusal leaves them to the next delivery.
 */
function workspaceOnlyWait(
  input: PreparingRunAdmissionInput, followup: Readonly<{ admissionKey: string; predecessorRunId: string; snapshot: unknown }>
): WorkspaceFollowupAdmission | null {
  const wakeUp = "subagentCallbackClaim" in input && input.subagentCallbackClaim !== undefined;
  return input.workspaceAdmissionPlan && !wakeUp ? { ...followup, waitsFor: "workspace" } : null;
}

/**
 * The database's follow-up ownership guard refused a write: a waiting run would stand beside another executing
 * main-agent run (`check_workspace_followup_ownership`). Admission reads the chat's runs under its lock first, so only a
 * race reaches it, and it is the active run conflict it guards.
 */
export function isWorkspaceFollowupOwnershipConflict(error: unknown): boolean {
  return error instanceof Error && error.message.includes("workspace_followup_ownership_conflict");
}

export async function storeWorkspaceFollowupAdmission(
  tx: Prisma.TransactionClient, input: WorkspaceFollowupAdmission,
  chatId: string, created: PreparingRunAdmissionResult
): Promise<void> {
  await tx.workspaceFollowup.create({ data: {
    admissionKey: input.admissionKey, admissionResult: json(created), chatId,
    deadlineAt: new Date(Date.now() + WORKSPACE_FOLLOWUP_WAIT_MS), modelRunId: created.runId,
    predecessorRunId: input.predecessorRunId,
    snapshot: json(input.waitsFor === "workspace"
      ? { ...(input.snapshot as Record<string, unknown>), [WAITS_FOR_WORKSPACE]: true } : input.snapshot)
  } });
}

/** Caller locks the run before its job; cancellation uses the same order.
 * A current worker may settle rejected work after scope revocation, but that
 * cleanup authority never permits preparation or external dispatch. */
export async function assertWorkspaceFollowupClaim(
  tx: Prisma.TransactionClient, claim: WorkspaceFollowupClaim,
  purpose: "execution" | "settlement" = "execution"
): Promise<void> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT f."modelRunId" AS "id" FROM "WorkspaceFollowup" f
    JOIN "ModelRun" r ON r."id" = f."modelRunId"
    JOIN "Chat" c ON c."id" = r."chatId"
    JOIN "User" u ON u."id" = r."userId"
    WHERE f."modelRunId" = ${claim.runId} AND f."claimToken" = ${claim.claimToken}
      AND f."state" = 'preparing' AND f."leaseExpiresAt" > CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
      AND r."status" IN ('preparing', 'streaming') AND r."userId" = ${claim.userId}
      ${purpose === "execution" ? Prisma.sql`
        AND c."permanentDeletionAt" IS NULL AND NOT c."archived" AND u."status" = 'active'
        AND (c."temporaryRetentionDeadline" IS NULL OR c."temporaryRetentionDeadline" > CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
      ` : Prisma.empty}
    FOR UPDATE OF f
  `);
  if (rows.length !== 1) throw new WorkspaceFollowupError("workspace_followup_unavailable");
}

export function createWorkspaceFollowupRepository(prisma: PrismaClient) {
  return {
    async claim(now = new Date(), liveRunIds: readonly string[] = []): Promise<WorkspaceFollowupClaim | null> {
      return prisma.$transaction(async (tx) => {
        // A successor behind its predecessor, whichever engine ran that one.
        const [row] = await tx.$queryRaw<Array<{ runId: string; userId: string }>>(Prisma.sql`
          SELECT f."modelRunId" AS "runId", r."userId" FROM "WorkspaceFollowup" f
          JOIN "ModelRun" r ON r."id" = f."modelRunId"
          JOIN "ModelRun" p ON p."id" = f."predecessorRunId"
          WHERE r."status" IN ('preparing', 'streaming')
            ${liveRunIds.length ? Prisma.sql`AND r."id" NOT IN (${Prisma.join([...liveRunIds])})` : Prisma.empty}
            AND (
            (f."state" = 'waiting' AND
              (p."status" NOT IN ('preparing','queued','streaming','in_progress') OR f."deadlineAt" <= ${now}))
            OR (f."state" = 'preparing' AND (f."leaseExpiresAt" IS NULL OR f."leaseExpiresAt" <= ${now})))
          ORDER BY f."createdAt", f."modelRunId" LIMIT 1 FOR UPDATE OF f SKIP LOCKED
        `);
        if (!row) return null;
        const claimToken = randomUUID();
        await tx.workspaceFollowup.update({ where: { modelRunId: row.runId }, data: {
          claimToken, leaseExpiresAt: new Date(now.getTime() + WORKSPACE_FOLLOWUP_LEASE_MS), state: "preparing"
        } });
        return { ...row, claimToken };
      });
    },
    async hasPending(): Promise<boolean> {
      return await prisma.workspaceFollowup.count({ where: {
        state: { in: ["waiting", "preparing"] }, modelRun: { status: { in: ["preparing", "streaming"] } }
      } }) > 0;
    },
    async release(claim: WorkspaceFollowupClaim): Promise<void> {
      await prisma.workspaceFollowup.updateMany({ where: {
        modelRunId: claim.runId, claimToken: claim.claimToken, state: "preparing"
      }, data: { claimToken: null, leaseExpiresAt: null } });
    },
    async heartbeat(claim: WorkspaceFollowupClaim, now = new Date()): Promise<boolean> {
      const updated = await prisma.workspaceFollowup.updateMany({ where: {
        modelRunId: claim.runId, claimToken: claim.claimToken, state: "preparing",
        leaseExpiresAt: { gt: now }, modelRun: { userId: claim.userId, status: { in: ["preparing", "streaming"] } }
      }, data: { leaseExpiresAt: new Date(now.getTime() + WORKSPACE_FOLLOWUP_LEASE_MS) } });
      return updated.count === 1;
    },
    async load(claim: WorkspaceFollowupClaim) {
      return prisma.workspaceFollowup.findFirst({ where: {
        modelRunId: claim.runId, claimToken: claim.claimToken, state: "preparing",
        leaseExpiresAt: { gt: new Date() }, modelRun: { userId: claim.userId }
      }, include: {
        predecessor: { select: { errorPayload: true, status: true } },
        modelRun: { select: { chatId: true, createdAt: true, status: true, normalizedRequest: true,
          workspaceWaitPending: true } }
      } });
    },
    async markAnswerDispatched(claim: WorkspaceFollowupClaim): Promise<boolean> {
      return prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "ModelRun" WHERE "id" = ${claim.runId} FOR UPDATE`;
        await assertWorkspaceFollowupClaim(tx, claim);
        const run = await tx.modelRun.findUnique({ where: { id: claim.runId },
          select: { status: true, workspaceWaitPending: true } });
        if (run?.status !== "streaming" || run.workspaceWaitPending) return false;
        await tx.workspaceFollowup.update({ where: { modelRunId: claim.runId }, data: {
          admissionResult: Prisma.DbNull, snapshot: Prisma.DbNull, state: "dispatched",
          claimToken: null, leaseExpiresAt: null
        } });
        return true;
      });
    }
  };
}

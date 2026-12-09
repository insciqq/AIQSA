import type { Prisma } from "@prisma/client";
import failureCodes from "../observability/failureCodes.json";
import { describe, expect, it, vi } from "vitest";
import type { PreparingRunAdmissionInput } from "./runRepositoryContract";
import { ActiveRunConflictError, WorkspaceRunConflictError } from "./runRepositoryContract";
import {
  followupExpired, followupReleased, prepareWorkspaceFollowupAdmission, storeWorkspaceFollowupAdmission,
  WORKSPACE_FOLLOWUP_PREVIOUS_RUN, WORKSPACE_FOLLOWUP_WAIT_MS, WORKSPACE_HELD_IN_PASSING, workspaceHeldInPassing
} from "./workspaceFollowupPersistence";

type Row = Readonly<{ id: string; subagentTurnId: string | null; workspaceWaitPending: boolean }>;

/** A chat's runs as the admission's query reads them, honouring its `subagentTurnId` filter. */
function client(rows: readonly Row[]) {
  const findMany = vi.fn(async (args: { where: { subagentTurnId?: null } }) =>
    rows.filter((row) => !("subagentTurnId" in args.where) || row.subagentTurnId === args.where.subagentTurnId));
  return { findMany, tx: { modelRun: { findMany } } as unknown as Prisma.TransactionClient };
}

const input = { admissionKind: "NORMAL_SEND", chatId: "chat-1" } as unknown as PreparingRunAdmissionInput;

describe("the send's active-run guard", () => {
  it("admits the user's message while only background sub-agent runs are active in the chat", async () => {
    const { findMany, tx } = client([{ id: "bg-1", subagentTurnId: "turn-1", workspaceWaitPending: false },
      { id: "bg-2", subagentTurnId: "turn-2", workspaceWaitPending: false }]);
    await expect(prepareWorkspaceFollowupAdmission(tx, input)).resolves.toBeNull();
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ subagentTurnId: null }) }));
  });

  it("still refuses a second main-agent answer", async () => {
    const { tx } = client([{ id: "main-1", subagentTurnId: null, workspaceWaitPending: false },
      { id: "bg-1", subagentTurnId: "turn-1", workspaceWaitPending: false }]);
    await expect(prepareWorkspaceFollowupAdmission(tx, input)).rejects.toBeInstanceOf(ActiveRunConflictError);
  });
});

type ChatRun = Readonly<{ id: string; status: string; subagentTurnId: string | null; workspaceWaitPending: boolean }>;
const ACTIVE = new Set(["preparing", "queued", "in_progress", "streaming"]);

/**
 * A chat's runs as admission reads them: active main-agent runs, the chat's latest main-agent run, the count of its
 * active runs of any thread, and the named predecessor with its Workspace binding.
 */
function chat(runs: readonly ChatRun[], named: Readonly<Record<string, unknown>> | null = null) {
  const findMany = vi.fn(async (args: { orderBy?: unknown; where: { status?: unknown; subagentTurnId?: null } }) => {
    const main = runs.filter((run) => !("subagentTurnId" in args.where) || run.subagentTurnId === args.where.subagentTurnId);
    return args.orderBy ? main.slice(-1) : main.filter((run) => ACTIVE.has(run.status));
  });
  const count = vi.fn(async () => runs.filter((run) => ACTIVE.has(run.status)).length);
  const tx = { $queryRaw: vi.fn(async () => named ? [named] : []), modelRun: { count, findMany } } as unknown as Prisma.TransactionClient;
  return { count, findMany, tx };
}

const admissionKey = "a".repeat(64);
const plan = { sessionId: "ws-1" };
function offer(predecessorRunId: string, overrides: Readonly<Record<string, unknown>> = {}) {
  return { admissionKind: "NORMAL_SEND", chatId: "chat-1", expectedActiveLeafId: "answer-0", workspaceAdmissionPlan: plan,
    workspaceFollowup: { admissionKey, predecessorRunId, snapshot: { version: 1 } }, ...overrides } as unknown as PreparingRunAdmissionInput;
}
const settled = (status: string): ChatRun => ({ id: "run-0", status, subagentTurnId: null, workspaceWaitPending: false });

describe("a send after the previous answer settled", () => {
  it.each(["complete", "cancelled", "error"])("may wait only for the Workspace behind the chat's previous %s run", async (status) => {
    const { tx } = chat([{ ...settled(status), id: "older" }, settled(status)]);
    await expect(prepareWorkspaceFollowupAdmission(tx, offer(WORKSPACE_FOLLOWUP_PREVIOUS_RUN))).resolves.toEqual({
      admissionKey, predecessorRunId: "run-0", snapshot: { version: 1 }, waitsFor: "workspace" });
  });

  it("takes the ordinary path without a Workspace to wait for or a previous run", async () => {
    await expect(prepareWorkspaceFollowupAdmission(chat([settled("complete")]).tx,
      offer(WORKSPACE_FOLLOWUP_PREVIOUS_RUN, { workspaceAdmissionPlan: undefined }))).resolves.toBeNull();
    await expect(prepareWorkspaceFollowupAdmission(chat([]).tx, offer(WORKSPACE_FOLLOWUP_PREVIOUS_RUN))).resolves.toBeNull();
  });

  it("may wait beside the chat's background sub-agent runs, which go on without the main agent", async () => {
    // Only another main-agent run conflicts with a waiting one (`check_workspace_followup_ownership`).
    const background = { id: "bg-1", status: "streaming", subagentTurnId: "turn-1", workspaceWaitPending: false };
    await expect(prepareWorkspaceFollowupAdmission(chat([settled("cancelled"), background]).tx, offer(WORKSPACE_FOLLOWUP_PREVIOUS_RUN)))
      .resolves.toMatchObject({ predecessorRunId: "run-0", waitsFor: "workspace" });
    const binding = { answerCompletedAt: new Date(), assistantMessageId: "answer-0", workspaceSessionId: "ws-1" };
    await expect(prepareWorkspaceFollowupAdmission(chat([settled("complete"), background], { ...binding, status: "complete" }).tx,
      offer("run-0"))).resolves.toMatchObject({ predecessorRunId: "run-0", waitsFor: "workspace" });
  });

  it("leaves a wake-up to its own redelivery when the answer it was sent behind settled before the transaction", async () => {
    // The handler saw the run active and offered the wait behind it; a wait only for the Workspace would keep the
    // callbacks claimed by a run that may time out unread (review 2026-12-09).
    const binding = { answerCompletedAt: new Date(), assistantMessageId: "answer-0", status: "complete", workspaceSessionId: "ws-1" };
    const claim = { subagentCallbackClaim: { turns: [] } };
    await expect(prepareWorkspaceFollowupAdmission(chat([settled("complete")], binding).tx, offer("run-0", claim))).resolves.toBeNull();
    await expect(prepareWorkspaceFollowupAdmission(chat([settled("complete")]).tx, offer(WORKSPACE_FOLLOWUP_PREVIOUS_RUN, claim)))
      .resolves.toBeNull();
    // The same send without a claim still waits.
    await expect(prepareWorkspaceFollowupAdmission(chat([settled("complete")], binding).tx, offer("run-0")))
      .resolves.toMatchObject({ waitsFor: "workspace" });
  });

  it("never admits a second run beside an active or waiting main-agent run", async () => {
    for (const active of [{ status: "streaming", workspaceWaitPending: false }, { status: "preparing", workspaceWaitPending: true }]) {
      const { tx } = chat([settled("complete"), { id: "run-1", subagentTurnId: null, ...active }]);
      await expect(prepareWorkspaceFollowupAdmission(tx, offer(WORKSPACE_FOLLOWUP_PREVIOUS_RUN))).rejects.toBeInstanceOf(ActiveRunConflictError);
      // The same without an offer, and for a Regenerate.
      await expect(prepareWorkspaceFollowupAdmission(tx, input)).rejects.toBeInstanceOf(ActiveRunConflictError);
      await expect(prepareWorkspaceFollowupAdmission(tx, { ...input, admissionKind: "REGENERATE" } as PreparingRunAdmissionInput))
        .rejects.toBeInstanceOf(ActiveRunConflictError);
    }
  });

  it("waits only for the Workspace behind a named predecessor that completed meanwhile, and behind it while it still runs", async () => {
    const binding = { answerCompletedAt: new Date(), assistantMessageId: "answer-0", workspaceSessionId: "ws-1" };
    await expect(prepareWorkspaceFollowupAdmission(chat([settled("complete")], { ...binding, status: "complete" }).tx, offer("run-0")))
      .resolves.toMatchObject({ predecessorRunId: "run-0", waitsFor: "workspace" });
    await expect(prepareWorkspaceFollowupAdmission(chat([settled("streaming")], { ...binding, status: "streaming" }).tx, offer("run-0")))
      .resolves.toMatchObject({ predecessorRunId: "run-0", waitsFor: "predecessor" });
  });
});

describe("the Workspace held in passing", () => {
  it("is only a live export, a run's export and a closing run operation", () => {
    for (const reason of ["workspace_busy_live_export", "workspace_busy_join_export", "workspace_busy_join_closing"]) {
      expect(workspaceHeldInPassing(new WorkspaceRunConflictError("workspace_busy", reason))).toBe(true);
    }
    for (const reason of ["workspace_busy_join_not_run_operation", "workspace_busy_open_work", "workspace_busy_main_run_active",
      "workspace_busy_session_failed", "workspace_busy_session_state", "workspace_busy_session_mismatch",
      "workspace_busy_join_session_state", "workspace_busy_join_no_active_run", "workspace_busy_join_export_lapsed",
      "workspace_busy_join_closing_lapsed", undefined]) {
      expect(workspaceHeldInPassing(new WorkspaceRunConflictError("workspace_busy", reason))).toBe(false);
    }
    expect(workspaceHeldInPassing(new WorkspaceRunConflictError("workspace_disabled", "workspace_busy_live_export"))).toBe(false);
    for (const reason of WORKSPACE_HELD_IN_PASSING) expect(failureCodes).toContain(reason);
  });

  it("marks a stored successor that waits only for it, which no predecessor outcome holds back and whose timeout is workspace_busy", async () => {
    const create = vi.fn(async (_args: unknown) => ({}));
    const tx = { workspaceFollowup: { create } } as unknown as Prisma.TransactionClient;
    const created = { assistantMessageId: "answer-1", chatMemoryMode: "NORMAL", folderId: null, runId: "run-1", userMessageId: "message-1" } as const;
    const before = Date.now();
    await storeWorkspaceFollowupAdmission(tx, { admissionKey, predecessorRunId: "run-0", snapshot: { version: 1 }, waitsFor: "workspace" },
      "chat-1", created);
    const data = (create.mock.calls[0]![0] as { data: { deadlineAt: Date; predecessorRunId: string; snapshot: unknown } }).data;
    expect(data).toMatchObject({ predecessorRunId: "run-0", snapshot: { version: 1, waitsForWorkspace: true } });
    expect(data.deadlineAt.getTime()).toBeGreaterThanOrEqual(before + WORKSPACE_FOLLOWUP_WAIT_MS);
    expect(followupReleased({ predecessor: { errorPayload: null, status: "cancelled" }, snapshot: data.snapshot })).toBe(true);
    expect(followupExpired(data.snapshot).code).toBe("workspace_busy");

    await storeWorkspaceFollowupAdmission(tx, { admissionKey, predecessorRunId: "run-0", snapshot: { version: 1 }, waitsFor: "predecessor" },
      "chat-1", created);
    const behind = (create.mock.calls[1]![0] as { data: { snapshot: unknown } }).data.snapshot;
    expect(behind).toEqual({ version: 1 });
    expect(followupReleased({ predecessor: { errorPayload: null, status: "cancelled" }, snapshot: behind })).toBe(false);
    expect(followupExpired(behind).code).toBe("workspace_followup_expired");
  });
});

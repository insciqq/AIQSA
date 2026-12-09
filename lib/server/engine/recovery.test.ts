import { describe, expect, it, vi } from "vitest";
import { captureRunObservation } from "@/tests/support/runObservation";
import { createFakeComputerOps } from "../connect/fakeComputerOps.testFixtures";
import { freezeComputerBinding } from "../tools/computerBinding";
import { WorkspaceRuntimeError } from "../workspace/runtime";
import { failurePayload } from "./execution";
import { NATIVE_RUN_INTERRUPTED, reconcileNativeRuns, type NativeOrphanRun, type NativeRecoveryDeps } from "./recovery";

const workspace = { enabled: true, sessionId: "session-1" };

function orphan(id: string, extra: Partial<NativeOrphanRun> = {}): NativeOrphanRun {
  return { answerCompletedAt: null, assistantMessageId: `answer-${id}`, chatId: "chat", id, normalizedRequest: { workspace },
    userId: "user", ...extra };
}

function deps(orphans: readonly NativeOrphanRun[], live: readonly string[] = []) {
  const value = {
    bootedAt: new Date("2026-10-23T00:00:00Z"),
    findOrphans: vi.fn(async () => orphans),
    liveRunIds: () => live,
    repository: { failRun: vi.fn(async () => true) },
    runs: { complete: vi.fn(async () => true) },
    workspace: { recoverHandoff: vi.fn(async (): Promise<Readonly<{ status: "busy" | "ready" }>> => ({ status: "ready" })),
      settle: vi.fn(async () => ({}) as never) }
  } satisfies NativeRecoveryDeps;
  return value;
}

describe("native run recovery", () => {
  it("ends a run no execution owns interrupted, its Workspace retired and its work kept", async () => {
    const recovery = deps([orphan("run-1")]);
    await expect(reconcileNativeRuns(recovery, { userId: "user" })).resolves.toBe(1);
    expect(recovery.findOrphans).toHaveBeenCalledWith(expect.objectContaining({ userId: "user" }));
    expect(recovery.workspace.settle).toHaveBeenCalledWith(expect.objectContaining({ outcome: "failed", runId: "run-1", workspace }));
    expect(recovery.repository.failRun).toHaveBeenCalledWith("run-1", "answer-run-1", NATIVE_RUN_INTERRUPTED, { recoveryTerminal: true });
  });

  it("ends a cut-off run on the user's computer too, so what it left running there stops", async () => {
    const computer = freezeComputerBinding({ cwd: "~", deviceId: "0b6f1c2e-6a49-4c3e-9a51-3f1f0d2b7c11" },
      { arch: "amd64", name: "Laptop", online: true, os: "linux" });
    const ops = createFakeComputerOps();
    const recovery = { ...deps([orphan("run-computer", { normalizedRequest: { computer } }), orphan("run-plain")]), computer: ops };
    await expect(reconcileNativeRuns(recovery)).resolves.toBe(2);
    expect(ops.endedRuns).toEqual([{ deviceId: "0b6f1c2e-6a49-4c3e-9a51-3f1f0d2b7c11", runId: "run-computer", userId: "user" }]);
  });

  it("completes a run whose answer was published before the process stopped, once its hand-off released the Workspace", async () => {
    const recovery = deps([orphan("run-2", { answerCompletedAt: new Date() })]);
    await reconcileNativeRuns(recovery);
    expect(recovery.workspace.recoverHandoff).toHaveBeenCalledWith({ runId: "run-2", userId: "user", workspace });
    expect(recovery.workspace.settle).not.toHaveBeenCalled();
    expect(recovery.runs.complete).toHaveBeenCalledWith({ assistantMessageId: "answer-run-2", chatId: "chat", runId: "run-2", userId: "user" });
    expect(recovery.workspace.recoverHandoff.mock.invocationCallOrder[0]).toBeLessThan(recovery.runs.complete.mock.invocationCallOrder[0]!);
    expect(recovery.repository.failRun).not.toHaveBeenCalled();
  });

  it.each(["workspace_output_limit_exceeded", "workspace_execution_cleanup_failed"] as const)(
    "fails a published answer whose hand-off failed with %s, with the wording the live run shows (review 2026-12-09)", async (code) => {
      const recovery = deps([orphan("run-9", { answerCompletedAt: new Date() })]);
      recovery.workspace.recoverHandoff.mockRejectedValueOnce(new WorkspaceRuntimeError(code));
      await expect(reconcileNativeRuns(recovery)).resolves.toBe(1);
      expect(recovery.runs.complete).not.toHaveBeenCalled();
      expect(recovery.repository.failRun).toHaveBeenCalledExactlyOnceWith("run-9", "answer-run-9",
        failurePayload(new WorkspaceRuntimeError(code), true, true), { recoveryTerminal: true });
    });

  it("leaves a published answer to the next pass while its hand-off waits for the Workspace, and records the wait", async () => {
    const observation = await captureRunObservation();
    const recovery = deps([orphan("run-11", { answerCompletedAt: new Date() })]);
    // The stopped process's export still holds its lease, or another pass of this process runs the hand-off.
    recovery.workspace.recoverHandoff.mockResolvedValueOnce({ status: "busy" });
    await expect(reconcileNativeRuns(recovery)).resolves.toBe(0);
    expect(recovery.runs.complete).not.toHaveBeenCalled();
    expect(recovery.repository.failRun).not.toHaveBeenCalled();
    expect(recovery.workspace.settle).not.toHaveBeenCalled();
    expect(observation.records()).toContainEqual(expect.objectContaining({ event: "run_recovery", action: "wait", code: "workspace_busy",
      outcome: "waiting", run_id: "run-11" }));
    await expect(reconcileNativeRuns(recovery)).resolves.toBe(1);
    expect(recovery.runs.complete).toHaveBeenCalledOnce();
  });

  it("leaves a published answer to the next pass when its hand-off could not be read", async () => {
    const recovery = deps([orphan("run-10", { answerCompletedAt: new Date() })]);
    recovery.workspace.recoverHandoff.mockRejectedValueOnce(new Error("database"));
    await expect(reconcileNativeRuns(recovery)).resolves.toBe(0);
    expect(recovery.runs.complete).not.toHaveBeenCalled();
    expect(recovery.repository.failRun).not.toHaveBeenCalled();
  });

  it("leaves a run this process executes alone", async () => {
    const recovery = deps([orphan("run-3")], ["run-3"]);
    await expect(reconcileNativeRuns(recovery)).resolves.toBe(0);
    expect(recovery.repository.failRun).not.toHaveBeenCalled();
    expect(recovery.findOrphans).toHaveBeenCalledWith(expect.objectContaining({ liveRunIds: ["run-3"] }));
  });

  it("keeps going past a run it could not settle", async () => {
    const recovery = deps([orphan("run-4"), orphan("run-5")]);
    recovery.repository.failRun.mockRejectedValueOnce(new Error("database"));
    await expect(reconcileNativeRuns(recovery)).resolves.toBe(1);
  });

  it("records each terminal write it makes, which Admin Health counts as a run recovery failed", async () => {
    const observation = await captureRunObservation();
    const recovery = deps([orphan("run-6"), orphan("run-7"), orphan("run-8", { answerCompletedAt: new Date() })]);
    recovery.repository.failRun.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error("database"));
    await reconcileNativeRuns(recovery);
    expect(observation.records().filter((record) => record.event === "job_persistence")
      .map((record) => [record.run_id, record.subsystem, record.stage, record.outcome])).toEqual([
      ["run-6", "run_recovery", "fail", "confirmed"], ["run-7", "run_recovery", "fail", "unconfirmed"],
      ["run-8", "run_recovery", "complete", "confirmed"]
    ]);
  });
});

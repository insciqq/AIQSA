import { describe, expect, it } from "vitest";
import failureCodes from "../observability/failureCodes.json";
import { withWorkspaceSessionExclusive, workspaceJoinRefusal } from "./attachments";

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}

describe("exclusive Workspace lifecycle steps", () => {
  it("keeps a step exclusive when a queued waiter gives up meanwhile", async () => {
    const session = `session-${Math.random()}`;
    const entered: string[] = [];
    const held = gate();
    const first = withWorkspaceSessionExclusive(session, undefined, async () => { entered.push("first"); await held.opened; });
    const cancel = new AbortController();
    const second = withWorkspaceSessionExclusive(session, cancel.signal, async () => { entered.push("second"); });
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The last waiter gives up while the first one holds the step; only then does a third caller come.
    cancel.abort(new Error("gave up"));
    await expect(second).rejects.toThrow("gave up");
    const third = withWorkspaceSessionExclusive(session, undefined, async () => { entered.push("third"); });
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The third caller still waits for the first one's step, though the second one left the queue.
    expect(entered).toEqual(["first"]);
    held.open();
    await Promise.all([first, third]);
    expect(entered).toEqual(["first", "third"]);
    // Afterwards the session's queue is free again.
    await withWorkspaceSessionExclusive(session, undefined, async () => { entered.push("fourth"); });
    expect(entered).toEqual(["first", "third", "fourth"]);
  });
});

describe("why a run cannot join the chat's Workspace", () => {
  const session = { chatId: "chat-1", operationExpiresAt: null, state: "RUNNING" as const, version: 3 };
  const noAttachments = { modelRun: { findFirst: async () => null }, workspaceRunAttachment: { findMany: async () => [] } } as never;

  it("tells a run's export apart from the other exclusive owners", async () => {
    expect(await workspaceJoinRefusal(noAttachments, { ...session, operationOwner: "export:run-0:token" })).toBe("workspace_busy_join_export");
    for (const owner of ["maintenance:token", "reset:token", "continuation:token", "idle:token", "delete:token", null]) {
      expect(await workspaceJoinRefusal(noAttachments, { ...session, operationOwner: owner })).toBe("workspace_busy_join_not_run_operation");
    }
    const live = new Date(Date.now() + 60_000);
    const lapsed = new Date(Date.now() - 1);
    expect(await workspaceJoinRefusal(noAttachments, { ...session, operationExpiresAt: live, operationOwner: "export:run-0:token" }))
      .toBe("workspace_busy_join_export");
    expect(await workspaceJoinRefusal(noAttachments, { ...session, operationExpiresAt: lapsed, operationOwner: "export:run-0:token" }))
      .toBe("workspace_busy_join_export_lapsed");
    expect(await workspaceJoinRefusal(noAttachments, { ...session, operationExpiresAt: live, operationOwner: "run:run-0" }))
      .toBe("workspace_busy_join_closing");
    expect(await workspaceJoinRefusal(noAttachments, { ...session, operationExpiresAt: lapsed, operationOwner: "run:run-0" }))
      .toBe("workspace_busy_join_closing_lapsed");
  });

  it("names every refusal with a registered failure code, so the audit keeps it instead of `unknown`", async () => {
    const owners = [["export:run-0:token", null], ["export:run-0:token", new Date(Date.now() - 1)], ["maintenance:token", null],
      ["run:run-0", new Date(Date.now() + 60_000)], ["run:run-0", new Date(Date.now() - 1)], ["run:run-0", null]] as const;
    for (const [operationOwner, operationExpiresAt] of owners) {
      expect(failureCodes).toContain(await workspaceJoinRefusal(noAttachments, { ...session, operationExpiresAt, operationOwner }));
    }
  });
});

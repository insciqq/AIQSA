-- A message waiting for its chat's Workspace (`ModelRun.workspaceWaitPending`) may stand beside the chat's background
-- sub-agent runs (one active run per thread, operator decision 2026-10-29): only another main-agent run that executes
-- conflicts with it, unless that run is its predecessor and its answer is complete (operator decision 2026-12-09, after
-- a send was refused while a finished answer's files were still exported beside a background sub-agent, and a send
-- behind an answer still handing its Workspace off failed with an internal error beside one).
--
-- Only the check of the function changes: the main-agent run (`subagentTurnId` IS NULL, set together with
-- `subagentThreadId` by `ModelRun_subagent_turn_check`). One main-agent run per chat stays held by the unique indexes:
-- `ModelRun_one_active_per_chat_idx` (one non-waiting active run per thread, NULLS NOT DISTINCT, so one main-agent run)
-- and `ModelRun_one_workspace_wait_per_chat_idx` (one waiting run per chat).
--
-- Replacing the body of a function rewrites no row and locks no table; the constraint triggers that call it stay. The
-- previous release's writers keep working during the upgrade: the function refuses less, only a waiting run beside
-- sub-agent runs, and every main-agent conflict as before.
CREATE OR REPLACE FUNCTION "check_workspace_followup_ownership"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE affected_chat TEXT := COALESCE(NEW."chatId", OLD."chatId");
BEGIN
  IF EXISTS (
    SELECT 1 FROM "ModelRun" waiting
    WHERE waiting."chatId" = affected_chat AND waiting."workspaceWaitPending" AND waiting."status" = 'preparing'
      AND NOT EXISTS (SELECT 1 FROM "WorkspaceFollowup" f WHERE f."modelRunId" = waiting."id"
        AND f."state" IN ('waiting', 'preparing') AND f."snapshot" IS NOT NULL AND f."admissionResult" IS NOT NULL)
  ) OR EXISTS (
    SELECT 1 FROM "ModelRun" waiting
    JOIN "WorkspaceFollowup" f ON f."modelRunId" = waiting."id"
    JOIN "ModelRun" executing ON executing."chatId" = waiting."chatId" AND executing."subagentTurnId" IS NULL
      AND NOT executing."workspaceWaitPending" AND executing."status" IN ('preparing', 'queued', 'streaming', 'in_progress')
    WHERE waiting."chatId" = affected_chat AND waiting."workspaceWaitPending" AND waiting."status" = 'preparing'
      AND (executing."id" <> f."predecessorRunId" OR executing."answerCompletedAt" IS NULL)
  ) THEN
    RAISE EXCEPTION 'workspace_followup_ownership_conflict' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;

-- M5-1 (D136): the per-child actor's persisted action slot (01 §3.4). `pending_action` already exists in v1; v2 adds
-- when it was claimed and makes the CAS a store rule, so no code path can overwrite another action's claim.
ALTER TABLE thread_runs ADD COLUMN action_since INTEGER;           -- wall ms of the claim; NULL while pending_action is NULL

-- An ended run holds no action (the reap clears it in the same step that ends the run).
CREATE TRIGGER thread_runs_action_open BEFORE UPDATE OF pending_action ON thread_runs
WHEN NEW.pending_action IS NOT NULL AND OLD.run_state = 'ended'
BEGIN SELECT RAISE(ABORT, 'pending_action on an ended run'); END;

-- At most one action per child: a set claim changes only by a cancel replacing the successor of a stop_run
-- (ABORT-OWNER, D71) or by being cleared.
CREATE TRIGGER thread_runs_action_cas BEFORE UPDATE OF pending_action ON thread_runs
WHEN OLD.pending_action IS NOT NULL AND NEW.pending_action IS NOT NULL AND NEW.pending_action <> OLD.pending_action
  AND NOT (OLD.pending_action LIKE 'stop_run:%' AND NEW.pending_action = 'stop_run:cancel')
BEGIN SELECT RAISE(ABORT, 'pending_action is held by another action'); END;

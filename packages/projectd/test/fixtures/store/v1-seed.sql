-- Rows of the v1 fixture DB (M9-5, D258): a small project as a v1 install (migration 0001 only) left it, with every
-- table that holds operator data filled. `v1.db` is this file applied over 0001-init.sql; `migration-fixture.test.ts`
-- checks the two agree and migrates the db to the current head. Never edit these rows to make a migration pass: fix the
-- migration. Foreign keys are off while seeding (the references are circular); the test runs foreign_key_check.
PRAGMA foreign_keys = OFF;

INSERT INTO meta (k, v) VALUES ('project_id', '01JA0PROJECT0000000000000'), ('pkg_version', '0.1.0'),
  ('pi_version', '1.7.0'), ('prompt_version', 'p1');
INSERT INTO project (id, root, vcs, coord_mode, coord_state, capped, safe, coord_run_gen, coord_session_gen,
  instructions_hash, thread_seq, coord_miss_streak, revision)
  VALUES (1, '/home/op/work/shop', 'git', 'normal', 'idle', 0, 0, 7, 3, 'sha256:aaaa', 3, 0, 41);
INSERT INTO daemon_boots (id, pid, pid_start, os_boot_id, pkg_version, started_at, ended_at, clean) VALUES
  (1, 4101, 900001, 'boot-a', '0.1.0', 1700000000000, 1700003600000, 1),
  (2, 4377, 900777, 'boot-a', '0.1.0', 1700003700000, NULL, 0);
INSERT INTO operators (channel, channel_user_id, label, added_at) VALUES ('cli', 'uid:1000', 'op', 1700000000000);
INSERT INTO settings (key, value, revision, updated_at, updated_by) VALUES
  ('limits.code.deadline_min', '90', 2, 1700001000000, 'operator'),
  ('cost.thread_token_cap', '150000', 1, 1700001100000, 'operator');
INSERT INTO instruction_versions (hash, seen_at, confirmed_at, confirmed_by_message_id) VALUES
  ('sha256:aaaa', 1700000000000, 1700000060000, 'm-in-1');

INSERT INTO messages (id, dir, channel, external_id, author, kind, text, event_id, op_id, decision_id, created_at, seen_at) VALUES
  ('m-in-1', 'in', 'cli', 'c-1', 'operator', 'chat', 'Add a /health endpoint to the API.', 'ev-1', NULL, NULL, 1700000100000, NULL),
  ('m-out-1', 'out', 'cli', NULL, 'coordinator', 'ack', 'Started thread t1 for the health endpoint.', NULL, 'op-3', NULL, 1700000160000, 1700000170000),
  ('m-out-2', 'out', 'ntfy', NULL, 'projectd', 'card', 'Decision needed: which framework for the endpoint?', NULL, NULL, 'dec-1', 1700001500000, NULL),
  ('m-in-2', 'in', 'cli', 'c-2', 'operator', 'command', 'use express', 'ev-5', NULL, NULL, 1700001800000, NULL);
INSERT INTO events (id, target, origin, kind, priority, status, dedupe_key, payload, trust, thread_id, message_id, attempts, available_at, created_at, delivered_dispatch_id, acked_at, ack_op_id, auto_answered_at, retry_notice_at) VALUES
  ('ev-1', 'coordinator', 'operator', 'operator_message', 10, 'acked', 'msg:m-in-1', '{"message_id":"m-in-1"}', 'authority', NULL, 'm-in-1', 1, 1700000100000, 1700000100000, 'dsp-1', 1700000160000, 'op-3', NULL, NULL),
  ('ev-2', 'coordinator', 'thread', 'thread_report', 20, 'acked', 'rpt:rp-1', '{"report_id":"rp-1"}', 'advisory', 't1', NULL, 1, 1700000900000, 1700000900000, 'dsp-3', 1700000950000, NULL, NULL, NULL),
  ('ev-3', 't2', 'coordinator', 'thread_brief', 30, 'delivered', 'brief:t2', '{"thread":"t2"}', 'authority', 't2', NULL, 1, 1700001200000, 1700001200000, 'dsp-4', NULL, NULL, NULL, NULL),
  ('ev-4', 'coordinator', 'timer', 'timer_fired', 40, 'queued', 'timer:tm-1', '{"timer_id":"tm-1"}', 'data', 't3', NULL, 0, 1700002000000, 1700002000000, NULL, NULL, NULL, NULL, NULL),
  ('ev-5', 'coordinator', 'operator', 'operator_message', 10, 'queued', 'msg:m-in-2', '{"message_id":"m-in-2"}', 'authority', NULL, 'm-in-2', 0, 1700001800000, 1700001800000, NULL, NULL, NULL, NULL, NULL),
  ('ev-6', 'coordinator', 'projectd', 'digest', 50, 'in_digest', NULL, '{"members":["ev-4"]}', 'data', NULL, NULL, 0, 1700002000000, 1700002000000, NULL, NULL, NULL, NULL, NULL);
INSERT INTO digest_members (digest_id, event_id, open) VALUES ('ev-6', 'ev-4', 1);

INSERT INTO operations (id, scope, dispatch_id, run_gen, actor, tool, class, identity_digest, args_digest, args, status, intent, result, error, attempt, created_at, completed_at, resolved_by) VALUES
  ('op-1', 'ev-1', 'dsp-1', 1, 'coordinator', 'thread_start', 'db', 'id-1', 'ar-1', '{"title":"Health endpoint","type":"code"}', 'done', NULL, '{"thread":"t1"}', NULL, 1, 1700000120000, 1700000121000, NULL),
  ('op-2', 'ev-1', 'dsp-1', 1, 'coordinator', 'files_put', 'external', 'id-2', 'ar-2', '{"path":"notes/plan.md"}', 'uncertain', 'write notes/plan.md', NULL, 'killed before commit', 1, 1700000130000, NULL, NULL),
  ('op-3', 'ev-1', 'dsp-1', 1, 'coordinator', 'reply', 'external', 'id-3', 'ar-3', '{"kind":"ack"}', 'done', 'send ack', '{"message_id":"m-out-1"}', NULL, 1, 1700000150000, 1700000160000, NULL),
  ('op-4', 'sys:workspace:t1', NULL, NULL, 'projectd', 'workspace_create', 'external', 'id-4', 'ar-4', '{"thread":"t1"}', 'done', NULL, '{"path":"/home/op/work/shop-wt/t1"}', NULL, 1, 1700000125000, 1700000126000, NULL),
  ('op-5', 'ev-2', 'dsp-3', 2, 't1', 'report', 'db', 'id-5', 'ar-5', '{"kind":"checkpoint"}', 'done', NULL, '{"report":"rp-1"}', NULL, 1, 1700000890000, 1700000891000, NULL),
  ('op-6', 'ev-3', 'dsp-4', 1, 'coordinator', 'decision_open', 'db', 'id-6', 'ar-6', '{"question":"framework"}', 'done', NULL, '{"decision":"dec-1"}', NULL, 1, 1700001490000, 1700001491000, NULL),
  ('op-7', 'ev-3', 'dsp-4', 1, 't2', 'ticket_open', 'db', 'id-7', 'ar-7', '{"question":"which db?"}', 'done', NULL, '{"ticket":"tk-1"}', NULL, 1, 1700001300000, 1700001301000, NULL),
  ('op-8', 'ev-3', 'dsp-4', 1, 'coordinator', 'memory_set', 'db', 'id-8', 'ar-8', '{"key":"style"}', 'done', NULL, '{}', NULL, 1, 1700001400000, 1700001401000, NULL),
  ('op-9', 'ev-3', 'dsp-4', 1, 't2', 'memory_propose', 'db', 'id-9', 'ar-9', '{"key":"test_cmd"}', 'failed', NULL, NULL, 'key not allowed', 2, 1700001410000, 1700001411000, NULL);

INSERT INTO threads (id, seq, title, type, brief, model, state, state_cause, state_since, cause_first_at, parent_thread_id, current_run_id, run_gen, restarts_used, free_resumes, extensions, checkpoint_streak, provider_error_streak, report_miss_streak, steer_sent_period, wait_expires_at, cap_raises, active_ms, deadline_ms, ready_at, created_op_id, revision, created_at, terminal_at, closed_at) VALUES
  ('t1', 1, 'Health endpoint', 'code', 'Add GET /health returning 200 and the build sha.', 'faux/model', 'done', NULL, 1700000950000, NULL, NULL, NULL, 2, 1, 1, 0, 0, 0, 0, NULL, NULL, 0, 780000, 5400000, NULL, 'op-1', 9, 1700000120000, 1700000950000, NULL),
  ('t2', 2, 'Pick a database', 'readonly', 'Compare sqlite and postgres for the shop.', NULL, 'waiting_operator', 'ticket', 1700001300000, 1700001300000, NULL, 'run-t2-1', 1, 0, 0, 1, 2, 0, 1, 0, 1700087700000, 1, 420000, 3600000, NULL, NULL, 6, 1700001200000, NULL, NULL),
  ('t3', 3, 'Nightly cleanup', 'code', 'Remove dead feature flags.', NULL, 'waiting_timer', 'wake_me', 1700001900000, 1700001900000, NULL, NULL, 1, 0, 0, 0, 1, 0, 0, NULL, 1700002000000, 0, 90000, 5400000, 1700002000000, NULL, 4, 1700001700000, NULL, NULL);
INSERT INTO thread_runs (id, role, thread_id, run_state, pending_action, end_cause, session_file, proc_status, pid, pgid, pid_start, os_boot_id, agent_dir, containment, daemon_boot_id, started_at, ended_at, exit_code, exit_signal) VALUES
  ('run-c-7', 'coordinator', NULL, 'settled', NULL, NULL, '/state/sessions/coordinator/7/s.jsonl', 'alive', 4410, 4410, 910001, 'boot-a', '/state/agents/run-c-7', 'pgid_only', 2, 1700003700000, NULL, NULL, NULL),
  ('run-t1-1', 'thread', 't1', 'ended', NULL, 'done', '/state/sessions/threads/t1/s.jsonl', 'reaped', 4200, 4200, 905001, 'boot-a', '/state/agents/run-t1-1', 'pgid_only', 1, 1700000130000, 1700000950000, 0, NULL),
  ('run-t2-1', 'thread', 't2', 'settled', 'stop_run:wait', NULL, '/state/sessions/threads/t2/s.jsonl', 'alive', 4420, 4420, 910100, 'boot-a', '/state/agents/run-t2-1', 'pgid_only', 2, 1700003710000, NULL, NULL, NULL);
UPDATE threads SET current_run_id = NULL WHERE id = 't1';
INSERT INTO dispatches (id, thread_run_id, owner, run_gen, scope_event_id, mode, outcome, report_id, turns, counted_restart, started_at, settled_at) VALUES
  ('dsp-1', 'run-c-7', 'coordinator', 1, 'ev-1', 'initial', 'passed', NULL, 3, 0, 1700000105000, 1700000160000),
  ('dsp-2', 'run-t1-1', 't1', 1, 'ev-2', 'initial', 'interrupted', NULL, 5, 0, 1700000130000, 1700000600000),
  ('dsp-3', 'run-t1-1', 't1', 2, 'ev-2', 'resume', 'passed', 'rp-1', 4, 1, 1700000610000, 1700000950000),
  ('dsp-4', 'run-t2-1', 't2', 1, 'ev-3', 'initial', 'passed', 'rp-2', 2, 0, 1700001210000, 1700001300000);
INSERT INTO deliveries (event_id, dispatch_id, mode, delivered_at, outcome) VALUES
  ('ev-1', 'dsp-1', 'initial', 1700000105000, 'acked'), ('ev-2', 'dsp-3', 'resume', 1700000610000, 'acked'),
  ('ev-3', 'dsp-4', 'initial', 1700001210000, NULL);
INSERT INTO coord_failures (id, at, cause, dispatch_id) VALUES (1, 1700000500000, 'report_miss', 'dsp-1');
INSERT INTO child_pgids (id, thread_run_id, kind, pgid, leader_pid, leader_start, cgroup_path, os_boot_id, status, registered_at, ended_at, last_seen_at) VALUES
  (1, 'run-t1-1', 'shell', 4250, 4250, 905050, NULL, 'boot-a', 'reaped', 1700000300000, 1700000320000, 1700000319000),
  (2, 'run-t2-1', 'shell', 4430, 4430, 910150, NULL, 'boot-a', 'alive', 1700003720000, NULL, 1700003725000);
INSERT INTO workspaces (thread_id, kind, path, branch, base_ref, base_sha, base_dirty, status, head_sha, snapshot_sha, push_remote, pushed_sha, op_id, removed_at) VALUES
  ('t1', 'worktree', '/home/op/work/shop-wt/t1', 'pp/t1-health', 'main', 'abc123', 0, 'kept', 'def456', 'def456', NULL, NULL, 'op-4', NULL),
  ('t2', 'none', '/home/op/work/shop', NULL, NULL, NULL, 0, 'active', NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO reports (id, dispatch_id, thread_id, kind, summary, next, head_sha, session_entry_id, accepted, op_id, created_at) VALUES
  ('rp-1', 'dsp-3', 't1', 'done', 'Added /health with a test; CI green locally.', NULL, 'def456', 'se-91', 1, 'op-5', 1700000891000),
  ('rp-2', 'dsp-4', 't2', 'waiting', 'Need to know the expected data volume.', 'compare on volume', NULL, 'se-12', 1, 'op-7', 1700001301000);
UPDATE dispatches SET report_id = 'rp-1' WHERE id = 'dsp-3';
INSERT INTO tickets (id, thread_id, question, options, status, answer_event_id, op_id, decision_id, created_at, delivered_at) VALUES
  ('tk-1', 't2', 'Which expected data volume should I assume?', '["small","large"]', 'open', NULL, 'op-7', 'dec-1', 1700001301000, NULL);
INSERT INTO timers (id, owner, target_key, fire_at, attempt, status, fired_event_id, op_id, created_at) VALUES
  ('tm-1', 't3', 'wake', 1700002000000, 2, 'open', NULL, NULL, 1700001900000);
INSERT INTO decisions (id, thread_id, question, options, recommended, reason, origin, status, resolved_by, answer, answered_by_message_id, reminder_step, next_reminder_at, op_id, created_at, resolved_at, revision) VALUES
  ('dec-1', 't2', 'Which framework for the endpoint?', '["express","fastify"]', 0, 'Already a dependency.', 'coordinator', 'resolved', 'operator', 0, 'm-in-2', 1, NULL, 'op-6', 1700001491000, 1700001800000, 2);

INSERT INTO memory (key, value, source_kind, source_id, thread_proposed, expires_at, revision, updated_at) VALUES
  ('style', 'tabs, 120 columns', 'operator_message', 'm-in-1', 0, NULL, 2, 1700001401000),
  ('test_cmd', 'pnpm test', 'operator_cli', 'cli', 0, 1800000000000, 1, 1700001000000);
INSERT INTO memory_history (id, key, old_value, new_value, revision, source_kind, source_id, op_id, at) VALUES
  (1, 'style', NULL, 'spaces', 1, 'operator_message', 'm-in-1', NULL, 1700000500000),
  (2, 'style', 'spaces', 'tabs, 120 columns', 2, 'operator_message', 'm-in-1', 'op-8', 1700001401000);
INSERT INTO proposals (id, thread_id, key, value, reason, status, op_id, created_at) VALUES
  ('pr-1', 't2', 'db', 'sqlite for the shop', 'smaller ops burden', 'open', 'op-9', 1700001411000);
INSERT INTO checklists (owner, items, revision, updated_at) VALUES
  ('project', '[{"text":"ship /health","done":true}]', 3, 1700000960000);
INSERT INTO usage (id, dispatch_id, thread_id, turn, input_tokens, output_tokens, cache_tokens, cost_micros, at, pool) VALUES
  (1, 'dsp-1', NULL, 1, 1200, 300, 0, 4500, 1700000110000, 'normal'),
  (2, 'dsp-3', 't1', 1, 5200, 900, 3000, 21000, 1700000700000, 'normal'),
  (3, 'dsp-4', 't2', 1, 800, 150, 0, 3100, 1700001250000, 'operator_reserve');
INSERT INTO outbox (id, channel, message_id, body, dedupe_key, idempotent, status, attempts, next_attempt_at, last_error, created_at, sent_at) VALUES
  ('ob-1', 'cli', 'm-out-1', 'Started thread t1', 'out:m-out-1', 1, 'sent', 1, 1700000160000, NULL, 1700000160000, 1700000161000),
  ('ob-2', 'ntfy', 'm-out-2', 'A decision is waiting', 'out:m-out-2', 1, 'pending', 2, 1700004000000, 'connect ECONNREFUSED', 1700001500000, NULL);
INSERT INTO audit (id, at, actor, origin, action, subject, run_gen, event_id, op_id, detail) VALUES
  (1, 1700000000000, 'projectd', NULL, 'daemon_start', 'boot:1', NULL, NULL, NULL, '{}'),
  (2, 1700000121000, 'coordinator', 'operator', 'thread_start', 't1', 1, 'ev-1', 'op-1', '{"seq":1}'),
  (3, 1700000950000, 't1', 'thread', 'report_accept', 'rp-1', 2, 'ev-2', 'op-5', '{"kind":"done"}');

PRAGMA foreign_keys = ON;

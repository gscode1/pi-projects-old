CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT;   -- project_id, pkg/pi/prompt versions
CREATE TABLE project (                                            -- exactly one row
  id INTEGER PRIMARY KEY CHECK (id = 1), root TEXT NOT NULL, vcs TEXT NOT NULL CHECK (vcs IN ('git','none')),
  coord_mode TEXT NOT NULL DEFAULT 'normal' CHECK (coord_mode IN ('normal','degraded')),               -- 01
  coord_state TEXT NOT NULL DEFAULT 'down' CHECK (coord_state IN
    ('down','launching','idle','dispatching','streaming','settled','stopping','backoff')),               -- 01 §2.1
  capped INTEGER NOT NULL DEFAULT 0, safe INTEGER NOT NULL DEFAULT 0, fault_class TEXT,   -- project fault (01 §2.3)
  coord_run_gen INTEGER NOT NULL DEFAULT 0, coord_session_gen INTEGER NOT NULL DEFAULT 0,
  instructions_hash TEXT, thread_seq INTEGER NOT NULL DEFAULT 0,
  starts_refusal_posted_at INTEGER,                               -- D52: one post per rolling 24 h window; starts
                                                                  -- counted from threads.created_at
  coord_miss_streak INTEGER NOT NULL DEFAULT 0,                   -- 01 K4b/K6 (D16)
  coord_provider_error_streak INTEGER NOT NULL DEFAULT 0,         -- 01 K8 (D20, D64)
  coord_idle_session_file TEXT,                                   -- 01 K7: respawn with --session
  revision INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE TABLE daemon_boots (id INTEGER PRIMARY KEY, pid INTEGER NOT NULL, pid_start INTEGER NOT NULL,
  os_boot_id TEXT NOT NULL, pkg_version TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER,
  clean INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE TABLE operators (channel TEXT NOT NULL, channel_user_id TEXT NOT NULL, label TEXT, added_at INTEGER NOT NULL,
  PRIMARY KEY (channel, channel_user_id)) STRICT;
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL) STRICT; -- operator overrides; defaults in config (04)
CREATE TABLE instruction_versions (hash TEXT PRIMARY KEY, seen_at INTEGER NOT NULL, confirmed_at INTEGER,
  confirmed_by_message_id TEXT REFERENCES messages(id)) STRICT;

CREATE TABLE messages (id TEXT PRIMARY KEY, dir TEXT NOT NULL CHECK (dir IN ('in','out')), channel TEXT NOT NULL,
  external_id TEXT, author TEXT NOT NULL CHECK (author IN ('operator','coordinator','projectd')),
  kind TEXT NOT NULL DEFAULT 'chat' CHECK (kind IN ('chat','command','outcome','info','question','ack',
    'notice','catch_up','card')),                                 -- 04 §0; `author` tells the two `ack` uses apart
  text TEXT NOT NULL, event_id TEXT REFERENCES events(id), op_id TEXT REFERENCES operations(id),
  decision_id TEXT REFERENCES decisions(id),                      -- kind 'card' and card reminders (D65)
  created_at INTEGER NOT NULL, seen_at INTEGER, UNIQUE (channel, external_id)) STRICT;
CREATE INDEX messages_unseen ON messages(created_at) WHERE dir = 'out' AND seen_at IS NULL;

CREATE TABLE events (id TEXT PRIMARY KEY, target TEXT NOT NULL,   -- 'coordinator' | thread id
  origin TEXT NOT NULL CHECK (origin IN ('operator','operator_attached','coordinator','thread','projectd','timer',
    'trigger')),
  kind TEXT NOT NULL, priority INTEGER NOT NULL,                  -- kind, origin, trust, priority: 01 §5.4 (D75)
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','in_digest','delivered','acked','superseded','dead')),
  dedupe_key TEXT UNIQUE, payload TEXT NOT NULL, trust TEXT NOT NULL CHECK (trust IN ('authority','advisory','data')),
  thread_id TEXT REFERENCES threads(id), message_id TEXT REFERENCES messages(id),
  attempts INTEGER NOT NULL DEFAULT 0, available_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
  delivered_dispatch_id TEXT REFERENCES dispatches(id), acked_at INTEGER, ack_op_id TEXT REFERENCES operations(id),
  auto_answered_at INTEGER, retry_notice_at INTEGER) STRICT;   -- retry_notice_at: one K6 post per event (D63)
CREATE INDEX events_ready ON events(target, priority, available_at) WHERE status = 'queued';
CREATE INDEX events_inflight ON events(delivered_dispatch_id) WHERE status = 'delivered';
CREATE TABLE digest_members (digest_id TEXT NOT NULL REFERENCES events(id),
  event_id TEXT NOT NULL REFERENCES events(id), open INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (digest_id, event_id)) STRICT;
CREATE UNIQUE INDEX digest_one_open ON digest_members(event_id) WHERE open = 1;
CREATE TABLE deliveries (event_id TEXT NOT NULL REFERENCES events(id),
  dispatch_id TEXT NOT NULL REFERENCES dispatches(id),            -- the per-dispatch delivered-id set (01 §8.8)
  mode TEXT NOT NULL CHECK (mode IN ('initial','resume','nudge','member')), delivered_at INTEGER NOT NULL,
  outcome TEXT CHECK (outcome IN ('acked','unacked','rejected','interrupted')),  -- NULL while open
  PRIMARY KEY (event_id, dispatch_id)) STRICT;
CREATE INDEX deliveries_dispatch ON deliveries(dispatch_id);
CREATE TABLE outbox (id TEXT PRIMARY KEY, channel TEXT NOT NULL, message_id TEXT REFERENCES messages(id),
  body TEXT NOT NULL, dedupe_key TEXT UNIQUE, idempotent INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','sending','sent','uncertain','dead','cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL, last_error TEXT,
  created_at INTEGER NOT NULL, sent_at INTEGER) STRICT;
CREATE INDEX outbox_due ON outbox(next_attempt_at) WHERE status = 'pending';

CREATE TABLE operations (id TEXT PRIMARY KEY, scope TEXT NOT NULL,  -- scope_event_id or 'sys:<kind>:<subject>'
  dispatch_id TEXT REFERENCES dispatches(id), run_gen INTEGER,    -- fencing stamp
  actor TEXT NOT NULL,                                            -- coordinator | thread id | projectd | operator
  tool TEXT NOT NULL, class TEXT NOT NULL CHECK (class IN ('db','external')),
  identity_digest TEXT NOT NULL, args_digest TEXT NOT NULL, args TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','done','failed','uncertain')),
  intent TEXT, result TEXT, error TEXT, attempt INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, completed_at INTEGER, resolved_by TEXT,   -- 'reconciler' | 'operator:<msg id>'
  UNIQUE (scope, tool, identity_digest)) STRICT;
CREATE INDEX operations_open ON operations(status, created_at) WHERE status IN ('pending','uncertain');

CREATE TABLE threads (id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, title TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('readonly','code')), brief TEXT NOT NULL, model TEXT,
  state TEXT NOT NULL CHECK (state IN ('queued','ready','running','stalled','waiting_timer',
    'waiting_coordinator','waiting_operator','done','failed','cancelled','closed')),          -- 01
  state_cause TEXT, state_since INTEGER NOT NULL, cause_first_at INTEGER,  -- expiry measured from first entry (P5)
  parent_thread_id TEXT REFERENCES threads(id), current_run_id TEXT REFERENCES thread_runs(id),
  run_gen INTEGER NOT NULL DEFAULT 0,                             -- +1 per dispatch; every write fences on it
  restarts_used INTEGER NOT NULL DEFAULT 0, free_resumes INTEGER NOT NULL DEFAULT 0,
  extensions INTEGER NOT NULL DEFAULT 0,                          -- D9
  checkpoint_streak INTEGER NOT NULL DEFAULT 0,                   -- 01 O4 no-progress count (D1)
  provider_error_streak INTEGER NOT NULL DEFAULT 0,               -- 01 §2.3 single-child provider_down (D20)
  report_miss_streak INTEGER NOT NULL DEFAULT 0,                  -- 01 O7 consecutive misses (D76)
  steer_sent_period INTEGER,                                      -- 01 R8c: `extensions` value when the steer was sent
  wait_expires_at INTEGER,                                        -- 01 T18: set when the carrying digest is delivered, or at entry while capped / under a project fault (D72)
  cap_raises INTEGER NOT NULL DEFAULT 0,                          -- 01 §1.6 "raise" option (D66)
  active_ms INTEGER NOT NULL DEFAULT 0, deadline_ms INTEGER NOT NULL,
  ready_at INTEGER,                                               -- FIFO for slots; in the future = wait (D64)
  created_op_id TEXT REFERENCES operations(id), revision INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, terminal_at INTEGER, closed_at INTEGER) STRICT;
CREATE INDEX threads_ready ON threads(ready_at) WHERE state IN ('queued','ready');
CREATE TABLE thread_runs (id TEXT PRIMARY KEY,                    -- one pi process; id = run token = agent dir name
  role TEXT NOT NULL CHECK (role IN ('coordinator','thread')), thread_id TEXT REFERENCES threads(id),
  run_state TEXT NOT NULL CHECK (run_state IN
    ('launching','dispatching','streaming','settled','ending','ended')),                                -- 01
  pending_action TEXT,                                            -- CAS, at most one action per child (01 §3.4)
  end_cause TEXT, session_file TEXT, proc_status TEXT NOT NULL CHECK (proc_status IN
    ('spawning','alive','exited','reaped','never_started','stale','unkillable')),
  pid INTEGER, pgid INTEGER, pid_start INTEGER, os_boot_id TEXT, agent_dir TEXT NOT NULL,   -- ChildHost identity
  containment TEXT CHECK (containment IN ('scope','pgid_only')),  -- 03 §4.3; scope name in child_pgids(kind='cgroup')
  daemon_boot_id INTEGER NOT NULL REFERENCES daemon_boots(id), started_at INTEGER NOT NULL, ended_at INTEGER,
  exit_code INTEGER, exit_signal TEXT, CHECK ((role = 'thread') = (thread_id IS NOT NULL))) STRICT;
CREATE UNIQUE INDEX thread_runs_one_open ON thread_runs(role, ifnull(thread_id, '')) WHERE run_state <> 'ended';
CREATE INDEX thread_runs_slots ON thread_runs(role) WHERE run_state <> 'ended';
CREATE TABLE dispatches (id TEXT PRIMARY KEY, thread_run_id TEXT NOT NULL REFERENCES thread_runs(id),
  owner TEXT NOT NULL, run_gen INTEGER NOT NULL,                  -- owner: 'coordinator' | thread id
  scope_event_id TEXT NOT NULL REFERENCES events(id),
  mode TEXT NOT NULL CHECK (mode IN ('initial','resume','nudge','continue')),
  outcome TEXT CHECK (outcome IN ('passed','missed','aborted','rejected','interrupted')),
  report_id TEXT REFERENCES reports(id), turns INTEGER NOT NULL DEFAULT 0, counted_restart INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL, settled_at INTEGER, UNIQUE (owner, run_gen)) STRICT;
CREATE TABLE coord_failures (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, cause TEXT NOT NULL,  -- 01 §2.2 counter
  dispatch_id TEXT REFERENCES dispatches(id)) STRICT;
CREATE TABLE child_pgids (id INTEGER PRIMARY KEY, thread_run_id TEXT NOT NULL REFERENCES thread_runs(id),
  kind TEXT NOT NULL CHECK (kind IN ('shell','cgroup')), pgid INTEGER, leader_pid INTEGER, leader_start INTEGER,
  cgroup_path TEXT, os_boot_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('alive','exited','reaped','stale','unkillable')),
  registered_at INTEGER NOT NULL, ended_at INTEGER,
  last_seen_at INTEGER) STRICT;                                  -- 03 §4.1 (D70): last tick poll that found the group non-empty
CREATE INDEX child_pgids_live ON child_pgids(thread_run_id) WHERE status = 'alive';

CREATE TABLE workspaces (thread_id TEXT PRIMARY KEY REFERENCES threads(id),
  kind TEXT NOT NULL CHECK (kind IN ('worktree','shared','none')), path TEXT NOT NULL, branch TEXT,
  base_ref TEXT, base_sha TEXT, base_dirty INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('creating','active','kept','superseded','removed','orphaned')),
  head_sha TEXT, snapshot_sha TEXT, push_remote TEXT, pushed_sha TEXT,   -- collect (§5, D34)
  op_id TEXT REFERENCES operations(id), removed_at INTEGER) STRICT;
CREATE UNIQUE INDEX workspace_shared_lease ON workspaces(kind) WHERE kind = 'shared' AND status IN ('creating','active');
CREATE UNIQUE INDEX workspace_path ON workspaces(path) WHERE kind = 'worktree' AND status <> 'removed';  -- D76
CREATE TABLE reports (id TEXT PRIMARY KEY, dispatch_id TEXT NOT NULL REFERENCES dispatches(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  kind TEXT NOT NULL CHECK (kind IN ('waiting','done','failed','checkpoint')),                           -- 01, D15
  summary TEXT NOT NULL CHECK (length(CAST(summary AS BLOB)) <= 1024), next TEXT,
  head_sha TEXT, session_entry_id TEXT, accepted INTEGER NOT NULL, op_id TEXT NOT NULL REFERENCES operations(id),
  created_at INTEGER NOT NULL) STRICT;                            -- checkpoint = last accepted row (P18)
CREATE INDEX reports_thread ON reports(thread_id, created_at);
CREATE TABLE tickets (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id), question TEXT NOT NULL,
  options TEXT, status TEXT NOT NULL CHECK (status IN ('open','satisfied','delivered','expired','cancelled')), -- 01
  answer_event_id TEXT REFERENCES events(id), op_id TEXT NOT NULL REFERENCES operations(id),
  decision_id TEXT REFERENCES decisions(id),                      -- linked card (D65); T18 waits while it is open
  created_at INTEGER NOT NULL, delivered_at INTEGER) STRICT;     -- expiry: threads.wait_expires_at (P42, D76)
CREATE INDEX tickets_open ON tickets(thread_id) WHERE status IN ('open','satisfied');
CREATE TABLE timers (id TEXT PRIMARY KEY, owner TEXT NOT NULL, target_key TEXT NOT NULL,  -- owner: coordinator|tid
  fire_at INTEGER NOT NULL, attempt INTEGER NOT NULL DEFAULT 1,  -- backoff step per owner (thread), D1
  status TEXT NOT NULL CHECK (status IN ('open','satisfied','delivered','expired','cancelled')),     -- 01
  fired_event_id TEXT REFERENCES events(id), op_id TEXT REFERENCES operations(id), created_at INTEGER NOT NULL) STRICT;
CREATE UNIQUE INDEX timers_one_open ON timers(owner, target_key) WHERE status = 'open';
CREATE INDEX timers_due ON timers(fire_at) WHERE status = 'open';
CREATE TABLE decisions (id TEXT PRIMARY KEY, thread_id TEXT REFERENCES threads(id), question TEXT NOT NULL,
  options TEXT NOT NULL, recommended INTEGER NOT NULL, reason TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('coordinator','projectd')),   -- D10: blocking iff thread_id IS NOT NULL
  status TEXT NOT NULL CHECK (status IN ('open','resolved','cancelled')),  -- CAS open → …; cards never expire
  resolved_by TEXT CHECK (resolved_by IN ('operator','coordinator')), answer INTEGER,
                                          -- operator: pp decide or decision_close; coordinator: only T20 (01 §1.5)
  answered_by_message_id TEXT UNIQUE REFERENCES messages(id),     -- a message closes at most one card
  reminder_step INTEGER NOT NULL DEFAULT 0, next_reminder_at INTEGER,
  op_id TEXT NOT NULL REFERENCES operations(id), created_at INTEGER NOT NULL, resolved_at INTEGER,
  revision INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE INDEX decisions_open ON decisions(next_reminder_at) WHERE status = 'open';

CREATE TABLE memory (key TEXT PRIMARY KEY, value TEXT NOT NULL CHECK (length(value) <= 300),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('operator_message','decision','proposal','operator_cli')), -- 03 §6.2
  source_id TEXT NOT NULL, thread_proposed INTEGER NOT NULL DEFAULT 0, expires_at INTEGER,
  revision INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL) STRICT;  -- 50-row cap checked in code
CREATE TABLE memory_history (id INTEGER PRIMARY KEY, key TEXT NOT NULL, old_value TEXT, new_value TEXT,
  revision INTEGER NOT NULL, source_kind TEXT NOT NULL, source_id TEXT NOT NULL,
  op_id TEXT REFERENCES operations(id), at INTEGER NOT NULL) STRICT;
CREATE TABLE proposals (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id), key TEXT NOT NULL,
  value TEXT NOT NULL, reason TEXT, status TEXT NOT NULL CHECK (status IN ('open','accepted','rejected','expired')),
  op_id TEXT NOT NULL REFERENCES operations(id), created_at INTEGER NOT NULL) STRICT;
CREATE TABLE checklists (owner TEXT PRIMARY KEY,                  -- 'project' | thread id
  items TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL) STRICT;

CREATE TABLE usage (id INTEGER PRIMARY KEY, dispatch_id TEXT NOT NULL REFERENCES dispatches(id),
  thread_id TEXT REFERENCES threads(id), turn INTEGER NOT NULL,    -- thread_id NULL = coordinator
  input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cache_tokens INTEGER NOT NULL DEFAULT 0,
  cost_micros INTEGER NOT NULL, at INTEGER NOT NULL,
  pool TEXT NOT NULL DEFAULT 'normal' CHECK (pool IN ('normal','operator_reserve')),  -- 01 §7 reserve while capped
  UNIQUE (dispatch_id, turn)) STRICT;  -- source: spike S14
CREATE INDEX usage_window ON usage(at);
CREATE INDEX usage_thread ON usage(thread_id) WHERE thread_id IS NOT NULL;
-- No budget_reservations table (D7 as amended, Fable FB4): the cost guard reads usage directly.

CREATE TABLE audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL,
  origin TEXT, action TEXT NOT NULL, subject TEXT, run_gen INTEGER, event_id TEXT, op_id TEXT, detail TEXT) STRICT;
CREATE INDEX audit_subject ON audit(subject, at);
CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;

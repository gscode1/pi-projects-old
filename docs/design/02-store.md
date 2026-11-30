# 02: Store, crash consistency, workspaces and topology (normative)

Status: design for prd.md rev 3, 2026-11-29. Resolves themes **C** and **K** and the store parts of **L** in
`reviews/00-consolidated.md`, under the decisions in `design/00-decisions.md` (D1-D81; Fable rulings folded in as rev 3.1, issue-hunt choices D60-D81 as rev 3.2). "MUST" and "MUST NOT" are binding. State
enums and event names belong to `design/01-runtime.md` (final); the CHECKs marked `-- 01` copy them. Tool schemas, wire
formats, CLI and config belong to `design/04-interfaces.md`. Terms: a **child run** is one `thread_runs` row (one pi
process, `run_state` per 01 §1.2; the coordinator uses the same table). A **dispatch** is one pi run inside it (one
prompt until `agent_settled`; 01 calls it a "run"), numbered by the owner's `run_gen`. Process effects go through
`ChildHost` (D24, owned by 03 §4.0); workspace effects go through `WorkspaceProvider` (D24, owned here, §5).

## 1. Durability model

**Principle.** `projectd` is the only writer of `project.db`. Every change of state is a transaction. The effects outside
the DB are a small, closed set (§1.4). Each one is bracketed by an **operation row** that is written *before* the effect.

### 1.1 Inbox: events to agents

- Anything that prompts a child is an **event** row (operator message, hint, timer, ticket answer, `thread_send`, brief,
  attach input per D12, projectd notice, digest). No prompt reaches a child except as a delivery of an event. Resumes
  and "end the run with report" nudges are **re-deliveries of the interrupted event** (`deliveries.mode`).
- Kinds, origin, trust and priority: 01 §5.4 (D75) is the only source.
- Lifecycle (`events.status`): `queued` → `delivered` → `acked`; or `queued` → `in_digest` → (delivered as a member) →
  `acked`. A dispatch that ends without acking puts the event back to `queued`; only an **attributable failed dispatch** (01 §4: thread events, +1 per O7 miss; coordinator events, +1 when delivered
  alone and the run ends in a run-end miss or a K6 failure; never provider/transport errors, cap stops, fault stops,
  restarts, gaps or operator stops) adds `attempts + 1` (D61). `superseded` marks a digest whose members went back to `queued`, and an event that was never
  delivered before its thread became `done`/`failed` (D71). `dead` (at `events.dead_after_attempts`) marks an event
  the runtime gave up on; the runtime MUST create an operator notice in the same transaction (G3), a template reply
  for an operator message (D61).
- **Inbound dedupe:** an operator message is stored as `messages(channel, external_id)` UNIQUE. The `messages` row and
  its event commit in one transaction. Only after that commit does the channel get its acknowledgement (CLI: the socket
  response). A trigger (v1.1) dedupes on `events.dedupe_key = 'trig:<source>:<source_event_id>'`.
- **Delivery** is at least once (01 T-dispatch). One transaction inserts the `dispatches` row (`run_gen + 1`),
  `deliveries(event_id, dispatch_id)`, sets `events.status = 'delivered'`, `delivered_dispatch_id` and
  `run_state = 'dispatching'`. Only then is the prompt written to stdin. After a crash, a delivered event with no ack
  is queued again; operations (§2) make the duplicate dispatch harmless.
- **Acks** are accepted only for `(event_id, dispatch_id)` pairs in `deliveries` for the current dispatch (P17,
  M-min2), inside the visible-action operation's transaction (`UPDATE events … WHERE id=? AND delivered_dispatch_id=?
  AND status='delivered'`). A thread acks implicitly: the T-run-end transaction of a dispatch with an accepted `report`
  acks every event delivered in it (`deliveries.outcome='acked'`, `events.ack_op_id` = the report op, D61). A
  degraded-mode template answer sets `auto_answered_at` and leaves the event unacked (01 §2.2).

### 1.2 Digest membership

- One transaction inserts the digest event, inserts a `digest_members` row for every member and sets each member to
  `in_digest`. A member belongs to at most one open digest (partial unique index).
- Delivering the digest writes `deliveries` rows for the digest (`initial`) and for every member (`member`). The
  coordinator acks member ids. An ack of the digest id acks every member delivered in that dispatch.
- While K3 is in one-event mode (after any K6 failure and in `backoff`, D62), a digest carries exactly one member, the
  oldest queued hint; a queued digest with more members is first `superseded`, its membership closed and its members
  set back to `queued`. A one-member digest delivered alone counts as that hint delivered alone for `attempts` and
  `dead`; the digest row never gains `attempts` (01 §4, D87).
- A flush (01 §5.3, D106) puts every due queued hint into the digest: into the one still `queued` if there is one
  (its `digest_members` grow and its `members` payload is rewritten in the same transaction), else into a new one. In
  one-event mode a flush makes a one-member digest only when no digest is queued.
- At dispatch end, unacked members go back to `queued` and join the next digest. The digest becomes `acked` if all its
  members are acked, else `superseded`. A member is never shown twice in one dispatch. The rotation handoff lists unacked
  ids only, as "will be delivered next" (M-min1).

### 1.3 Outbox: messages to the operator

- **CLI is DB-only.** A `reply` or projectd notice is a `messages(dir='out')` row; a CLI client pulls rows over the
  operator socket with a cursor and sets `seen_at`. The commit *is* the delivery: no crash duplicates or loses it.
  `pp status` shows the unseen count (P43).
- **Push channels are external.** ntfy (and Telegram in v1.1) get an `outbox` row in the same transaction as the
  `messages` row. Lifecycle: `pending` → `sending` (attempts + 1, committed before the HTTP call) → `sent`; on error back
  to `pending` with `last_error` and a backoff of 30 s, 2, 10 and 30 min, then hourly; `dead` after 24 h, with an audit
  row and a `pp status` flag (D237-D240). Total channel failure is a documented gap (G3 wording, P43).
- After a crash, a `sending` row returns to `pending` if `idempotent=1` (ntfy: content-free, a duplicate is harmless),
  else it becomes `uncertain` (§1.5).

### 1.4 Side-effect rule (applies to every handler)

| Class | Examples | Protocol |
|---|---|---|
| **DB** | `reply` (CLI), `no_reply_needed`, `decision_*`, `thread_start` (D68), `thread_send`, `memory_*`, `checklist_set`, `wake_me`, `report`, `ask_coordinator`, `propose_fact`, ack, state transitions, cost guard reads | One transaction: operation lookup or insert, every row the effect touches, audit, `operations.status='done'` with the result. No I/O inside the transaction. The response is sent after the commit |
| **External** | worktree create (projectd's own `sys:worktree_create:<tid>`, D68)/snapshot/remove, branch push (`WorkspaceProvider`), `files_put`, child spawn, reap/kill (`ChildHost`), push send | **Txn 1:** operation `pending` with an `intent` naming every artefact by a deterministic name (path, branch, run token, temp file). **Effect.** **Txn 2:** `done` (or `failed`) plus the rows that depend on it. Each kind has a reconciler (§4 step 6) that decides the outcome from the artefacts alone |

- A handler checks every limit the schema cannot express (byte lengths such as `report.summary` ≤ 1024 bytes:
  `E_TOO_LARGE`) before its transaction. A constraint violation (`SQLITE_CONSTRAINT`) is a bug: the transaction rolls
  back and the call gets `E_INTERNAL`; it never enters `safe` mode (§4, D81).
- A transaction MUST NOT `await`, and no effect runs inside one (better-sqlite3 is synchronous). Downstream idempotency
  comes from deterministic names: a repeated effect finds its own artefact (worktree path, branch, temp file, `PP-Op:`
  commit trailer) and completes the row instead of making a second copy.

### 1.5 `uncertain`

- An operation is `uncertain` when its effect may or may not have happened and the reconciler can neither prove nor
  disprove it (a git probe fails; a non-idempotent send crashed in `sending`; v1.1 irreversible tools). Every v1
  external effect has a probe, so in v1 `uncertain` arises only when a probe fails.
- projectd MUST NOT retry an uncertain operation automatically. In one transaction it writes an audit row, a chat
  notice and a push ("operation X by thread T may have run; check and resolve"). A call with the same identity returns
  `E_UNCERTAIN`. The next prompt to the owner lists the operation as "uncertain, do not retry".
- **The operator resolves it** with `pp op resolve <op-id> --done|--not-done` (operator socket): `--done` →
  `done, result={"operator_confirmed":true}`; `--not-done` → `failed` (a later call may run it again). A later
  successful startup probe may also resolve it, with an audit row.

## 2. Operation identity and idempotency (replaces `(event_id, tool, ordinal)`)

- **Scope.** Every dispatch has a `scope_event_id`: the event it was started for. A resume or nudge dispatch reuses the
  scope of the dispatch it continues (01 §3.5: a resume reuses the interrupted event id). The model never supplies a
  key. projectd derives the scope from the agent stream the call arrives on (D5, D24: stream → child run → current
  `run_gen` → dispatch); a stale `run_gen` gets `E_STALE_RUN` before any lookup (01 §3.4). Thread calls are keyed exactly like
  coordinator calls although the model passes no event id. A `continue` dispatch (01 O4) is scoped to the first event it
  coalesces, or to a projectd `continue` event. projectd's own operations use `scope = 'sys:<kind>:<subject>'`.
- **Key.** `UNIQUE(scope, tool, identity_digest)`. `identity_digest` is the SHA-256 of the canonical JSON (sorted keys,
  NFC strings, trimmed text) of the tool's **identity fields**. `args_digest` is the same over all arguments. The order
  of model calls plays no part.
- **On a call:** no row → insert and execute; `done` + same `args_digest` → stored result with `replayed: true`;
  `done` + different `args_digest` → `E_CONFLICT {op_id, previous_args_summary, previous_result}`, no effect;
  `pending` → wait (in flight in this process); `failed` → execute again (`attempt + 1`); `uncertain` → `E_UNCERTAIN`.
  So a call identical to an earlier one in the same scope never runs twice; the tool docs say so.
- **Told on resume.** Every resume or redelivery prompt lists its scope's `done` and `uncertain` operations (op id,
  tool, args summary, result: "already done; do not repeat"), from the DB. Completed built-in calls (bash, edit) come
  from a best-effort session-file parse with a fallback text (P18).

Identity fields (provisional; `04-interfaces.md` owns the final schemas):

| Tool | Identity fields | Effect if args differ |
|---|---|---|
| `thread_start` (normalised title: NFC, trimmed, inner whitespace collapsed, lower-cased); `ask_coordinator` (question); `memory_set`/`_delete` (key, expected_revision); `thread_restart`/`_cancel`/`_close` (thread_id); `wake_me` (target or `"none"`; in another scope, an open timer with that target is re-armed, D76) | as listed | conflict (no second thread, card or write) |
| `report`, `no_reply_needed` | none (one per scope) | conflict |
| `reply`, `thread_send`, `files_put`, `propose_fact`, `checklist_set` | all args (`files_put`: path + content sha256) | never (different args are a new operation) |

## 3. Child process records

- **Run token** = `thread_runs.id` (a 128-bit ULID). It names the child's agent dir `agents/<id>/`, which appears in
  argv as `--agent-dir`. pi overwrites its process title, so argv does not show it; pi exports it as
  `PI_CODING_AGENT_DIR`, which the best-effort orphan check of 03 §1.1 reads (Linux).
- **Slot.** A thread holds a slot exactly while it has a `thread_runs` row with `run_state <> 'ended'` (01 glossary).
  There is no separate slot column; the count is an indexed query inside the admission transaction.
- **Launch handshake (01 T-admit, T-spawn):**
  1. **Txn 1 (admit):** the thread transition, `thread_runs(run_state='launching', proc_status='spawning')` (which takes
     the slot), all guarded by the cost check (D7, §7) in one transaction. No `spawn` operation row: the run row's
     `proc_status` (`spawning` → `alive` or `never_started`) is the intent and the outcome (D98).
  2. Create `agents/<id>/` (§6.3) and call `ChildHost.spawn` (local: `node <pi>/dist/bundle/cli.js …` with
     `detached: true`, own pgid; 03 §1.1).
  3. **Txn 2**, in the same event-loop turn as `spawn()` returns: record `pid`, `pgid = pid`, `pid_start` (Linux:
     `/proc/<pid>/stat` field 22 plus btime; macOS: `ps -o lstart= -p`), `os_boot_id` (Linux:
     `/proc/sys/kernel/random/boot_id`; macOS: `sysctl kern.bootsessionuuid`); `alive`.
  4. If `spawn()` throws: one transaction sets `proc_status='never_started'`, `run_state='ended'`, which
     releases the slot.
- **Crash between 2 and 3:** the child loses its agent stream and exits by the package's fd-3 EOF rule (03 §2.1
  step 4, spike S22). At startup each `spawning` row is also looked up by the best-effort orphan check of 03 §1.1
  (same uid, `pi` title, `PI_CODING_AGENT_DIR` = `agents/<id>`; Linux only): a match is recorded and reaped; no match
  → `never_started`.
- **Bash shells (D6, D35), register before run.** The package's bash override (owned by 03 §2.1) spawns each command
  detached, with the shell's fd 3 replaced by a gate pipe the package holds; the shell blocks on the gate. The package
  sends `shell_start {tool_call_id, pgid}` on the agent stream. projectd reads the leader's start time itself, commits a
  `child_pgids(kind='shell', status='alive')` row and acks. Only then does the package open the gate and the command
  run. No ack within `bash.gate_ack_timeout` (10 s; projectd dead or stalled) → the package SIGKILLs the group and fails the tool. So no command
  ever runs unrecorded. While the run's `pending_action` is set, `shell_start` is refused (no row; the package kills
  the group and fails the tool), so no command starts during a stop (D70). `shell_exit` does not end the row: it becomes `exited` only when `kill(-pgid, 0)` returns
  `ESRCH` (`&` children stay in the group). Spike S8c verifies this.
- **Reap rule (P21; owner 03 §4.1).** A signal goes to a recorded group only when `os_boot_id` equals the current boot
  **and** the identity check of 03 §4.1 passes (leader alive with the recorded start time). A leaderless group is
  best effort only: never signalled when historical (startup); the row becomes `stale`, audit `stale_pgid`, one
  operator notice per startup. A row registered by this daemon boot and polled non-empty at every tick since
  (`kill(-pgid,0)`, time stored in `last_seen_at`; observed at every tick) may be signalled after its leader exited only
  when the four proofs of 03 §4.1 hold (D70): otherwise nothing is signalled and the row becomes `exited` with audit
  `pgid_reused`; if members cannot be enumerated it is treated as historical (`stale`). On Linux
  the cgroup scope is the real containment.
- **Order (D38, `ChildHost.killTree`, 03 §4.2):** SIGTERM the pi pid and every `alive` shell group at the same moment,
  wait 10 s, then SIGKILL the pi group and every shell group that is still non-empty. Linux with a systemd user session:
  also kill the child's cgroup scope (`child_pgids` row `kind='cgroup'`).
- **Confirmed reap** = the direct child's exit was observed (or the identity check proves it gone) **and**
  `kill(-pgid, 0)` returns `ESRCH` for the pi group and for every `alive` shell group. Only then does **one transaction**
  set `proc_status='reaped'`, the shell groups to `reaped`, `run_state='ended'` (releasing the slot) and the `reap`
  operation to `done` (01 T-reap). A group that survives SIGKILL for 60 s keeps the run
  in `ending` (slot held), becomes `unkillable` and raises an operator notice.
- **No lock file (P22, owner of this issue).** The `thread_runs` row is the session lock: at most one non-ended child
  run per owner (partial unique index). Its owner is `daemon_boot_id`; a row from an earlier boot is stale by
  definition and is reaped at startup (§4 step 4), never waited on. The instance lock (§6.2) excludes a second
  projectd. A manual `pi --session` on the same file is a documented gap.

## 4. Startup recovery (projectd, in order)

1. **Instance lock** (§6.2). If it fails, exit 75 with "already running (pid, start)".
2. **Open the store:** pragmas (§7), `PRAGMA quick_check`, then `user_version`. If it is lower than the package's
   version: back up and migrate (§6.4). If it is higher: exit 78 (downgrade refused).
3. **Boot row:** `daemon_boots` insert (pid, start, os boot id, versions). If the previous row has `clean=0`, this start
   follows a crash. Three crash starts in 30 min → enter `safe` mode (step 11) and send a notice.
4. **Reap every child.** The agent streams (fd 3) died with the old process, so children are never re-adopted. For every
   `thread_runs` row with `run_state <> 'ended'`: apply §3 (scan for `spawning` rows, identity check,
   TERM → KILL, confirm). Then every `child_pgids` row in `alive`. Each confirmation is its own transaction, as in §3.
   These resumes are caused by projectd and do not count against restart budgets (P10).
5. **Close interrupted runs** (one transaction per child run, after its reap): open dispatches and deliveries →
   `interrupted`; their events → `queued` for a resume, without `attempts + 1` (D61); digests as in §1.2; `end_cause='projectd_restart'`. A non-empty
   `pending_action` means "process exit done, apply its successor" (01 §8.6); otherwise the runtime's resume path.
6. **Reconcile pending operations** (per kind, oldest first):

| Kind | Probe | Proven done | Proven not done | Probe fails |
|---|---|---|---|---|
| `worktree_create` | `git worktree list --porcelain`, `git rev-parse --verify <branch>`, `git -C <path> status --porcelain`, the worktree's `locked` marker | path on branch **and** status empty **and** no `locked` marker → `done` (D68) | partial checkout → `git worktree remove --force`, `prune`, add again at the same path; branch only → re-add worktree; neither → run the effect again; then `done` (`int.workspace_ready`) | `uncertain` |
| `worktree_snapshot` | `git log -1 --format=%B <branch>` has the trailer `PP-Op: <id>` | `done` | run again | `uncertain` |
| `worktree_remove` | path absent from `git worktree list` | `done` | run again | `uncertain` |
| `files_put` | final file sha256 = intent sha | `done` | temp file has the sha → rename → `done`; neither → `failed` | `uncertain` |
| `branch_push` (`collect`) | `git ls-remote <remote> refs/heads/<branch>` | remote sha = intent sha → `done`, `pushed_sha`, post "t<n> delivered: sha" | op `failed` + post "delivery of t<n> interrupted; run `pp deliver t<n>`"; never pushed at startup (D39, D69) | `uncertain` |
| `spawn`, `reap` | handled in step 4 | — | — | — |
| push (`outbox` `sending`) | none | — | idempotent → `pending`; else `uncertain` | — |

7. **Sweep:** `files/**/.pp-tmp-*` with no pending operation; agent dirs of reaped runs (kept 7 days if failed).
   Worktree dirs with no `workspaces` row are audited `orphaned`, **never deleted**, and listed by `pp doctor`.
8. **Timers:** due `wake_me` timers fire once, coalesced per owner; due wait expiries and reminders move to
   `now + 5 min` (01 §6, P49). One transaction.
9. **Hand over to the runtime:** threads with an interrupted run → `ready` (ahead of new starts). The coordinator is
   `down` and is always rotated (D16, K1); it gets the unacked events again.
10. **Notice:** if step 3 found a crash start, the operator gets "projectd restarted at T after an unclean stop; N runs
    resumed, M operations uncertain" (chat and push) (G3).
11. **Open the operator socket, start the tick.** `safe` mode skips the tick's ladder and all deliveries.

**Implementation (M5-5, D152-D155).** Steps 4-5 and 9 for threads are `recover/threads.ts` (the coordinator's stay in
`coord/recover.ts`; both reap through `recover/reap.ts`), run right after the operator socket opens so a message sent
during recovery is stored and answered (FS-15); steps 6-8 beyond the `files_put` and workspace reconcilers are in
`recover/sweep.ts`; step 10 is `postStartupNotice`. Safe mode on a store failure is `recover/safe.ts` behind a guard on
`Txns`, retried by the tick every `safe.retry`.

**Store failure (P19).** Any write error (`SQLITE_FULL`, `IOERR`, `BUSY` after the busy timeout; not
`SQLITE_CONSTRAINT`, which is `E_INTERNAL`, §1.4) → `safe` mode: no
deliveries, no ladder actions, no external effects; tool calls return `E_STORE`; one line on stderr and one direct ntfy
POST that bypasses the outbox (best effort). A write is retried every 30 s. On success, safe mode ends with an audit row
and a chat notice. Children keep running until they block on projectd.

## 5. Workspaces

**Seam (D24).** Every workspace effect goes through `WorkspaceProvider`; v1 has one local implementation (this
section). Signatures are owned by 04; semantics here:

| Method | When (01) | Local effect | Operation kind |
|---|---|---|---|
| `inspect(thread, base)` → `{kind, cwd, branch, base_sha, base_dirty, dirty_count}` | before `thread_start`'s transaction (D68): reads only, so `base_sha` and `base_dirty` return to the caller at once while the add runs later | `git rev-parse`, `git status` | — |
| `prepare(intent)` | `worktree`: projectd's own operation `sys:worktree_create:<tid>`, inserted `pending` by `thread_start` (T1) and run after it returns; `shared`: lease row taken in the T2 admission transaction (D101, not a provider call); `none`: no-op (row only) | worktree add (repairs a partial add) | `worktree_create` |
| `snapshot(intent)` → `{head_sha, snapshot_sha?, skipped?}` | every terminal state (O1, O2, T24), **after** `int.reaped`; its op is inserted `pending` in the terminal transaction (D67) | snapshot commit | `worktree_snapshot` |
| `push(intent)` → `{pushed_sha}` | only on `pp deliver` (D39, D280: `deliver.push` is removed); intent `{remote, branch, sha}` takes the sha the snapshot recorded | `git push <remote> <sha>:refs/heads/<branch>` by projectd (D34) | `branch_push` |
| `cleanup(intent)` | `close` (T27: operator, coordinator, or `tm.retention` auto-close), superseded parent | worktree remove (never forced) + prune | `worktree_remove` |
| `probe(op)` | startup step 6 (§4) | the probes of §4 step 6 | — |

"`collect`" in 01 and below names the terminal pair: `snapshot`, then `push` when D39 allows it (D100). Every method
takes the intent its operation row recorded in Txn 1, so a re-run repeats exactly the recorded effect.

The child only ever sees `cwd`; it reaches the store, files and memory only through the agent stream (D24).

- **Kinds.** `worktree` (a `code` thread in a git project); `shared` (a `code` thread in a non-git project: cwd = the
  project root); `none` (`readonly`: cwd = the project root, no write tools). Rows (D76): `worktree` gets its row
  `creating` at `thread_start` and `active` when the add is proven; `none` gets its row `active` at `thread_start`;
  `shared` gets its row `active` at its first admission and becomes `kept` at its terminal state, which releases the
  lease. Only `worktree` paths are unique (`shared` and `none` share the project root).
- **Location.** `$XDG_DATA_HOME/pi-projects/worktrees/<project-id>/<thread-id>-<slug>/`, outside the project tree and
  the protected state dir. Branch `pp/<thread-id>-<slug>` (slug from the title, `[a-z0-9-]`, ≤ 30 chars).
- **Base.** The project root's current `HEAD`, resolved to a sha at `thread_start` (`base_ref`, `base_sha` stored), or
  an optional `base` ref. A linked follow-up (D11) defaults to the parent's branch tip after its snapshot.
- **Dirty base (D27 as amended, Fable FB19).** If `git status --porcelain --untracked-files=no` in the project root
  is not empty, `thread_start` still starts and returns `base_dirty: true` with `dirty_count`; the coordinator prompt
  tells it to mention this to the operator. The worktree never includes uncommitted changes, and the result says so.
  There is no `allow_dirty_base` argument and no `E_DIRTY_BASE`.
- **Dependencies.** A fresh worktree has no installed dependencies; installing them is the thread's job within the
  bash time limit (thread prompt, 03 §7.3).
- **Creation** is an external operation (§1.4) owned by projectd, not by the tool call (D68): `thread_start` commits the
  thread `queued(workspace_creating)`, the `workspaces` row `creating` and the `sys:worktree_create:<tid>` op `pending`
  in one transaction and returns; then `git -c core.hooksPath=/dev/null worktree add -b <branch> <path> <base_sha>`;
  Txn 2 sets the workspace `active` (T31). A failed add → op `failed`, thread `failed` (T30). T2 never admits a thread
  whose worktree is not `active`, so a spawn never meets a missing cwd. Every git call made by projectd sets
  `core.hooksPath=/dev/null`. Diffs use `--no-ext-diff --no-textconv`.
- **Ownership.** One thread owns a worktree and is its only writer; projectd writes only snapshot commits.
- **Non-git.** At most one `code` thread holds the `shared` lease, from start until terminal (waiting states included,
  because its changes are in the tree). A partial unique index enforces this. Other `code` threads stay `queued` with
  cause `workspace_busy`. Copy-on-start is v1.1. Without git, no snapshot or rollback exists. `pp init` warns about it.
- **Deliverables (`collect`).** On `done`, `failed` or `cancelled`, projectd records `head_sha`. If the worktree is
  dirty (untracked files included, ignored files excluded), projectd commits everything (`--no-verify`, author
  `pi-projects`, trailer `PP-Op: <op-id>`) and stores `snapshot_sha`. The snapshot is capped (Fable FB25): more than
  `workspace.snapshot_max_files` (1000) changed files or `workspace.snapshot_max_bytes` (50 MiB) in total → no
  snapshot commit, the worktree is kept as is, and the operator gets a notice naming the counts.
  The snapshot runs only after the child and its shell groups are reaped (`int.reaped`), so nothing writes the tree
  while it is committed; its op row is `pending` from the terminal transaction on, and the startup reconciler finishes
  it after a crash (D67).
  Branches are **never deleted automatically**.
  `files/<thread-id>/` is kept for the life of the project.
- **Push (D34, D274).** projectd pushes the deliverable branch
  itself, from its own environment, only when the operator runs `pp deliver <thread>` (D39, D280; never on `done`): external operation `branch_push` with intent `{remote, branch,
  sha}`, a plain (non-force) `git -c core.hooksPath=/dev/null push <remote> <sha>:refs/heads/<branch>` of exactly the intent's sha; `pp deliver` first
  prints the diff stat against the base, warns when the snapshot was skipped by the cap ("N uncommitted files not
  included"), and asks before pushing (04 §5); it works on `done` and on `closed` threads whose branch exists
  (04 §5). Reconciled by
  `git ls-remote` (§4 step 6). Remote = setting `workspace.push_remote` (default `origin` if the project has it; `none` disables). Without `pp deliver` projectd pushes nothing; `pp deliver` answers "already on the remote" when `git ls-remote` shows the sha. A failed push leaves the thread `done`, stores `last_error` on the op and posts an operator
  notice; it is retried only by `pp deliver`, never at startup (D39, Fable FB25). `shared` and `none` workspaces never push.
  A `code` thread may also push or publish itself when asked (`threads.ssh_agent` defaults to true, D274). At `done`
  projectd makes one read-only `git ls-remote <push_remote> refs/heads/<branch>`; a branch at the snapshot sha sets
  `pushed_sha` and an audit `branch_observed` ("observed"). Nothing else is written to the remote.
- **Linked follow-up (D11).** A new thread has `parent_thread_id` set. It gets a new branch from the parent's tip and a
  new worktree. The parent's worktree becomes `superseded` and is removed, because its branch holds everything.
- **Cleanup.** The worktree is removed (`git worktree remove`, which is clean after the snapshot, then
  `git worktree prune`; never forced: a worktree left dirty by a capped snapshot fails the op, is kept, and the
  operator gets a notice, D102) when the thread is `closed`: by the operator or coordinator, or automatically
  `workspace.retention_days` (7) after a terminal state (01 T27, `tm.retention`). Only `pp thread close --delete-branch` deletes the branch. Unknown dirs: §4 step 7.

## 6. Topology (D8)

### 6.1 Layout

```
$XDG_DATA_HOME/pi-projects/                 0700   (unset: ~/.local/share/pi-projects; macOS ~/Library/Application Support/pi-projects)
  index.db                                  registry: project roots and worktree paths → project id
  worktrees/<project-id>/<tid>-<slug>/      §5
  <project-id>/                             state dir, 0700, protected by the thread hook
    project.db, project.db-wal, -shm        0600
    projectd.lock                           instance lock (§6.2)
    instructions.md
    files/<thread-id>/
    sessions/coordinator/<gen>/  sessions/threads/<thread-id>/
    agents/<run-id>/                        per-child agent dir (§6.3)
    backups/project-v<N>-<ts>.db
    logs/projectd.jsonl
$XDG_RUNTIME_DIR/pi-projects/<project-id>/op.sock   dir 0700, socket 0600 (macOS: $TMPDIR/pp-<uid>/<project-id>/;
                                                    sun_path fallback /tmp/pp-<uid>/<short id>/, 03 §3.3)
```

- **Registry (P51).** `index.db` is written by `pp init` and by projectd on worktree create/remove (the one multi-writer
  DB; small transactions, busy timeout). `pp` resolves `realpath(cwd)` by **longest prefix** over `paths`, so nested
  projects and worktrees resolve correctly. A miss → exit 2, "not in a project; `pp init`".
- **Start on demand.** If `op.sock` refuses: `systemctl --user start pp@<id>` / `launchctl kickstart` when the unit is
  installed, else spawn `projectd --project <id>` detached; wait ≤ 10 s. The instance lock makes races safe. Until the watchdog (M9) installs units, `pp` always spawns (D115).

### 6.2 Single instance without native `flock`

projectd opens `projectd.lock` as a separate SQLite DB with `PRAGMA locking_mode=EXCLUSIVE` and runs
`BEGIN EXCLUSIVE` without ever committing. SQLite takes a POSIX `fcntl` lock, which the kernel releases when the process
dies. A second instance gets `SQLITE_BUSY` and exits 75, after up to 20 jittered retries over about a second (D172): two starts at once can each hold a SHARED lock while reading the schema and then both get `SQLITE_BUSY` with nobody holding the lock (FS-17). Spike S16 verifies release on kill -9 on both OSes.
Two conditions make this valid, both MUST hold [code]: (1) the lock connection stays open for the whole process
lifetime (held in a module-level handle, never closed or garbage-collected before exit); (2) no other code in the
process opens `projectd.lock` (POSIX `fcntl` locks are per process, so closing any second descriptor on the same file
drops the lock). A test opens the file nowhere else (grep guard) and S16 covers kill -9 release.

### 6.3 Per-child agent dir (D14)

`agents/<run-id>/` holds `auth.json` → absolute symlink to `~/.pi/agent/auth.json` (pi's lock and OAuth refresh are
shared, P27); a per-role `settings.json` (never a global compaction change, D14); `models.json` symlinked if the user
has one; `bin` → `~/.pi/agent/bin` if it exists, so pi's `grep`/`find` find `rg`/`fd` (children run `--offline` and
never download them, D80); in test builds the faux script and cursor (04 §8.2, D78); never an `mcp.json` (no MCP in v1, D45 withdrawn). Contents are owned by 03 §1.3; it is passed as `--agent-dir`. Before every spawn projectd checks the symlink resolves; if not, one
project-fault notice (P8) and no spawn.

### 6.4 Schema versioning and migrations

`PRAGMA user_version` = schema version. Migrations are numbered SQL files in the package, forward-only, each in one
transaction that also sets `user_version`, preceded by `VACUUM INTO 'backups/project-v<old>-<ts>.db'` (last 3 kept). A
downgrade is refused (§4 step 2). `meta` records package, pi and prompt versions; a pi version change is audited.

The DDL of §7 is migration `0001-init.sql`. Later migrations are deltas, listed here: **v2** (`0002-actor.sql`, M5-1,
D136) adds `thread_runs.action_since` and two triggers that make the `pending_action` CAS a store rule (no action on an
ended run; a set action changes only to `stop_run:cancel` from a `stop_run`, or to NULL). **v4** (`0004-wake-backoff.sql`,
M8-1, D216) adds `threads.wake_streak` (consecutive timer wakes, 01 P46) and `threads.wake_streak_since` (wall ms of the
streak's first `wake_me`). **v5** (`0005-requests.sql`, D273) adds `requests` (`event_id` PK → the operator `events` row, `status open|done`, `card_id`, `settled_msg_id`, `created_at`, `settled_at`), `request_items` (`request_event_id`, `n`, `text`, `state open|done|not_done|dropped`, `note`, `updated_at`) and `threads.request_event_id`. **v6** (`0006-asked.sql`, D287) adds `requests.asked_msg_id` (the `reply(kind=question)` that covers an open request until the operator's next message; `card_id` stays so rows from before D287 read) and `tickets.asked_msg_id` (the question that restarted the thread's wait expiry for that ticket, once per ticket).

## 7. DDL (better-sqlite3, SQLite ≥ 3.37, WAL)

Connection pragmas: `journal_mode=WAL` (persistent), `synchronous=FULL` (an intent row must be on disk before its
effect), `foreign_keys=ON`, `busy_timeout=5000`, `trusted_schema=OFF`. Times are UTC epoch ms (`*_at`). JSON is TEXT.
Ids are ULIDs except thread ids (`t<seq>`).

```sql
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

-- index.db (separate file, shared by pp and every projectd)
CREATE TABLE projects (id TEXT PRIMARY KEY, root TEXT NOT NULL UNIQUE, state_dir TEXT NOT NULL,
  vcs TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
CREATE TABLE paths (path TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
  kind TEXT NOT NULL CHECK (kind IN ('root','worktree')), thread_id TEXT) STRICT;
```

**Cost guard (D7 as amended, D18, 01 §7), at admission and at every `turn_end`, guard read in the same
transaction (a cap set to `"none"` skips its term, D275):** thread slots in use (`thread_runs_slots`, role `thread`) < `max_running` (admission only);
`used_24h < project_cap`, where `used_24h` = `SUM(usage.cost_micros WHERE at > now − 24 h)`; for a thread also
`SUM(usage WHERE thread_id = ?) < thread_cap` (over the thread's life). Where `cost.project_token_cap` /
`cost.thread_token_cap` are set, the same sums over `input_tokens + output_tokens` are checked too. A failing guard at
`turn_end` fires R7. The thread caps are multiplied by (1 + `threads.cap_raises`) (D66). `capped` admits only
coordinator runs for `origin=operator` events, charged to the operator reserve (`pool='operator_reserve'`); their guard
at admission and every `turn_end` is `reserve_used_24h < cost.operator_reserve` **and**, where `cost.project_token_cap` is
set, `reserve_tokens_24h < cost.operator_reserve_tokens`, where `reserve_used_24h` =
`SUM(usage.cost_micros WHERE pool='operator_reserve' AND at > now − 24 h)` and `reserve_tokens_24h` = the same filter over
`input_tokens + output_tokens` (D72). `usage` inserts commit with the
guard read (01 §8.8).

**Fencing (01 §8.7).** Every write made for an event or action carries `WHERE run_gen = ?` (or `thread_runs.id = ?
AND run_state = ?`). A 0-row update is a fenced no-op and writes an audit row `fenced`.

### 7.1 Transaction boundaries

| Operation | Txn 1 | Effect (outside a txn) | Txn 2 |
|---|---|---|---|
| Operator message in | `messages` + `events` + audit | — | — (then the channel ack) |
| Dispatch (T-dispatch) | `dispatches` (`run_gen + 1`) + `deliveries` + `events.status` + `run_state='dispatching'` | stdin write | `streaming` on `agent_start`; `rpc.prompt_failed`: outcome `rejected`, event `queued` |
| DB tool call | op + all effects + acks + audit + `done` | — | — |
| `reply` | op + `messages(out)` + `outbox` (push) + acks + `done` | — | — |
| `thread_start` (DB, D68) | (reads before: base sha, `git status`) op + `threads` (`t<seq>`, `queued`; guard: starts in the rolling 24 h < `threads.starts_per_24h`) + brief event + `workspaces` (`worktree`: `creating` + op `sys:worktree_create:<tid>` `pending`; `none`: `active`; `shared` takes its row at admission) + acks + `done` | — | — |
| Worktree create (projectd, D68) | (op `pending` from `thread_start`) | `WorkspaceProvider.prepare` (`git worktree add`) | op `done` + workspace `active` (`int.workspace_ready`); failure: op `failed` + thread `failed` + post + hint (T30) |
| Admit + spawn (T-admit, T-spawn) | §3 step 1 (thread state, child run = slot, cost guard) | `spawn()` | pid, pgid, start, boot, `alive` (before any dispatch) |
| Shell register (`shell_start`) | `child_pgids(kind='shell', 'alive')` | then the ack; the package opens the gate | — |
| T-report | op + `reports` + `dispatches.report_id` (checkpoint) + `done` | — | — |
| T-run-end (`agent_settled`) | `run_state`, dispatch + delivery outcomes, thread: acks for an accepted report (D61), unacked → `queued` (`attempts + 1` per D61: attributable, delivered alone), digest close, obligations, digest hint, thread transition, terminal state: undelivered events `superseded` (D71) and the `worktree_snapshot` op `pending` (D67), audit | — | — |
| T-satisfy | obligation `open → satisfied` + inbox event (+ `waiting_* → ready`) | — | — |
| `stop_run` step 1 | CAS `pending_action` (NULL → successor) + thread `stalled` | abort / signals | successor commit (`int.action_done`), `pending_action = NULL` |
| T-reap | op `reap` `pending` | `ChildHost.killTree` (TERM pi + shells → KILL) → `ChildHost.reap` confirm | `proc_status='reaped'`, pgids `reaped`, `run_state='ended'` (slot), op `done` |
| `files_put` | op `pending`, intent `{path, file, tmp, sha256, size}` (temp `.pp-tmp-<op id>` beside the target, D104) | temp file written and fsynced, `rename` + dir fsync | op `done` |
| Push send | `outbox.status='sending'`, attempts + 1 | HTTP POST | `sent`, or `pending` + backoff |
| Snapshot (after `int.reaped`, D67) / remove worktree | op `pending` (snapshot: inserted by T-run-end or T24) | git | op `done` + `workspaces` |
| Branch push (`collect`, `done` only) | op `branch_push` `pending`, intent `{remote, branch, sha}` | `git push` | op `done` + `workspaces.pushed_sha`; failure: op `failed` + operator notice |
| Card created (projectd card, reminder; D287) | op + `decisions` + linked `tickets.decision_id` (D65) + obligation + `messages(kind='card', decision_id)` + push `outbox` | — | — |
| T-decision (answer / late coordinator answer) | `UPDATE decisions … WHERE id=? AND status='open'`; `changes()=1` wins + linked tickets `satisfied` + answer event + digest hint (D65) + the projectd card option's action (01 §1.6) + thread transition + operator ack (`messages` + `outbox`); the loser gets "already answered" | — | — |
| `turn_end` | `usage` row + `dispatches.turns` + guard read (R7 if it fails) | — | — |
| Tick | `threads.active_ms` for running/stalled threads | — | — |

## 8. PRD table mapping

Kept: `threads`, `thread_runs` (now also the coordinator's, plus the process identity), `messages`, `decisions`,
`memory`, `memory_history`, `timers`, `usage`, `audit`, `operators`, `settings`. `coordinator_runs` → `thread_runs`
(`role`) + `dispatches`; `events` = inbox (+ `deliveries`, `digest_members`); `acks` dropped (§1.1); `tool_calls` →
`operations`; `nonces` v1.1 (D3); `jobs` dropped (D2). New: `meta`, `project`, `daemon_boots`, `instruction_versions`,
`outbox`, `dispatches`, `coord_failures`, `child_pgids`, `workspaces`, `reports`, `tickets`, `proposals`, `checklists`,
and `index.db` (`projects`, `paths`). Migration 3 (M7-2, D202) adds `instruction_versions.text`, the confirmed text a child is given; `meta` keys `instructions:pinned` and `instructions:pending` name the hash in use and the one awaiting `pp instructions confirm`. M8-4 (D228, D229) keeps the project-wide probe ladder under a fault in `meta` (`fault_next_probe_at`, `fault_probe_step`, deleted at the clear) and the start of `degraded` in `degraded_since`; no migration. `budget_reservations` was dropped in rev 3.1 (D7).

## 9. Assumptions about runtime (checked against final 01-runtime.md)

All enums are copied from 01 (thread 11, run 6, coordinator 8, `coord_mode`, `capped`, report kinds, obligation
statuses). 01 §8 items 1-8 map to §3 and §7.1 rows of the same name, §7 fencing and admission, and `coord_failures`,
`auto_answered_at`, `outbox`, `deliveries`. Remaining assumptions:
1. One `thread_runs` row spans several dispatches of the same process; `run_gen` lives on the owner (`threads`,
   `project.coord_run_gen`) and is unique per owner in `dispatches`.
2. Event `kind`, `origin`, `trust` and `priority` come from 01 §5.4 (D75); `kind` has no CHECK (TEXT).
3. `safe` (store failure) and `fault_class` (project fault) are separate project flags; both pause dispatch.
4. Decisions are obligations when `thread_id` is set (D10); their status set (`open/resolved/cancelled`) is the
   card's; cards never expire in v1, so there is no `expired` card status.

## 10. Resolved issues

| P-ID | Resolution | Where |
|---|---|---|
| P15 | Resolved: DB-only vs external classes; intent row before every external effect; reconcilers; `uncertain` resolved by the operator; CLI replies DB-only; push outbox with retry; launch handshake; `delivered_at` committed with `dispatching` | §1, §3, §4, §7.1 |
| P16 | Resolved: `(scope, tool, identity_digest)` with `args_digest` validation, `E_CONFLICT`; scope derived by projectd so thread calls are covered; resumes reuse the scope and list done ops | §2 |
| P17 | Resolved: atomic digest membership table, deliveries per member, acks only for delivered ids, unacked-only redelivery, handoff lists ids only | §1.1, §1.2 |
| P18 | Resolved: checkpoint = last accepted `reports` row (head sha, session entry id); done ops from the DB; session-file parse best effort | §2, `reports` |
| P19 | Resolved: `safe` mode, direct notice, retry, exit rule | §4 |
| P22 | Resolved: no lock file; the non-ended `thread_runs` row is the session lock (partial unique index), owned by `daemon_boot_id`, reaped at startup; instance lock §6.2 (D25) | §3, §6.2 |
| P50 | Resolved: path, branch, base, dirty rule, ownership, non-git lease, snapshot, projectd push (D34), D11 follow-ups, retention cleanup, behind `WorkspaceProvider` (D24) | §5 |
| P51 | Resolved: D8 + `index.db` registry with longest-prefix lookup; on-demand start | §6.1 |
| P54 | Resolved: DDL, event and op state machines, transaction table, pragmas, migration policy | §6.4, §7 |
| P52-P53, P55-P60 | **Owner: 04-interfaces** (theme L). The rows below record only the store input to 04 | — |
| P52 | Store part resolved (origin enum, trust, dedupe keys on events/messages). Envelope wire format and socket protocol deferred to 04-interfaces | §7 |
| P53 | Store part resolved (identity fields per tool, idempotency class). JSON schemas deferred to 04 | §2 |
| P55 | Store part: `pp op resolve`, `pp thread close --delete-branch`, unseen count. Full CLI deferred to 04 | §1.5, §5 |
| P56 | Store part: `settings` holds operator overrides only; config file and defaults table deferred to 04 | §7 |
| P57 | Store part: `E_CONFLICT`, `E_UNCERTAIN`, `E_STORE`, exit codes 2/75/78; full error model and logging deferred to 04 | §2, §4, §5 |
| P58 | Store part: fault points for suite cases 3, 4 and 7 = every Txn1/effect/Txn2 boundary in §7.1 (syntax and actions: 04 §8.2, the only definition). Test tiers deferred to 04/plan | §7.1 |
| P59 | Store part resolved: `user_version`, forward-only, backup first, downgrade refused, versions in `meta`. Install and upgrade deferred to 04 | §6.4 |
| P60 | Deferred to 04 (glossary); §8 maps the PRD's table names | §8 |
| Also touched | P21 (reap identity, owner 03), P10 (projectd restarts not counted), P47 (usage, cost guard, D18), P2 (persisted obligations), P5 (`cause_first_at`), P7 (`pending_action`, `run_gen`), P40 (`coord_failures`) — owners 01/03 | §3, §7 |

## 11. Decisions taken here (accepted as D25–D30 in 00-decisions.md)

1. Single instance via an SQLite-held `fcntl` lock on `projectd.lock`, not `flock` (no native addon).
2. CLI replies are DB-only (cursor pull); the outbox serves push channels only.
3. Worktrees in `$XDG_DATA_HOME/pi-projects/worktrees/`; a dirty base warns, never refuses (D27 as amended); capped
   snapshot commit at terminal states; branches never deleted automatically.
4. Identity fields replace the ordinal; an identical repeated call in one scope runs once.
5. `synchronous=FULL`; register-before-run pipe handshake for bash shells; children never re-adopted after a restart.
6. `coordinator_runs` folded into `thread_runs` (+ `dispatches`); `acks`, `jobs`, `nonces` dropped from v1.

## 12. Appendix: event schema (R-E4)

The contract graders and incident tooling are written against (06 R-E4), so they never read tables. It is what
`pp trace export` / `trace.export` (04 §8.3) emits: `projectd/src/trace/export.ts`. Every record name the export can
emit and every audit action projectd writes has a row here; a test fails when one is missing. A breaking change to a
row (a field removed, renamed or retyped) bumps `schema_version`; a new field or a new row does not.

**Envelope (`schema_version: 1`).** One JSON object per line:

| Field | Type | Meaning |
|---|---|---|
| `schema_version` | int | `1` |
| `seq` | int | the record's position in this export, from 0, gap-free; it breaks ties on `time_unix_nano` |
| `time_unix_nano` | string | wall time in ns since the epoch, a decimal string (OTLP/JSON encodes 64-bit integers as strings; ms × 10⁶ exceeds 2⁵³) |
| `name` | string | a row of the table below |
| `project_id` | string | `meta.project_id` |
| `thread_id`, `run_id`, `run_gen`, `dispatch_id`, `event_id`, `op_id` | string / int | correlation ids, each present only when the source row has it or it follows from a join (`dispatch → thread_runs → thread`); never `null` |
| `attributes` | object | per name, below; an attribute the source row lacks is omitted unless the row says `null` |

**Order.** Records are sorted by wall time; within one millisecond by source (RPC log, `usage`, `operations`,
`events`, `messages`, `outbox`, `audit`), then by the source's own order (RPC log `seq`, row id). `seq` is then
assigned in that order, so the stream is ordered by `(time_unix_nano, seq)`. `--run`, `--thread` and `--since` keep
the records whose `run_id`, `thread_id` or time match; `seq` restarts at 0 in each export.

**Content rule (04 §7.2).** Records carry ids, kinds, sizes, digests, counts and error codes, never prompt text, tool
args, message text, event payloads, briefs or memory values. An operation error is reduced to its code.

**Record names:**

| Name | Source and time | Ids | Attributes |
|---|---|---|---|
| `rpc.<type>` | one line of `logs/rpc-<run>.jsonl` (04 §7.2) at its `ts_wall`; `<type>` is pi's record type (`agent_start`, `turn_start`, `message_start`, `message_update`, `message_end`, `turn_end`, `tool_execution_start`, `tool_execution_update`, `tool_execution_end`, `agent_end`, `agent_settled`, `auto_retry_start`, `auto_retry_end`, `compaction_start`, `compaction_end`, `response`, `unparsable`), a command projectd wrote (`prompt`, `steer`, `abort`, `clear_queue`, `get_state`, `get_session_stats`, `stdin_close`) or `exit` | `run_id`, `thread_id` | `rpc_seq`, `ts_mono`, `dir` (`in` \| `out` \| `exit`) and, where the line has them: `bytes`, `id`, `command`, `success`, `toolCallId`, `toolName`, `isError`, `role`, `stopReason`, `aborted`, `usage` (`{input_tokens, output_tokens, cache_tokens, cost_micros}`), `code`, `signal` |
| `usage` | a `usage` row (one per `rpc.turn_end`, 01 §7) at `usage.at` | `dispatch_id`, `run_id`, `run_gen`, `thread_id` (absent for the coordinator) | `input_tokens`, `output_tokens`, `cache_tokens`, `cost_micros`, `model` (from the run's `run_stamp`; `null` without one), `turn` (1-based per dispatch), `pool` (`normal` \| `operator_reserve`) |
| `op.<tool>` | an `operations` row: `status: "pending"` at `created_at`, then, once it left `pending`, its status at `completed_at` (or `created_at`); also an `op_replay` audit row at its time | `op_id`, `dispatch_id`, `run_id`, `run_gen`, `thread_id` (thread actor), `event_id` (scope, unless `sys:`) | `status` (`pending` \| `done` \| `failed` \| `uncertain`), `class` (`db` \| `external`), `replayed` (true only for an identical repeat served from the stored result, 02 §2), `actor`, `attempt`, `error_code` (failed ops) |
| `event.queued` | an `events` row at `created_at` | `event_id`, `thread_id` (the target thread, or for a coordinator event the thread it is about) | `kind`, `origin`, `target`, `trust`, `priority` (01 §5.4), `message_id` (operator messages) |
| `event.delivered` | a `deliveries` row at `delivered_at` | as `event.queued` + `dispatch_id`, `run_id`, `run_gen` | `kind`, `origin`, `mode` (`initial` \| `resume` \| `nudge` \| `member`), `outcome` (`acked` \| `unacked` \| `rejected` \| `interrupted`; `null` while the dispatch is open) |
| `event.acked` | `events.acked_at` | as `event.queued` + `op_id` (the acking op, D61) | `kind`, `origin` |
| `event.superseded`, `event.dead` | the event's terminal status; the store keeps no time for it, so the last known time of the event (creation or last delivery) stands in | as `event.queued` | `kind`, `origin`, `attempts` |
| `message.out` | a `messages` row with `dir = 'out'` at `created_at` | `event_id`, `op_id` | `kind` (`messages.kind`), `author`, `channel`, `message_id` |
| `outbox.pending` | an `outbox` row at `created_at` | — | `channel`, `outbox_id`, `message_id` |
| `outbox.<status>` | the row's status once it left `pending` (`sending`, `sent`, `uncertain`, `dead`, `cancelled`), at `sent_at` (or `created_at`) | — | as `outbox.pending` + `attempts` |
| `state.thread`, `state.run`, `state.coordinator` | audit `state.<machine>` (subject: thread id, run id, or `coordinator`), written in the transition's transaction (01 §1.3, §1.2, §2.1) | `thread_id` / `run_id`, `run_gen` | `from`, `to`, `cause` (`state_cause`, or `null`), `actor`, `subject` |
| `wd.<rung>` | audit `wd.<rung>` (`R0`, `R1`, `R2`, `R4`, `R6`, `R7`, `R8`, `R8c`; 01 §3.3) when the rung fires, and `wd.shell_stuck` (D278: `{pgid, quiet_s, successor: "shell_stop"}`, not a stall: the run continues and `pp stats` does not count it as one) | `thread_id` (or subject `coordinator`), `run_gen` | `successor` (the action chosen: `resume`, `wait:…`, `K6`, `K9`, …), rung inputs (e.g. `idle_ms`), `actor`, `subject` |
| `audit.<action>` | every other audit row at `audit.at` | `run_id`/`thread_id` when the subject is one, `run_gen`, `event_id`, `op_id` | the row's `detail` object, plus `actor`, `origin`, `subject` |

**Audit actions** (`audit.action`; exported as `audit.<action>` unless named above). Writers add their row here in
the same PR. † = no writer yet: the `detail` shown is the target shape, and the writer's PR confirms or amends it.

| Action | Subject | `detail` | Written by |
|---|---|---|---|
| `run_stamp` | run id | `{pkg_version, pkg_sha, pi_version, build, role_prompt_hash, prompt_hashes, instructions_hash, model, thinking, limits_snapshot_hash, config_revision}` (04 §7.3); `pkg_sha`, `role_prompt_hash` and `instructions_hash` may be `null`, `prompt_hashes` is `{<prompt file>: sha256}` (empty until M3-9) | T-spawn |
| `state.thread`, `state.run`, `state.coordinator` | thread id / run id / `coordinator` | `{from, to, cause}`; T1 has `from: "none"` | every transition |
| `wd.<rung>` | thread id or `coordinator` | `{successor, …rung inputs}` | the actor, when a rung fires |
| `op_replay` | — | `{scope, tool}` (`op_id`, `run_gen` columns) | an identical repeat answered from the stored result (§2) |
| `op_uncertain` | — | `{reason}` (`op_id` column) | an operation marked `uncertain`, with its operator notice (§1.5) |
| `op_resolved` | — | `{outcome: done \| not_done}` (`op_id` column) | `pp op resolve` (§1.5) |
| `files_put` | `<thread-id>/<path>` (relative to `files/`) | `{size, sha256}`; from the reconciler also `reconciled: final \| renamed` (`op_id`, `run_gen` columns) | `files_put` Txn 2, startup step 6 (§7.1, D104) |
| `checklist_set` | `project` or thread id | `{revision, items, done}` (counts; `op_id`, `run_gen` columns) | `checklist_set` (D105) |
| `message_in` | `coordinator` | `{message_id, channel}` (`event_id` column) | "Operator message in" (§7.1) |
| `dispatch` | owner (`coordinator` or thread id) | `{dispatch_id, mode, delivered}` (`event_id` = scope, `run_gen`) | T-dispatch (§1.1) |
| `digest_split` | `coordinator` | `{superseded, member}` (`event_id` = the one-member digest) | one-event mode meets a multi-member digest (§1.2, D87) |
| `digest_flush` | `coordinator` | `{reason, members, merged}` (`event_id` = the digest); `reason` is a 01 §5.3 trigger, `max_hints` or `window` | a flush puts due hints into the digest (§1.2, D106) |
| `events_requeued` | owner | `{dispatch_id, cause, attributable, requeued, dead}` | T-run-end, when unacked events go back to `queued` or `dead` (§1.1, D61) |
| `event_dead` | target | `{attempts, kind}` (`event_id` column) | an event reaching `dead`, with its operator notice (§1.1, D61) |
| `stale_pgid` | run id | `{row}` (the `child_pgids` id) | startup step 4: a recorded group whose identity could not be proven, left alone (§3, D152) |
| `unkillable` | run id | `{thread, survivors}` | a run whose group survived SIGKILL: stays `ending`, slot held (§3, D40, D152) |
| `launch_stranded` | thread id | `{why}` | an admission that committed but whose caller then failed (disk full): the run is ended `never_started` (D153) |
| `outbox_reconciled` | — | `{requeued, uncertain}` | startup step 6, `sending` push rows (D152) |
| `outbox_dead` | outbox id | `{outbox_id, channel, attempts}` | a push row failed at or past 24 h (§1.3, D239) |
| `outbox_cancelled` | — | `{channel, rows}` | waiting push rows when the channel is turned off (D239) |
| `expiries_deferred` | — | `{waits, reminders, until}` | startup step 8: wait expiries and reminders already due moved to now + 5 min |
| `worktree_orphaned` | path | — | startup step 7: a worktree dir no `workspaces` row names (never deleted) |
| `safe_entered`, `safe_exited` | — | `{cause}` | `safe` mode on a store write failure, entry and the first write that works again (§4, D154) |
| `daemon_start` | boot id | `{pid, crash_start, crash_starts_in_window, enter_safe}` | startup step 3 |
| `version_change` | — | `{key, from, to}` (`pkg_version` \| `pi_version`) | startup (§6.4) |
| `clock_gap` | — | `{kind: skew \| stall, dm_ms, dw_ms}` | `int.gap` (01 §6) |
| `fenced` | the write's subject | `{at, …}`: `dispatch` `{thread_run_id}`, `settle` `{dispatch_id, cause}`; other writers `{table, expected_run_gen}` | a 0-row fenced update (§7) |
| `action_done` | thread id | `{kind, successor, in_place}` | `int.action_done`: a `stop_run` committed its successor (01 §3.5 step 5, D137) |
| `launch_rejected` | run id | `{reason, detail}`; `reason` is a handshake reason (03 §1.6), a launch-check reason (D92) or `spawn` | launch contract check (03 §1.6); a failed spawn (§3 step 4) |
| `capped_set`, `capped_clear` | `project` | `{micros, tokens, until}` / `{pct}` | `evaluateCostMode`: the project guard fails / use is under `cost.exit_pct` (01 §7, D220), each with its operator post |
| `cost_warn` | `project` | `{pct}` | `evaluateCostMode`: `cost.warn_pct` reached, one post per fill (01 §7, D220) |
| `degraded_enter`, `degraded_exit` | `project` | `{since, running}` / — | the second coordinator failure inside `coordinator.degraded_window` since the last passing run (01 §2.2, D229); a passing coordinator run, each with its operator post |
| `degraded_template` | `coordinator` | — (`event_id` = the operator event) | `degraded`: one template post per queued operator event, at entry and for each new message (01 §2.2, D63, D229) |
| `capped_template` | `coordinator` | — (`event_id` = the operator event) | `capped` with the reserve exhausted: one template post per queued operator event (01 §7, D222) |
| `fault_set`, `fault_clear` | `project` | `{class, detail?}` (`class`: `config`, `auth`, `provider_down`, …); a thread's `provider_down` adds `{thread, alone}` (`alone`: the lone child whose stops set it, else null), a clear `{by}` | `int.fault_set` / `int.fault_clear` (01 §2.3), each with its operator post |
| `provider_error_stop` | thread id, or `coordinator` | `{progress, streak, faulted}` | a run ended (or was stopped) on a provider/transport error stop with no accepted report (01 §3.6, D64, D150); the distinct children with `progress: false` inside `faults.window` set `provider_down` |
| `coordinator_rotate` | coordinator run id | `{why, percent, limit}` | a passing run ended with the context at or past `coordinator.rotate_context_pct`: K5 (01 §2.1, D224) |
| `coordinator_idle_stop` | coordinator run id | `{resumable}` | the coordinator was idle for `coordinator.idle_stop` and was stopped (K7, D226); `resumable` is false when pi gave no session file |
| `provider_repeat_armed`, `provider_repeat_used` | thread id | `{cleared_by}` / — | the repeat rule of D64: a probe on another child cleared the `provider_down` this thread alone set (`armed`); its next no-progress stop went to `waiting_operator(provider_error)` instead of setting the fault (`used`) |
| `reap_start` | run id | `{cause, pgid?, shells?}` | T-reap Txn 1, before `killTree` + `reap` (§7.1, D151) |
| `project_row` | — | `{project_id, root}` | first start of a registered project: the `project` row from the `index.db` registry (D93) |
| `card_created` | thread id, or the card id for a non-blocking card | `{decision_id, blocking, tickets}` (`op_id` = `projectd_card`, actor `projectd`; `decision_request`/`coordinator` on rows from before D287) | card created (§7.1, D65, D119) |
| `card_answered` | thread id, or the card id | `{decision_id, option, action, message_id}`; a T20 resolution has `option: null`, `action: ticket_answer` (actor `coordinator`, D125) | T-decision winner (§7.1, 01 T19, T20, D66) |
| `instructions_pinned` | the hash | `{hash, basis: first_seen}` (actor `projectd`) | the first `instructions.md` projectd sees is pinned without a confirm (D202) |
| `instructions_changed` | the new hash | `{hash, pinned_hash}` (actor `projectd`) | a hash that is not the pinned one is seen for the first time; the operator gets a notice (D204) |
| `instructions_confirmed` | the new hash | `{hash, previous_hash, message_id}` (actor `operator`, origin `cli`; `message_id` is the `kind='command'` row) | `pp instructions confirm` (`instructions.confirm`, D203) |
| `card_reminded` | thread id, or the card id | `{decision_id, step}` (actor `projectd`) | a reminder post of an open card (`waits.reminders`, D190) |
| `report_accepted` | thread id | `{report_id, kind, dispatch_id}` (`op_id`, `run_gen` columns) | T-report (§7.1, 01 T8, D122) |
| `ticket_opened` | thread id | `{ticket_id}` (`op_id`, `run_gen` columns) | `ask_coordinator` (01 §1.5, D122) |
| `timer_set` | owner (`coordinator` or thread id) | `{timer_id, fire_at, replaced}` (`op_id`, `run_gen` columns) | `wake_me` (01 §1.5, D76, D123) |
| `timer_fired` | owner | `{timer_id}` (`event_id` = the `timer` event; origin `timer`) | `tm.wake_due`, the T-satisfy transaction (§7.1, D123) |
| `memory_set`, `memory_delete` | memory key | `{revision, source_kind, source_id}` (`op_id`, `run_gen` columns; never the value) | `memory_set`/`memory_delete` (03 §6.2, D112); `pp memory` from M7 |
| `memory_expire` | memory key | — | the purge of expired rows inside a memory write (D112) |
| `proposal_expire` | proposal id | — | an `open` proposal past `memory.proposal_ttl` (03 §6.4, D113) |
| `stale_pgid`, `pgid_reused`, `leaked_pgid` † | run id | `{pgid, kind}` | reap and startup (§3, 03 §4) |
| `orphaned` † | worktree path | — | startup (§4) |
| `workspace_ready` | thread id | — (`op_id` = `worktree_create`) | worktree create Txn 2 (§5, D68) |
| `snapshot` | thread id | `{headSha, snapshotSha?, skipped?: {files, bytes}}` (`op_id` = `worktree_snapshot`) | snapshot Txn 2 (§5, D67) |
| `branch_pushed` | thread id | `{remote, branch, sha}` (`op_id` = `branch_push`) | branch push Txn 2, or the reconciler proving it done (§4 step 6, D69) |
| `branch_observed` | thread id | `{remote, branch, sha}` (no op) | the read-only `git ls-remote` at `done` (or `pp deliver`) saw the branch at the snapshot sha (D274, D280) |
| `workspace_removed` | thread id | — (`op_id` = `worktree_remove`) | remove Txn 2 (§5, T27) |
| `retention_close` | thread id | — | `tm.retention` closing a thread on the tick (01 T27, D102, D125) |
| `model_override` | thread id | `{model, default}` (`op_id` = `thread_start`) | `thread_start` with a `model` other than the type default (04 §1.3, P66) |
| `start_budget_posted`, `start_budget_refused` | — | `{count, limit, until}` | a `thread_start` refused by `threads.starts_per_24h`; `_posted` when it also posted the operator notice (01 T1, D118) |
| `thread_restart` | thread id | `{reason, from, decision_id?}` (`op_id`, `run_gen` columns); by `pp thread restart` (T26, actor `operator`): `{from}`, no op | `thread_restart` (01 T17, T25), `pp thread restart` (01 T26, D195) |
| `thread_cancel` | thread id | `{reason, from}` (`op_id`, `run_gen` columns); by `pp thread cancel` (actor `operator`): `{from}`, no op | `thread_cancel` (01 T24, D117), `pp thread cancel` (D195) |
| `thread_close` | thread id | — (`op_id`, `run_gen` columns); by `pp thread close` (actor `operator`): `{from, delete_branch}`, no op | `thread_close` (01 T27, D47), `pp thread close` (D195) |
| `run_forget` | run id | `{reason, role, thread_id}` (actor `operator`) | `pp run forget` (04 §5, D40, D194) |
| `config_set` | config key | `{revision, value, reload}` (actor `operator`) | `pp config set` (04 §6, D196) |
| `config_reload` | — | `{changed, reload}` (actor `operator`) | `pp config reload` (04 §6, D196) |
| `compaction_blocked` † | run id | `{reason}` | agent channel (03 §2.2) |
| `terminal_reject`, `nudge_fired`, `fetch_to_shell` † | run id | `{tool_call_id?}` (`fetch_to_shell`: `{tool_call_id?, command_hash, host}`, `host` null unless a plain host name; the first per thread also posts to the operator, D74) | `run_label` frames (04 §2, R-E11) |

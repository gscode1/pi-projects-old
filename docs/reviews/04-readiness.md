# Review 04: implementation readiness of prd.md (rev 2)

Lens: can an engineer or coding agent start building from this? Line numbers refer to prd.md. Security and pi-API
correctness are out of scope except where they block implementation.

Verdict: **the architecture is buildable, the spec is not.** The PRD is a design narrative. It names about 20 tables, 25
tools, 8 CLI verbs, 15 states and 10 timers/limits, but defines almost none of them at the level an implementer needs
(columns, signatures, flags, wire formats). The 7-8 week estimate is roughly half of a bottom-up estimate. The spike
mixes building with measuring and has no go/no-go gate.

Counts: Blocker 6, Major 11, Minor 6 (23 findings).

---

## 1. Effort check (§12, lines 529-542)

Bottom-up estimate for one engineer, working days, v1 only. Includes unit and integration tests for each item.

| # | Component (PRD ref) | Days | Notes |
|---|---|---|---|
| 1 | Store: schema for ~20 tables, migrations, `revision` handling, single-writer access layer (§7.4) | 4 | Schema not defined (R6) |
| 2 | `RpcBackend`: spawn, env allowlist, pgid, JSONL framing, request/response correlation, stderr ring, dialog auto-cancel, exit events (§7.1) | 5 | |
| 3 | Process-group management: spawn as leader, kill ladder, reap at start, per-run lock, pid-reuse safety (§6.3) | 3 | |
| 4 | Agent socket: fd-token handoff, `SO_PEERCRED` pid and pgid binding, protocol, per-tool dispatch (§7.2, §8.2) | 4 | Node cannot read `SO_PEERCRED` natively (R9) |
| 5 | Operator socket + ancestry rejection (§8.2) | 3 | Same native problem; macOS differs (`LOCAL_PEERPID`) |
| 6 | Events/outbox/acks, delivery, redelivery, `tool_calls` idempotency (§6.4, L6) | 5 | |
| 7 | Run-end contract check on `agent_settled`, coordinator miss path, thread miss path (§6.4) | 3 | |
| 8 | Watchdog: signals (§6.1), 30 s tick, action tasks with deadlines, 8 ladder rungs, resume-prompt builder reading session files (§6.3) | 8 | Resume prompt parsing the session file is its own task; session file format is pi-internal |
| 9 | Thread state machine: 9 states, queueing, `max_running`, expiries, deadline pause, worktree create/cleanup (§3.3) | 5 | |
| 10 | Timers + `wake_me` backoff keyed on `(thread, target)`, missed-timer coalescing, suspend detection (§3.9, L9) | 3 | |
| 11 | `job_start/status`: own pid/timeout, output capture, survives restart (§3.9) | 3 | |
| 12 | Caps and usage accounting: token source, per-type caps, per-project, 80%/100% (C1) | 3 | Token source undefined (R12) |
| 13 | Coordinator supervision: rotation at 80% context, handoff builder, degraded mode, backoff (§6.5) | 5 | |
| 14 | Decisions: cards, nonces bound to `(decision, tool, args digest)`, `decision_close` rules, reminders, `time_sensitive` expiry (§3.7) | 4 | |
| 15 | Memory: caps, revisions, reserved prefixes + card, `source` validation, proposals, history, render (§3.4) | 3 | |
| 16 | Instructions hash-pin + confirm flow (§3.5) | 1.5 | |
| 17 | Files: `files_put/read/search` (ripgrep), scoping, fencing with provenance (F6) | 2.5 | |
| 18 | Digests, presence, reply suppression, catch-up digest (§3.6, §3.8) | 4 | |
| 19 | Audit log + observability/logging (O2) | 2 | |
| 20 | pi package: ~19 coordinator tools + ~10 thread tools with schemas, prompt sections, `agent_before_settle` nudge, `tool_call` hook, `spawnHook`, 3 launch contracts, invariant tests (§7.2-7.3) | 8 | |
| 21 | CLI: `pp init/chat/attach/status/doctor/instructions/decisions/threads…`, live event renderer, input, escape stripping, line editing (§12 says 1.5 wk) | 8 | Interactive chat that shows async events plus decision cards in a line terminal is a TUI-lite, not a renderer |
| 22 | ntfy channel (send-only) | 1 | |
| 23 | Single instance (`flock`), systemd unit with `WatchdogSec`/sd_notify, macOS LaunchAgent + `pp watchdog`, `pp doctor` checks | 5 | Node has no flock and no unix datagram socket (R9) |
| 24 | Packaging: bundle pinned pi, native deps, `pp init` incl. auth check, upgrade path | 3 | |
| 25 | Test infrastructure: faux provider extension, fake clock, trace-comparison harness, failure-injection suite (§14.3), CI on pinned pi | 8 | PRD books this inside the spike only |
| 26 | Docs, README threat-model text, release | 3 | |
| | **Total** | **~108 days** | **~21 weeks sequential** |

Assessment:
- 7-8 weeks (about 38 working days) covers 35% of this list. Even if the PRD's own line items are read generously
  (projectd 2.5 wk = 12.5 days for items 1-19, which sum to about 70 days), the gap is around 5x on projectd alone.
- With a coding agent doing most typing and a human reviewing, a realistic range is **12-16 weeks to a v1 that passes the
  §14.3 failure suite**, plus 1 week spike. 8 weeks is achievable only for a cut v1 (see R1 for a candidate cut).
- The estimate also ignores the "calibration tax": every pi behaviour the PRD assumes (clear_queue, abort semantics,
  `terminate: true`, `agent_before_settle`, resume from `--session`) will cost debugging days when it differs from the
  docs. Budget 20% on top.
- Candidate v1 cut that fits about 10-12 weeks: drop ntfy and presence to v1.1; drop job_start (keep clamped bash
  timeout + wake_me); drop `queued` expiry and degraded mode refinements; drop files_search; one thread type
  (`readonly`) first, `code` + worktrees second.

---

## 2. Findings

### R1 (Blocker) Effort estimate is about 2x too low
§12 lines 531-539. See table above. Fix: restate v1 as 12-16 weeks, or cut scope explicitly (candidate cut above) and
commit to the cut in §3.10 and §4. Move "ntfy, presence, files_search, job_start, `queued` state" to a "v1 stretch" tier.
Do not hand an orchestrator a plan whose first number is wrong.

### R2 (Blocker) Spike has no pass/fail criteria or go/no-go decision
§14 lines 558-574. Items are activities ("run the loop", "measurements"), not criteria. No thresholds (what RSS is
acceptable? what start time? how many failures out of N?), no statement of what happens on failure (change runtime?
drop `terminate: true` design?). Fix: rewrite as a table: assertion, method, pass threshold, fallback if it fails.
Concrete set proposed in section 4 below. The spike also builds the whole happy path (item 2) which is 3+ weeks of the
real work, not 5-7 days; split into "feasibility probes" (days) and M1+ (build).

### R3 (Blocker) Spike omits the riskiest unknowns listed in §13 and §15
§14 vs §13 lines 544-556, §15 lines 575-579. Missing from the spike:
1. Auth refresh race between children sharing `~/.pi/agent` (open question 2; it can break every thread at token expiry).
2. Whether the faux-provider approach actually works (test-only extension that registers a provider, scripted per
   call). Everything in the spike depends on it, so it must be probe #1.
3. Resume fidelity: after `kill -9`, does `--session <file>` resume cleanly and is the file parseable for "tool calls
   completed after checkpoint" (needed by the §6.3 resume prompt)? Torn last line, orphan tool_use without result.
4. Token/cost accounting source (needed for C1) and whether `get_session_stats` is cheap and correct while streaming.
5. `SO_PEERCRED`/fd-token feasibility in Node on Linux and macOS (R9).
6. pgid reaping correctness with pid reuse and with children that `setsid` (detached tool processes).
7. 3-4 concurrent children RSS and start latency on the target laptop class, not only one child.
8. `terminate: true`, `clear_queue`, `agent_before_settle`, `streamingBehavior`: each as a single yes/no probe (others
   verify the API; the spike must still run them, since the ladder rests on them).
9. A real-model smoke test (not only faux): one thread with a real provider to catch faux/real divergence.

### R4 (Blocker) No wire formats: envelope, agent socket, operator socket
Lines 28-31, 226 (S1), 369-371, 404-406. S1 requires "origin-typed envelopes" and the doc points to
`../decisions/orchestrator-stack.md` for the shape; that file is outside this repo and unverifiable here. The two
sockets have no protocol (framing, auth handshake, request/response vs push, versioning, error shape). The event types
that wake an agent are never enumerated (operator message, digest, report relay, ladder hint, timer, decision resolved,
ask answer, resume, trigger...). Fix: add §7.5 "Wire protocols" defining: JSON-lines framing; `Envelope {id, origin,
kind, ts, from, payload, trust}`; the closed enum of event `kind`s with payload schema and prompt rendering for each;
agent socket request `{id, tool, args, event_id, ordinal}` / response `{ok, result | error{code,message}}`; operator socket
verbs. Inline the decisions docs into the PRD or an appendix; an implementer should not need external files.

### R5 (Blocker) Tool signatures are only partially specified
§7.3 lines 379-382, §3.3 line 104, §3.7, §3.9. Defined: `thread_start`, `report(state, summary, next?)`,
`decision_request`, `decision_close`, `ask_coordinator(question, options)`, `reply(kind, text, event_ids)`, `wake_me(in|at,
target)`, `job_start(cmd, timeout)`. Undefined: `react`, `no_reply_needed`, `thread_send`, `thread_read` (what does it
return? how large? paging?), `thread_list`, `thread_restart`, `thread_cancel`, `thread_retitle`, `memory_get/set/delete`
(set: key, value, source, expectedRevision, expires?), `files_list/read/search/put`, `checklist_set`, `propose_fact`,
`job_status`, `target` structure for `wake_me`, return shapes (all tools "return at once" with what?), which tools take
`event_ids`, which return `terminate: true`. Fix: add an appendix table per tool: JSON schema for args, result, error
codes, idempotency key, role, audit action, allowed states. These become the pi package's TypeBox schemas directly.

### R6 (Blocker) Store schema is names only
§7.4 lines 384-388. About 20 tables with only a handful of columns hinted (`thread_runs(pid, pgid, lock)`,
`tool_calls(event_id, tool, ordinal UNIQUE)`). Missing: columns and types, keys, FKs, indexes, state enums, `events`
status machine (queued/delivered/acked/expired), `acks` vs `events.acked_at` duplication (L6 says per-event columns, §7.4
lists a separate `acks` table), where checklists live (no table), where proposals live (`propose_fact` writes where?),
`usage` granularity, `settings` vs config file, migration mechanism, SQLite pragmas, who writes `messages` for the
CLI. Fix: add a DDL appendix (or `schema.sql` committed with the PRD) and a migration policy (`user_version`, forward-only,
backup before migrate). An agent cannot invent this consistently across milestones.

### R7 (Blocker) Hidden platform blockers: Node lacks `SO_PEERCRED`, `flock`, unix datagram, `sd_notify`
§8.2 lines 404-405, L8 line 223, §6.5 line 329, §7.2 lines 369-371. The design needs: peer pid/uid of a connected unix
socket (Linux `SO_PEERCRED`, macOS `LOCAL_PEERPID`), `flock`, passing an inherited fd token, and `sd_notify` (a unix
datagram write to `$NOTIFY_SOCKET`). Node core provides none of these. Options: native addon (breaks "npm i -g",
needs prebuilds for 2 OSes x 2 arches), spawn helper binaries (`systemd-notify`, `flock(1)` absent on macOS),
implement via `lsof`/`ss` parsing (racy), or write `projectd` in Go/Rust. The language and runtime are never stated in
the PRD. Fix: decide implementation language and the native-dependency strategy before coding (section 3), and put a probe
in the spike. If Node: choose the macOS strategy explicitly (the pid-bound agent socket may need to degrade to the fd
token alone).

### R8 (Major) CLI surface undefined
§1 line 30, §3.3 line 106, §4 O1, §3.5, §3.7, §7.2. Named: `pp chat`, `pp attach <id>`, `pp status`, `pp doctor`,
`pp init`, `pp instructions edit`, `pp watchdog`. Implied but unnamed: answering a decision card, listing and showing
decisions, confirming a changed `instructions.md`, thread list/cancel/restart, start/stop/logs for `projectd`, `pp
audit`, `pp config`, project discovery from cwd (what if two projects are nested? what if cwd is outside any project?),
exit codes, `--json` output for scripting, non-interactive use (`pp send "text"`). Fix: a CLI reference table (command,
args, flags, exit codes, which socket it uses) and a design for the chat view: how an async digest, a decision card and
a streaming reply share one terminal (readline redraw), and what `pp chat` does when `projectd` is down.

### R9 (Major) Config format and defaults unspecified
§6.2 line 267 "config; starting values", §3.3, C1, §3.10 "model map". No config file name, location, format, schema, or
precedence (env vs file vs flags). Values scattered in prose with no single defaults table: batch windows 2/15 min,
presence 10/30 min, reminders 1/4/24 h, nonces TTL (absent), digest max 10 events, `max_running` 2, queue expiry 24 h,
caps (token numbers per type are never given: C1 says "token caps per thread type" and no number exists), memory 50/300.
Fix: `config.toml` (or JSON) schema with every default, validated at startup; `pp config show --defaults`.

### R10 (Major) Contradictions and gaps inside the requirements
- C1 (line 231) says "per project per day ... Per-day caps are v1.1" while G6 (line 44) promises per-project caps in
  v1. Decide.
- §3.3 `waiting_timer` expires "Timer + 10 min grace" but the thread child has exited; what delivers the wake and
  what does "expiry" do afterwards (operator notice? failed?).
- `ask_coordinator` returns a ticket, but the ticket's lifecycle, expiry (30 min then operator escalation) and what the
  asking thread's prompt looks like on answer are unspecified.
- §3.4: reserved-prefix writes "need a nonce-decided card", but `memory_set` has no mode that raises a card, and the
  card's irreversible flag logic (registry) does not cover memory.
- §3.2 step 2 "one event per run" vs §3.6 digest "one event" acking many ids: define batching of multiple operator
  messages arriving in one window (one run per message, or merged?).
- Coordinator `read/grep/find` (line 381): rooted where? The project tree contradicts the "coordinator does no long work"
  and the repo-context-file fencing in §3.5.
- §3.8 says presence is "v1 basic" and §12 lists it in v1, while §3.10 treats digest cadence as v1; ensure the minimum.
Fix: one pass to reconcile and list "v1 behaviour" for each ambiguity.

### R11 (Major) Error model, logging, observability absent
Only `409` appears (line 118). No error code catalogue, no distinction between retryable and fatal for tool errors, no
log format/levels/location, no rotation, no metrics. O1/O2 cover `status`, `doctor` and the audit table, but a coding
agent debugging a missed ack needs structured logs correlating `event_id`, `thread_id`, `run_id`, child pid. Fix: error
code list (`E_STALE_REVISION`, `E_STATE`, `E_NOT_ALLOWED`, `E_CAP`, `E_UNKNOWN_SOURCE`, `E_DUPLICATE`...), structured
JSON logs to `<state>/logs/projectd.log` with correlation ids, `pp logs`, per-child stderr ring dump on crash.

### R12 (Major) Cost/token accounting has no data source
C1, §6.3 "token cap", §6.5 "80% of context window (from `get_session_stats`)". The PRD does not say how tokens are
counted per thread (sum of `turn_end` usage? `get_session_stats` polling?), how per-type token caps map to resumed
sessions (a restart creates new runs but the same session), or how USD advisory is priced for arbitrary models. This is
a required input to the ladder and to G6. Fix: define `usage` rows as one per `turn_end` with input/output/cache tokens,
cumulative per thread, source verified in the spike.

### R13 (Major) Testing strategy only exists as the spike
§5 line 245 mentions `FakeBackend`; §7.2 mentions invariant tests; §14 mentions a faux provider. No test pyramid, no
statement of which tests run against `FakeBackend` (unit), which against real pi + faux provider (integration), which
against a real model (nightly smoke), fake-clock design (§14.1 uses it; the clock abstraction must exist from day 1),
coverage targets, CI matrix (Linux, macOS), or how failure injection is automated. Fix: a "Testing" section with those
three tiers, the clock and scripted-provider interfaces, and "definition of done" per milestone.

### R14 (Major) Packaging, install, upgrade, migration
O3 line 235, G1 line 39, §7.2 line 372. "npm i -g pi-projects" bundling an exact pi version conflicts with users who also
have their own pi installed and share `~/.pi/agent` (settings and session formats may differ across versions). Not
specified: Node version floor, native deps (R7), SQLite binding choice, ripgrep dependency for `files_search`, install of
systemd/LaunchAgent units (`pp service install`?), how `pp` finds `projectd` (socket path derivation from project id),
`pp init` project-id creation and the state-dir location when the project folder moves, how to upgrade the pinned pi
without orphaning live session files, role-prompt versioning vs stored sessions, schema migration, uninstall. Fix: an
"Install and upgrade" section.

### R15 (Major) One daemon per project is under-analysed
§7.1 line 356 "One per project". A user with 5 projects gets 5 daemons plus 5 systemd units plus 5 sets of children, each
with its own watchdog and flock; `max_running` is per project so machine load is unbounded. Not discussed: start on
demand vs always on, socket activation, global `pp ls`, shared concurrency budget. This changes the CLI, packaging and
`pp doctor`. Fix: decide (see section 3) before the CLI is designed.

### R16 (Major) Resume prompt depends on parsing pi's session file
§6.3 lines 295-297. "The tool calls already completed after the checkpoint (read from the session file)": the session
file format is a pi-internal detail, it can change between pinned versions, and a crash can leave a torn last line.
Also "checkpoint" is never defined (who writes it? the thread's `report(working)`? a git commit?). Fix: define checkpoint
as a stored artifact in the DB written by `projectd` at defined points, and make the session-file parse a best-effort
enhancement with a fallback prompt; probe it in the spike.

### R17 (Major) Role prompts and tools are not testable as written
§9. There is no behavioural acceptance test for "coordinator ends each run with a visible action" using a real model.
The faux provider proves the plumbing; model compliance (the actual risk behind G4) needs a small eval set: N scripted
operator scenarios against 2-3 real models, with a pass rate. Not in the spike or the milestones. Fix: add an eval
harness milestone and a stated pass bar (for example 95% of runs end with a valid visible action on the supported model
list).

### R18 (Major) Thread/worktree specifics missing
§3.2 step 3, §3.10. Worktree path and branch naming, base ref, behaviour on a dirty tree, cleanup on done/cancel,
non-git projects (rev 2 says "no worktree" but then `code` threads share the project tree and can collide), file-name
scoping `files/<thread-id>/`, how a thread's cwd and `AGENTS.md` handling work in a worktree (project trust prompt noted
as a spike measure, but the decision is unspecified). Fix: a "Thread workspaces" subsection.

### R19 (Minor) Terminology drift makes tickets ambiguous
"hint", "digest", "event", "ticket", "card", "report" are used with overlapping meaning (a report relayed as a hint is
also an event in a digest). Fix: a glossary mapping each to its table and lifecycle.

### R20 (Minor) Undefined numeric parameters
Nonce TTL and format; reminder cap after 24 h (forever?); `time_sensitive` field source (who sets it?); fingerprint N;
"well over 30 s" gap threshold; coordinator rotation "budget"; "last 20 messages" size limit; the 1 KiB summary cap
applies to bytes or chars. Put these into the defaults table (R9).

### R21 (Minor) Dependency on external documents
Lines 7-13 link to `../decisions/orchestrator-stack.md`, `../decisions/mcp-events.md`, and a sibling design. §8.3 relies on
"the rules from orchestrator-stack.md apply". The PRD is not self-contained; an implementing agent given only `prd.md`
lacks them. Fix: inline or attach.

### R22 (Minor) Windows/WSL claim unsupported
G5 line 43. Process groups, flock-like locking, `SO_PEERCRED` and sd_notify do not exist natively. WSL2 behaves like Linux
mostly, but the Rex and macOS watchdog paths are separate. Either list WSL2 as best-effort or drop it from G5.

### R23 (Minor) `pp attach` semantic open question is a real design choice
§15 Q1, §3.3 line 106. Relay-as-is lets the operator talk straight to a thread (and counts as `operator_attached`,
advisory). Summarising adds an LLM hop in the coordinator and loses fidelity. It determines whether the thread needs an
inbound path other than coordinator-sent `thread_send`. Decide before CLI work (section 3).

---

## 3. Decide before coding

Must be decided before M1 (blocks design of store, protocol or packaging):
1. **Implementation language and native strategy for `projectd`** (R7): Node/TS with native addon, Node with helper
   binaries, or Go/Rust daemon with a thin Node pi package. Drives packaging, tests, CI.
2. **SQLite binding** (`node:sqlite`, `better-sqlite3`, other) and WAL/pragma set.
3. **One daemon per project vs one machine daemon** with many projects (R15), plus on-demand start vs always-on units.
4. **Wire protocols** for envelope, agent socket, operator socket (R4), including versioning.
5. **Schema DDL and migration policy** (R6).
6. **Tool schemas** for all roles (R5), including which return `terminate: true`.
7. **Config file format, location, defaults table, token cap numbers** (R9, R12).
8. **Token accounting source** for caps and rotation (R12).
9. **v1 scope cut and the true estimate** (R1), including whether ntfy/presence/jobs/files_search remain in v1.
10. **Spike go/no-go criteria and fallbacks** (R2, R3).

Must be decided before the milestone where it bites (M3-M6):
11. `pp attach` relay vs summarise (§15 Q1, R23): before the CLI milestone.
12. Shared auth path vs isolated agent dir (§15 Q2): before spawning more than one child in anything but the spike. Needs a
    measured answer from the spike (refresh race).
13. Checkpoint definition and resume prompt fallback (R16): before the watchdog milestone.
14. Workspace rules for non-git projects and worktree cleanup (R18).
15. Reconcile contradictions R10 (per-day caps, `waiting_timer` expiry, coordinator read/grep root, reserved-prefix card flow).
16. Test tiers and clock/provider interfaces (R13): before M1, since fake clock must be baked into the first commit.

May wait: §15 Q3 (egress control with v1.1 isolation), Telegram/Rex details, fingerprinting, quiet hours.

---

## 4. Proposed spike exit criteria (replace §14 items 2-5)

Run each probe against the pinned pi version on Linux and macOS. "Pass" is binary; a fail triggers the stated fallback.

| # | Probe | Pass threshold | Fallback if fail |
|---|---|---|---|
| P1 | Faux provider: scripted per-call responses incl. tool calls, hang, malformed stream, via test-only extension | 20/20 scripted scenarios replay deterministically (identical event-type sequence, diff ignoring timestamps) | Replace with a local mock HTTP provider |
| P2 | `RpcBackend` drives coordinator + 2 threads, 3 concurrent children for 30 min | 0 protocol errors, 0 leaked pgids at exit (checked with `ps`), RSS per child recorded; total of 3 children under the budget set in the PRD (state a number, for example 600 MB) | Cut `max_running` default to 1; revisit runtime |
| P3 | Start time per child to first `agent_start` | p95 below 3 s (state number) | Keep a warm coordinator, document thread latency |
| P4 | Kill ladder: hung `sleep 3600` under bash timeout clamp, then `abort` backstop, then SIGKILL of pgid | 10/10 runs end with no surviving descendant within 60 s; descendants that `setsid` handled or documented | Process-group strategy plus `job_start`-only long commands |
| P5 | Hung provider (no bytes): `clear_queue` + `abort` returns | Child reaches `settled` or is killed within 30 s, 10/10 | Kill and resume path only |
| P6 | `kill -9` mid-tool then `--session` resume | 10/10 resumes continue without a corrupt session; resume prompt built from session file lists the completed calls correctly in at least 9/10 | Checkpoint from DB only (R16) |
| P7 | `projectd` restart with 2 live children | Children reaped by recorded pgid, then resumed, no duplicate side effects on an idempotent tool (checked by `tool_calls` unique index) | Do not auto-resume; mark `stalled` and ask |
| P8 | Run-end contract: coordinator run with no visible action; thread with no `report` | `projectd` detects on `agent_settled` in 20/20; nudge fires once; second miss path reached | Move nudge into prompt-only plus code check |
| P9 | `terminate: true`, `clear_queue`, `agent_before_settle`, `streamingBehavior`, `prompt` to idle child | Each: documented behaviour confirmed in a 5-line script | Redesign dependent rung (name them) |
| P10 | Effective tool list per role; `bash -c env` in a thread | Coordinator list equals allowlist exactly; zero `PP_*`, zero tokens in env, 100% of 3 roles | Block merge |
| P11 | Agent socket auth in Node on Linux and macOS: fd-token handoff + peer pid | Peer pid obtained and bound on both OSes, or documented degradation | Decide R7 option |
| P12 | Auth refresh race: 3 children share `~/.pi/agent`, force expiry | No child fails auth over 5 forced refreshes, or isolate agent dir | Per-child agent dir copy with refresh broker |
| P13 | Token accounting: per `turn_end` usage vs `get_session_stats` | Within 2% on a scripted 20-turn run | Use whichever is correct; set a cap source of truth |
| P14 | Project trust / MCP / `AGENTS.md` behaviour in a new worktree | Launch contract yields no prompt and no MCP in 5/5 fresh worktrees | Pre-seed trust or change contract |
| P15 | One real-model smoke (any supported provider): operator message to thread to report | Completes end to end once | Escalate before M1 |

The Rex smoke check (item 5) is non-essential for v1 and should drop out of the spike. The ADR (item 6) should be a
required exit artifact, listing results of P1-P15 and the answers to "Decide before coding" 1-8.

---

## 5. Milestone proposal (10 milestones, M0-M9)

Each milestone is a handoff unit for an implementation agent. Order is dependency-driven and de-risks liveness first.
Estimates are for one engineer with agent assistance.

| M | Name | Deliverable | Acceptance test | Est. |
|---|---|---|---|---|
| M0 | Spike + ADR | Probes P1-P15, throwaway code, ADR with decisions 1-8 and measured numbers | All probes pass or have an accepted fallback; ADR merged; go/no-go recorded | 1 wk |
| M1 | Foundations | Repo, build, CI (Linux+macOS), clock abstraction + fake clock, config loader with defaults table, DDL + migrations, access layer, structured logger, audit writer, `FakeBackend` | Migration up/down test; config validation tests; audit append-only test; CI green on pinned pi install | 1.5 wk |
| M2 | RpcBackend + process control | Real `RpcBackend`, process groups, per-run lock, reaping at start, faux provider extension, signals (§6.1) | P2, P4, P5 re-run as automated tests; leaked-pgid test; signal derivation unit tests from recorded event traces | 2 wk |
| M3 | Sockets + role package + coordinator loop | Agent and operator sockets with auth, `pi-projects` package with all tool schemas, launch contract + invariant tests, one coordinator run answering one operator message, event outbox, acks, idempotency | Trace test: operator msg to `reply` ack with exactly-once tool calls under redelivery; invariant tests (tool list, env, socket reachability) | 2.5 wk |
| M4 | Threads | Thread state machine, `thread_start`, worktrees, `report`, `ask_coordinator`, `thread_send/read/list/cancel`, `max_running`, queue, deadline pause | §14.2 loop passes on faux provider through the CLI-less test harness; state-transition table test | 2 wk |
| M5 | Run-end contract + watchdog ladder | Run-end verification, nudge, all v1 ladder rungs, resume-prompt builder with checkpoint, restart caps, `projectd` restart recovery | §14.3 failure-injection suite green (7 scenarios, each 10/10); no leaked processes | 2.5 wk |
| M6 | Operator surface | `pp init/chat/attach/status/doctor/instructions/decisions`, decision cards, nonces, `decision_close` rules, escape stripping, project discovery | Scripted PTY tests (expect-style) for chat, attach and card answering; irreversible-card tests; escape-injection test | 2.5 wk |
| M7 | Context features | Memory (caps/revisions/prefixes/proposals), instructions hash-pin, files, digests, presence, reply suppression | Unit and trace tests for every rule in §3.4-3.6; precedence render snapshot test | 2 wk |
| M8 | Timers, jobs, caps, supervision | `wake_me` + backoff, `job_start/status`, usage and caps, coordinator rotation, degraded mode, suspend/grace handling | Fake-clock tests for backoff and suspend; cap stop at 100%; degraded-mode answer test | 2 wk |
| M9 | Ship | ntfy, systemd and LaunchAgent units, `pp watchdog`, packaging, upgrade/migration notes, docs and threat-model README, real-model eval harness (R17) | Clean-machine install script on both OSes; 72 h soak with no leaked pgids; eval pass bar met | 2 wk |

Total about 19.5 weeks sequential at this granularity, which is above the realistic range in section 1 because
milestones include their own test work; parallelisation (M7 and M6 after M4, M8 pieces after M3) brings critical path to
about 14-15 weeks. If the scope cut in R1 is applied (drop ntfy, presence, jobs, files_search, queue, degraded polish),
M7-M9 shrink by about 3 weeks.

Dependencies: M1 -> M2 -> M3 -> M4 -> M5; M6 needs M4 (and M5 for attach during stalls); M7 needs M3; M8 needs M5; M9
needs all. M3 is the schema/protocol freeze point, so R4-R6 must be done before it starts.

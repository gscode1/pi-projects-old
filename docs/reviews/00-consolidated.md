# Review 00: consolidated issue list for prd.md rev 3

Sources: `01-consistency.md` (C1-C42), `02-liveness-logic.md` (L1-L21, M-min1-10), `03-pi-feasibility.md` (F1-F14,
claims table #1-53, Astra pi claims A1-A6), `04-readiness.md` (R1-R23, P1-P15 spike probes, M0-M9), `05-astra.md`
(Astra1-25). Line refs are to `prd.md` rev 2 (624 lines). Header counts in the source files were ignored and recounted.

Orchestrator corrections applied: R7 trimmed (the PRD names Node in §1 L25; only the native-primitive gap remains);
L13 re-rated by what the PRD says (see P48 and Rejected); `06-pi-subagents.md` pending (placeholder below).

**Counts (final severity): 12 Blocker, 37 Major, 18 Minor = 67 issues. 6 findings rejected or partly rejected.**

Severity: **B** = Blocker (cannot implement or the design is wrong), **Ma** = Major, **Mi** = Minor.

---

## 1. Issues by theme

### A. Thread and run state machine

| ID | Sev | PRD § / lines | Problem | Fix | Sources |
|---|---|---|---|---|---|
| P1 | B | §3.3 L88-98, §6.3 L288, §9.3 L495 | No mapping from `report(state)` to thread state. `report(working)` and the ladder's invented `report(unknown)` leave a settled child in `running` holding its slot forever (silent stall). | One transition table: (state, event/report, open obligations) → next state, process action, slot action. Drop `working` (or auto-prompt "continue" within budget). Second report miss → kill child → `waiting_coordinator(cause=no_report)`. Invariant: no `running`+`settled` longer than one tick + one action deadline. | C1, L1, Astra10 |
| P2 | Ma | §3.3 L94-95, L104-105, §3.9 L173-174 | An `ask_coordinator` answer or a `wake_me` timer that lands before `report(waiting)` is lost and the thread parks forever. Several open waits have no precedence; `report(waiting)` with none is undefined. | Persist obligations (tickets, timers). At park time derive the waiting state atomically; if one is already satisfied, re-prompt at once. Precedence `waiting_coordinator > waiting_timer`, expiry per obligation. Reject `report(waiting)` with no open obligation. One event per thread run, fired wakes coalesced. | L7, Astra11, C1 |
| P3 | Ma | §3.3 L92-98, L101, §3.2 L80-81 | Expiry outcomes undefined (`queued` 24 h, `waiting_timer` grace, `waiting_coordinator` 30 min); no state for "resumable but no slot"; `done` is terminal yet the operator can "ask for changes"; "close" is not a state. | Add `ready` (needs slot, FIFO, resumes before new starts). Give every row its post-expiry state (queued 24 h → `cancelled` + notice; timer grace → re-check and resume; 30 min → `waiting_operator` with a projectd card). Add `closed`. Changes after `done` = per D11. | C15, C16, L14, M-min4, R10 |
| P4 | Ma | §3.7 L148, L158-161, §3.3 L96, §9.2 L474 | "Coordinator keeps working on the recommended option" while the thread is parked with no process. A decision against a `running` thread, answer vs expiry races, "cancel" target, several cards per thread: all undefined. | Per D10: cards are blocking (thread → `waiting_operator`) or advisory (thread keeps running). A card for a running thread is a pending obligation applied at its next report. Answer and expiry resolve in one transaction; late answers get "expired at T". | C13, C14, L14, Astra16 |
| P5 | Ma | §6.2 L276-277, §6.3 L292, L298-299 | Deadline/cap → `waiting_coordinator` "extend, re-brief or cancel", but no tool extends and the coordinator cannot reset counters. `thread_send` resumes an over-limit thread, which re-hits the limit; each cycle resets the 30 min expiry, so it loops silently. | Extend only via D9. `thread_send` to an over-limit thread is rejected with the cause. Expiry measured from the first entry for that cause. Map "re-brief" to `thread_send`. | C9, L10 |
| P6 | Mi | §3.3 L97, §10 L520 | `stalled` is set only by the pgid-dead rung and is transient; Rex shows normal recovery as an error. | `stalled` = "a ladder action holds the child" on every rung (ties to P7); Rex maps it to `working`. | C29, M-min5 |

### B. Watchdog and abort

| ID | Sev | PRD § / lines | Problem | Fix | Sources |
|---|---|---|---|---|---|
| P7 | B | §6.3 L281-292, §6.4 L312-316, §3.3 L106-107 | No per-child serialisation. A send can land between `clear_queue` and `abort`; ticks re-enqueue the same rung; a timed-out abort can finish after the replacement starts; after an abort, the rung, the thread-miss rule (R3) and the coordinator-miss rule (rotate + redeliver) all claim the next transition; `pp attach` input bypasses the outbox. | One actor (mailbox) per child owns all deliveries and ladder actions. `pending_action` column: at most one action per child. Every action and event is fenced by a run generation. A ladder action owns the child until its successor state commits; the aborted run's `agent_settled` is consumed by the action. Attach input becomes an outbox event (`operator_attached`). | L2, L6, Astra6, C41 |
| P8 | Ma | §6.2 L269-274, §6.3, §6.1 L258 | Missing rungs: start window, `open_span` limit, deadline (no abort). RPC `prompt` preflight can fail with `success:false` and no `agent_start`/`agent_settled`, leaving the event outside every check. Auth/config failures burn every thread's restart budget. | Add R0 start window → kill → restart (counted); R6 `open_span` → as idle rung; R8 deadline → clear_queue → abort → kill → `waiting_coordinator`. Add `launching`/`dispatching` run states; `success:false` = never started. Classify non-retryable errors (auth, binary) as a project fault: one notice, pause resumes. | C22, L8, Astra14, A5, M-min8 |
| P9 | Ma | §4 L7 L222, §6.5 L322, §6.2 L273 | "Same ladder" for the coordinator is meaningless for several rungs (`waiting_coordinator`, report). Its 10 min run deadline has no action; pgid-dead = resume or rotate is ambiguous. | Coordinator column in §6.3: pgid dead → rotate + redeliver; idle/turn cap/deadline → abort → counts as one coordinator failure (P40); no steer. | C8, L8 |
| P10 | Ma | §6.2 L271-272, §6.3 L286-299 | Only the pgid-dead rung counts as a restart, so abort→resume loops are unbounded until the deadline. Budget scope (run, lifetime) undefined; projectd's own restarts spend thread budgets (readonly cap = 1); `thread_restart` may revive `failed`. | Every rung-caused resume counts; reset after a run that ends with a valid report. projectd-caused resumes (startup reap, suspend) do not count; projectd restarts are counted separately with an operator alert. `thread_restart` on `failed` needs an operator card. | C21, L9, Astra6 |
| P11 | Ma | §6.1 L261 | Singular `open_tool` cannot represent pi's concurrent tool execution; a finished sibling hides a hung call. | `open_tools` set keyed by `toolCallId` + run generation, each with its start time; per-tool limit applies to the oldest. | Astra12, A4 |
| P12 | Mi | §6.3 L281, L287 | The 30 s action deadline cannot contain abort(30 s) + TERM + grace + KILL; "next rung applies" is undefined for R1/R3. | Per-step deadlines; the fallback at every step is group SIGKILL (and P20 cleanup). | M-min6 |
| P13 | Mi | §6.3 L290-291 | `steer` always queues; one sent as the run settles leaks into the next prompt. A steer behind a terminating tool keeps the run going. | Never steer the coordinator. If steer stays (D1), clear_queue on settle and fold leftovers into the next prompt. | F9, F4 |
| P14 | Mi | §6.2, §6.6 L335, §3.3 L93 | "Counts as idle?" column is misleading; "well over 30 s" has no number; grace length and job timeout maximum missing. | Rename to "Idle watchdog applies"; gap > 90 s; grace = one idle window; job timeout max per type, in the defaults table (P56). | C37 |

### C. Crash consistency and idempotency

| ID | Sev | PRD § / lines | Problem | Fix | Sources |
|---|---|---|---|---|---|
| P15 | B | §7.4 L386-388, §6.4 L317-318, §4 L6 L221 | Commit order vs external effects is unspecified. Crash after a sent `reply` → duplicate; after worktree/spawn but before the row → orphan child never reaped; irreversible call executed but unrecorded → repeat; `delivered_at` before or after stdin write decides loss vs duplicate. Outbound messages have no retry. | Per-tool protocol: insert `tool_calls(status=intent)` → effect → `done, result` in one documented transaction pattern; `uncertain` outcome state. Outbound outbox with `sent_at` and retry. Startup reconciliation per tool (worktree lookup, resend, irreversible → never auto-retry, ask operator). `thread_start` writes a `starting` row and records pgid right after spawn. `delivered_at` set in the transaction that marks the child busy. | L4, Astra4, Astra9, L20 |
| P16 | B | §6.4 L317-318 | Key `(event_id, tool, ordinal)` returns another call's cached result when a replay reorders calls or changes args. Thread prompts (brief, resume, ladder, answer) have no event id, so thread tools are unprotected. | Key on `(event_id, tool, args_digest)`, ordinal only as tie-break; same key, different digest → explicit `conflict` result. Every prompt to any child is an outbox event with an id; a resume reuses the interrupted event's id. | L5, Astra5 |
| P17 | Ma | §3.6 L137-140, §6.4 L307-315, §6.5 L325 | Digest membership, partial acks and delivery attempts are not atomic; the coordinator can ack ids it was never delivered; the rotation handoff lists unacked events that the outbox also redelivers (seen twice). | Digest rows in one transaction with their member ids; accept acks only for ids delivered in the current run; on a miss redeliver only unacked ids; handoff lists ids as "will be delivered next". | Astra9, L11, M-min1, M-min2 |
| P18 | Ma | §5 L242, §6.3 L295-297, §13 L550 | "Checkpoint" is never defined; the resume prompt parses pi's internal session file (format can change; torn last line). | Checkpoint = last accepted report + HEAD sha + session entry id, stored in `thread_runs` by projectd. Session-file parse is best-effort with a fallback prompt; probe in spike. | C20, R16 |
| P19 | Mi | §7.4 | Store write failure (disk full, `SQLITE_BUSY`) is unhandled; ladder could act without a record. | Read-only safe mode, direct stderr/ntfy notice, ladder suspended. | M-min10 |

### D. Process control

| ID | Sev | PRD § / lines | Problem | Fix | Sources |
|---|---|---|---|---|---|
| P20 | B | §6.3 L300-302, §13 L551, §16 L593, §3.9 L179 | pi spawns every bash command `detached` (own session/pgid). Killing pi's group does not reach them; after SIGKILL, crash or hang they are orphaned and their pgids were never recorded. Job processes' group and lifecycle are also undefined. | Always SIGTERM the pi pid first (pi kills tracked groups), then SIGKILL. The package's bash override (needed for `spawnHook` anyway) registers each shell pgid with projectd before running; reap those too. Containment per D6. Jobs: own recorded group, reaped on cancel/done/failed, kept on resume. Spike: kill -9 pi during `sleep 3600 &`. | F1, A1, Astra1, C41, M-min9 |
| P21 | Ma | §6.3 L300-302, §4 L8 | Startup reap SIGKILLs recorded pgids that may now belong to unrelated processes (reboot, pid reuse); a crash between spawn and record leaves an unrecorded orphan. | Store `(pgid, leader pid, leader start time, boot_id, run token)`; kill only on match, else audit `stale_pgid`. Recoverable launch handshake (P15 `starting` row). Add to `pp doctor`. | L3, Astra8 |
| P22 | Ma | §6.3 L302, §7.4 L386 | An existence-based per-run lock file survives kill -9 and blocks every resume, ending in a misleading `failed`. File vs `thread_runs(lock)` column unclear. | Lock = owner `(pid, start time)` row, stale if owner dead; or a kernel lock held by the child (needs P23 primitive). | L15, C34 |
| P23 | B | §7.2 L369-371, §8.2 L404-405, §4 L8, §6.5 L329 | Node (named in §1 L25) has no `SO_PEERCRED`, `getpeereid`, `LOCAL_PEERPID`, `flock` or `sd_notify` (unix datagram). macOS `getpeereid` gives uid/gid but no pid, so pid binding and ancestry checks need a native addon. | Decide D5. For the agent channel prefer inherited-fd IPC (identity = the fd). Single instance via SQLite exclusive lock or pid+start-time lockfile; sd_notify via helper or small addon. Probe on both OSes. | R7 (corrected), F13, Astra21, C42 |
| P24 | Mi | §4 O3 L235 | Package is `@earendil-works/pi-coding-agent`; the `~/.pi/agent/bin/pi` launcher's pid is not the node pid. | Spawn `node <resolved>/dist/bundle/cli.js`; use the scoped name. | F14 |

### E. Launch contract and pi integration

| ID | Sev | PRD § / lines | Problem | Fix | Sources |
|---|---|---|---|---|---|
| P25 | Ma | §7.2 L366-367, §3.5 L130-131, §16 L606 | Thread argv omits `-nc`; pi's context loader ignores project trust, so `-na` does not stop it. AGENTS.md/CLAUDE.md enter the system prompt as trusted context, contrary to §3.5 and the §16 claim. | `-nc` for every role; the package re-injects repo context files as a fenced `sections` entry (or rewrites `contextFiles` in `before_agent_start`). Invariant test: no unfenced context file. | C3, F5, A3, Astra7 |
| P26 | Ma | §7.2 L367, §3.3 L85 | "MCP only through an opt-in list" has no pi mechanism (`-e builtin:mcp` connects every server); `-ne` drops user packages such as web tools from readonly threads. `--no-mcp` is redundant with `-ne` (harmless). | Per-type config map of explicit `-e` paths with their tool names in `--tools`. MCP opt-in = per-run `mcp.json` in the child's agent dir + `-e builtin:mcp` + `mcp__srv__*` in `--tools`. Keep `--no-mcp` as defence in depth. | F5, F11, F12, claims #49-50 |
| P27 | Ma | §7.2 L372-373, §15 Q2 | Auth is always `<agentDir>/auth.json`; a settings-only `--agent-dir` has no auth, and a read-only file breaks OAuth refresh. `pi auth check` needs `--provider`/`--model`; `login` needs a TTY. | Symlink `auth.json` in each state-dir agent dir to `~/.pi/agent/auth.json` (shares pi's lock). Copy `models.json` if needed. Require pi ≥ 1.7.0. Fix `pp init` wording. Spike the refresh race with forced expiry. | F3, A6, Astra19, claim #12 |
| P28 | Ma | §6.5 L323 | `setAutoCompaction(false)` writes global `compaction.enabled` to `<agentDir>/settings.json`, disabling compaction for every pi sharing that dir. With compaction off, overflow is not recovered. | Never send it. Coordinator gets its own agent dir with compaction disabled, or the package cancels via `session_before_compact` for the coordinator role. 80 % rotation mandatory; overflow error → rotate now. | F2, claims #26-27 |
| P29 | Ma | §6.4 L306-309 | `terminate: true` ends the run only if every result in the batch terminates; queued steering also continues the run. Side effects can follow a "final" report. | projectd check on `agent_settled` stays the authority. `tool_call` hook blocks sibling calls in a batch with `report`/`reply`. Visible actions idempotent per event. Finalize state and release slot only after settle + process cleanup. | F4, A2, Astra2 |
| P30 | Mi | §7.1 L358 | `spawnHook` only exists on `createBashTool`, so the package must override built-in bash; bash has no default timeout (hook must set, not lower); the nudge must append a message (`continue: true` alone errors); `editor` dialog has no timeout. | State each in §7.1; invariant test that active `bash` is the package's; `timeout = min(input ?? limit, limit)`; nudge appends `custom_message`; auto-cancel covers `editor` and unknown dialogs. | F6, F7, F8, F10 |

### F. Security and secrets

| ID | Sev | PRD § / lines | Problem | Fix | Sources |
|---|---|---|---|---|---|
| P31 | B | §7.3 L382, §3.3 L85 | `job_start(cmd)` is given to all thread types, so `readonly` threads get arbitrary shell execution through projectd. | Per-type tool rows in §7.3; projectd authorises tools by thread type; `readonly` has no `job_start`. Add to the S3 invariant test. | C4, Astra3 |
| P32 | Ma | §7.2 L365, §4 S4 L228 | The env allowlist passes provider variables (API keys), contradicting "no secrets" and the token-free `bash -c env` invariant; `spawnHook` strips only `PP_*`. | Provider auth via `auth.json` only, or strip provider keys from tool env in `spawnHook`. Enumerate every permitted variable. | Astra20 |
| P33 | Mi | §4 S4 L228, §8.2 L404 | S4 wording garbled; how projectd-owned job processes are classified by the operator-socket ancestry check is unspecified. | Reword S4; jobs count as descendants of their thread. | C42, C41 |

### G. Decisions and approvals

| ID | Sev | PRD § / lines | Problem | Fix | Sources |
|---|---|---|---|---|---|
| P34 | Ma | §3.3 L86, §8.4 L423-427, §9.1 L440, §9.3 L508-509, §4 S5/F7 | The irreversible gate has no consumer in v1 (named tools and `prod` are v1.1), yet v1 `code` threads have `bash` (`gh pr merge` works) and §9 prompts label the gate *(enforced)*. Repeats the issue §16 L620 says was fixed. | Per D3. Either way reword §9.1/§9.3 for v1 ("no approved irreversible tools in v1; do not merge, deploy or send externally; ask the coordinator") and drop the *(enforced)* label. | C2 |
| P35 | Ma | §3.7 L148-153, §8.4 L425 | `decision_request` has no tool/args, so no flow binds a card to `(tool, args digest)`; the tuple differs between §3.7 and §8.4; a resumed thread's re-call with new args is refused (loop); late or expired nonces undefined. | A refused gated call makes projectd create a gate row `(thread, tool, canonical args, digest)`; the card references it; on approval projectd executes the stored call. States: issued, approved, consumed, expired. One tuple `(decision_id, tool, args digest)`. | L16, Astra17, C32 |
| P36 | Mi | §3.7 L158-160 | Reminders stop after 24 h with no rule; who sets `time_sensitive` and its bound are unspecified. | "Then daily, in the catch-up summary"; `time_sensitive` is a coordinator parameter with a bounded expiry (1-24 h). | C36, R20, C30 |

### H. Memory

| ID | Sev | PRD § / lines | Problem | Fix | Sources |
|---|---|---|---|---|---|
| P37 | Ma | §3.4 L116-117, §3.7 L149-153 | Reserved prefixes need a "nonce-decided card", but nonce resolution applies only to registry-irreversible tools; `memory_set` is not in it, so a `policy/` write gets a reversible card closable by `decision_close`. | Per D3: add a "nonce-required" class covering reserved-prefix `memory_set` (digest = key, value), or make reserved prefixes writable only from `pp` on the operator socket. | C5, R10 |
| P38 | Ma | §3.4 L122-123, §6.4 L306-311 | The save-reminder continuation follows a terminating `reply` and shares the one-shot nudge counter; "say none" has no tool. Either it never fires or it breaks the run-end contract. | Per D1: cut it (prompt guidance only), or add `memory_note: none|<keys>` on visible actions checked by projectd. Separate counter per nudge kind if any remain. | C6, L18, Astra25 |

### I. Comms, G3 and G4

| ID | Sev | PRD § / lines | Problem | Fix | Sources |
|---|---|---|---|---|---|
| P39 | Ma | §2 G4 L42, §3.6 L142-144, §6.4 L306-307 | Reply suppression can downgrade the answer to an operator message; `no_reply_needed` can silently ack an operator message. G4 broken. | Every `origin=operator` event needs a persisted operator-visible response; `no_reply_needed` and suppression apply only to internal events (or cut suppression, D1). | C10, L17, Astra18 |
| P40 | Ma | §6.4 L314-315, §6.5 L326-328 | Degraded mode: two entry rules ("second miss" vs "twice in 10 min"), no backoff values, no exit rule, no notice on entry, thread `done`/`failed` have no consumer, operator messages answered by projectd may be answered twice after recovery. | One counter (misses + crashes + ladder aborts), 2 in 10 min → degraded. Push on entry and exit. While degraded projectd forwards done/failed/decisions in fixed templates. Operator messages stay unacked, marked "auto-answered at T". Exit = one run that acks its event. Backoff 1, 2, 5, 10 min. Say whether queued threads and resumes still start. | C7, L12, Astra15, C42 |
| P41 | Ma | §6.3 L282, L298-299, §6.4 L306-315, §9.2 L477-478 | Every rung sends a hint event, but allowed responses exclude `no_reply_needed`, so hint runs miss → rotation → degraded. One hint per rung floods the one-event queue during a provider outage. The miss text assumes an operator message. No priority between event kinds. | Hints go into the digest. `thread_send/restart/cancel` take `event_ids` and count as acks; `no_reply_needed`/`react` allowed. Priority: operator > decision answers > digest. Miss notice only when an unacked id has `origin=operator`. | L11, C31, C28 |
| P42 | Ma | §3.6 L137-140, §3.3 L95 | `ask_coordinator` and ladder hints are not flush triggers, so an away operator's digest can eat 15 of the 30 min `waiting_coordinator` expiry. Flushing on `waiting_operator` is circular. "Digest" names two things. | Flush immediately on asks, deadline/cap offers and terminal states; expiry starts at delivery. Drop `waiting_operator` trigger. Rename the operator-facing one "catch-up summary". | C12 |
| P43 | Ma | §2 G3 L41, §6.3 L282, §6.5 L330-331, §3.8 | G3 overclaims: most rungs notify only the coordinator; outbound delivery failure (ntfy down, no CLI attached) has no retry or fallback; the projectd outage gap contradicts G3 as written. | Reword G3: every terminal failure path posts directly and durably (queued + retried); document total channel failure and projectd outage as gaps. `pp status` and shell hook show unseen count; `pp doctor` sends an ntfy test. | C23, L20 |
| P44 | Mi | §3.8 L166-167 | Presence has an undefined 10-30 min band. | One threshold (away = 10 min) or a named middle state. | C11, M-min3 |
| P45 | Mi | §3.9 L173-174, §3.3 L104, §7.3 | Coordinator `wake_me` requires `report(waiting)`, which it lacks; `ask_coordinator` ticket id is never used, so projectd cannot tell an answer from a message. | Coordinator `wake_me` schedules an `origin=timer` event and the run ends with `no_reply_needed`. `thread_send(thread_id, text, ticket_id?)`. | C19, C35, R10 |

### J. Wakes, cost and clocks

| ID | Sev | PRD § / lines | Problem | Fix | Sources |
|---|---|---|---|---|---|
| P46 | Ma | §3.9 L175-176, §16 L618 | "4 checks with no state change of the target": projectd has no PR/CI adapter and cannot observe target state. Whether backoff overrides the agent's `in` and what follows the 4th check are undefined. | Per D1: promise only code-enforced backoff (floors `in`) plus elapsed-wait escalation after the 4th wake → `waiting_coordinator` with cause. Optional `report(waiting, target_state)` for comparison. | C18, M-min7, Astra22 |
| P47 | Ma | §4 C1 L231, §2 G6 L44, §6.5 L324 | C1 requires and defers per-day project caps in one row; no v1 project cap period, no coordinator budget, no reservation against concurrent overshoot, no token data source; a capped project may silence the coordinator. | Per D7: v1 per-thread cap + project cap covering coordinator, retries and threads, with admission reservation and stated in-flight overshoot. `usage` row per `turn_end` (source verified in spike). At 100 %: `capped` mode, notice once, small reserved budget for answering operator messages. | C17, L19, Astra13, R12, R10 |
| P48 | Mi | §4 L9 L224, §6.6 L335-336 | "Monotonic clock with suspend detection" via a "tick gap" does not say which clock measures the gap; measured on the monotonic clock alone it sees no suspend (Linux `CLOCK_MONOTONIC` and macOS `mach_absolute_time` pause) and no NTP step. | Detect by comparing wall delta with monotonic delta per tick (or `CLOCK_BOOTTIME` vs `CLOCK_MONOTONIC` on Linux); a difference > 30 s = suspend or step. | L13 (re-rated) |
| P49 | Mi | §3.3 L100, §3.7 L158, §3.9 L177 | Which clock drives each timer is not stated; wall timers all fire at once after resume with no grace; the "deadline excluding waits" is not persisted across projectd restarts; pause list omits `queued`/`ready`. | Clock table: limits = accumulated active time in `running`, persisted each tick; expiries/reminders/presence = wall, coalesced after a gap. | L13, L9 |

### K. Workspace and topology

| ID | Sev | PRD § / lines | Problem | Fix | Sources |
|---|---|---|---|---|---|
| P50 | Ma | §3.2 L73, §3.3 L85, §16 L619 | No worktree path/branch naming, base ref, dirty-tree rule, cleanup on done/cancel, deliverable preservation; non-git `code` threads share the tree and collide. | "Thread workspaces" subsection: `pp/<thread-id>-<slug>` from the project's current HEAD, refuse on dirty base unless told, keep branch on done, remove worktree on close. Non-git: one `code` thread at a time (or copy-on-start). | R18, Astra23, C16 |
| P51 | Ma | §7.1 L356, §6.5 L329 | One projectd per project: N daemons, N units, unbounded machine load; cwd → state-dir lookup undefined (state dir is outside the tree; nested projects; worktrees). | Per D8. Define a registry (`$XDG_DATA_HOME/pi-projects/index`) mapping folders and worktrees to ids. | R15, C38 |

### L. Specs missing

| ID | Sev | PRD § / lines | Problem | Fix | Sources |
|---|---|---|---|---|---|
| P52 | B | §4 S1 L225, §7.2, §8.2, L9-12 | No wire formats: envelope, closed origin enum (no origin for thread, projectd, timer, digest), event kinds and their prompt rendering, agent and operator socket protocols. Normative content lives in absent external docs (`../decisions/*.md`); `sourceEventId` vs `source_event_id`. | New §7.5: JSON-lines framing; `Envelope {id, origin, kind, ts, from, payload, trust}`; origin enum `operator | operator_attached | thread | projectd | timer | trigger` with authority/fencing per value; event-kind table; socket request/response/error shape and versioning. Inline needed normative text; mark the rest non-normative. | R4, C27, C26, R21, Astra24 |
| P53 | B | §7.3 L379-382 | Tool signatures are partial: `react`, `no_reply_needed`, `thread_*`, `memory_*`, `files_*`, `checklist_set`, `propose_fact`, `job_status`, `wake_me.target` undefined; return shapes, which take `event_ids`, which terminate. | Appendix: per tool JSON schema (args, result, errors), role and allowed thread types, allowed states, idempotency key, audit action, `terminate`. These become the package's TypeBox schemas. | R5, C30, Astra24 |
| P54 | B | §7.4 L384-388 | Store is table names only; `acks` table duplicates per-event columns; no home for proposals, tickets, checklists, digest buffer, presence, wake backoff, checkpoints, instruction hash, gate rows. | DDL appendix (or committed `schema.sql`), event status machine, transaction boundaries, migration policy (`user_version`, forward-only, backup first), pragmas. | R6, C34, Astra24 |
| P55 | Ma | §12 L536, §3.5 L128, §6.5 L330, §15 Q1 | CLI surface undefined: answering/listing decisions, instruction confirm, thread verbs, daemon start/stop/logs, `--json`, exit codes, behaviour when projectd is down; attach input to a non-running thread; chat view sharing one terminal between async events and input. | CLI reference table (command, args, flags, exit codes, socket) and a chat-view design note. Attach input per D12. | R8, C38, C41, R23, Astra24 |
| P56 | Ma | §6.2 L267, §3.3, §4 C1 | No config file name, format, schema or precedence; defaults scattered; token cap numbers, nonce TTL, fingerprint N, rotation budget, "last 20 messages" size missing. | `config` schema with one defaults table validated at start; `pp config show --defaults`. | R9, R20, C37 |
| P57 | Ma | §3.4 L118 | No error model (only an HTTP-style `409`), no retryable vs fatal, no structured logging or correlation ids. | Error code list (`E_STALE_REVISION`, `E_STATE`, `E_NOT_ALLOWED`, `E_CAP`, `E_CONFLICT` …); JSON logs with `event_id/thread_id/run_id/pid`; `pp logs`; stderr ring dumped on crash. | R11, C42 |
| P58 | Ma | §4, §14, §2 | No acceptance column, no goal → requirement trace (G1, G2, G5 untested), no test tiers, no model-compliance eval for the run-end contract (the real G4 risk). | "Verified by" column in §4; G→F trace; test tiers (FakeBackend unit, real pi + faux integration, nightly real-model); fake clock from day 1; eval set with a pass bar (e.g. ≥ 95 % valid visible action). | C28, R13, R17 |
| P59 | Ma | §4 O3, G1 L39 | Install/upgrade unspecified: Node floor, native deps, SQLite binding, ripgrep, unit install, pinned pi vs the user's own pi sharing `~/.pi/agent`, upgrading pi under live sessions, schema and prompt versioning, uninstall. | "Install and upgrade" section. | R14 |
| P60 | Mi | throughout | Hint, digest, event, ticket, card, report overlap; "compaction" means memory and context compaction. | Glossary mapping each term to its table and lifecycle; say "memory compaction" / "context compaction". | R19, C40, C12 |

### M. Scope, effort and spike

| ID | Sev | PRD § / lines | Problem | Fix | Sources |
|---|---|---|---|---|---|
| P61 | B | §12 L531-539 | "7-8 weeks" is about half a bottom-up estimate (~108 days; 12-16 weeks realistic for full scope). Rows do not sum to the total; decision engine, degraded mode, suppression, jobs, `pp instructions`, test infrastructure have no line. | Per D2: restate the estimate for the chosen scope, list every component, say whether the spike is included, add 20 % calibration tax. | R1, C39 |
| P62 | Ma | §12 L533-540, §6.3, §3.6, §3.4, §3.9 | v1 carries mechanisms not traced to G1-G6 (steer-based progress rung, semantic progress heuristics, reply suppression, memory nudge, target-change detection), each adding unresolved edge cases (P13, P38, P39, P46). | Per D1. | Astra25 |
| P63 | Mi | §3.3 L100, §8.1 L399 vs §12 L541, §14 L572 | v1.1 items leak into v1: deadline pauses in quiet hours (v1.1); isolation "option" vs committed estimate; Rex smoke in the spike. | Mark quiet-hours clause v1.1; pick one wording for isolation; drop Rex from spike (replace with "F9: core passes with no plugin"). | C25, C42, C24 |
| P64 | Mi | §2 G5 L43 | "Windows via WSL" has no requirement or test. | Per D4: WSL2 best-effort, untested in v1. | R22, C28 |
| P65 | B | §14 L558-574 | Spike has no pass/fail thresholds or go/no-go, builds the whole happy path (weeks, not days), omits the riskiest unknowns (detached bash, auth refresh, resume fidelity, token source, peer creds, concurrency RSS, real model). | Replace §14 with the probe table in section 4 below; split feasibility probes (spike) from the logic fault suite (M5 gate). ADR is a required exit artefact. | R2, R3, L21, C24 |

### N. Doc hygiene

| ID | Sev | PRD § / lines | Problem | Fix | Sources |
|---|---|---|---|---|---|
| P66 | Mi | §3.2 L77 vs §9.3 L496; §9.1 L442; §7.3 L381; §5 L245; §3.8 heading | Summary limit 1 KiB vs "five lines"; type→model map *(enforced)* but `model?` overrides; coordinator `read/grep/find` root undefined and no `ls`; `ThreadBackend` vs `RpcBackend` naming; §3.8 heading vague; `SO_PEERCRED`/sd_notify named for macOS. | 1 KiB code limit + five lines as guidance; "default enforced, override audited"; coordinator reads the project tree (fenced) or nothing; rename `ChildBackend`; "peer credentials (platform-specific)". | C33, C42, R10 |
| P67 | Mi | §16 L590-620 | The review log claims fixes that do not hold (orphans L593, launch contract L606, prompts L620). | Rev 3 log lists each rev-2 claim corrected here, with the P id. | C2, C3, F1 |

### Rejected or partly rejected findings

- **R7, "implementation language never named"**: wrong. §1 L25 says `projectd` is a Node supervisor. Only the native-primitive gap is kept (P23).
- **L13, "the clock rules do not detect suspend"**: overstated. The PRD says "monotonic clock with suspend detection" and does not say which clock measures the tick gap. Comparing wall-clock and monotonic deltas (or `CLOCK_BOOTTIME`) does detect suspend, and L13's own fix says so. Kept as a Minor spec gap (P48, P49), not Major.
- **L4, "ntfy supports X-Message-Id-style dedup" as the idempotency path**: not verified, and not needed. ntfy pushes are content-free ("N items need you", §8.3 L413), so a duplicate is harmless. Outbound idempotency is only required for the CLI `messages` path (P15).
- **F12, "`--no-mcp` is redundant"**: true but not a defect. Keep the flag as defence in depth (noted in P26).
- **C3 as Blocker**: re-rated Major (P25). The fix is one flag plus injection, and the design intent is already stated in §3.5.
- **R4/R-file count headers**: the readiness review lists 7 Blockers (R1-R7) and 5 Minors, not 6/6. Counts ignored.

---

## 2. Reuse: pi-subagents

Source: `06-pi-subagents.md` (nicobailon/pi-subagents 0.90.0, MIT, targets pi ≥1.2, not tested on 1.7.0).
**Verdict: borrow patterns and cite in §11; do not depend on it or vendor it.** It runs children in-process or in a
detached Node runner, never as RPC children, and its watchdog shares a process with what it watches, which conflicts with
projectd as sole supervisor. It does not solve P20 (detached bash pgids). Patterns adopted:
- Reap only on `(boot_id, pid start time)` match → resolves the ownership half of P21 / L3 / Astra8.
- Track open tools by `toolCallId`; exempt wait-type tools (`ask_coordinator`, `wake_me`, `job_status`) from the per-tool
  limit; scale the idle window by thinking level.
- Optional "checkpoint before deadline" steer; a provider/transport abort after progress is a free resume that doesn't
  count against the restart budget.
- Take the `max_running` slot in the same transaction as the `thread_runs` row; release it only after the reap is confirmed.
  Add a cumulative per-project `thread_start` budget that only the operator can raise.
- Before the first prompt, check that the package, its bash override and any opted-in MCP tools registered; kill otherwise.
  Validate `report`'s raw args.

---

## 3. Operator decisions needed

| # | Decision | Options | Recommendation | Unblocks |
|---|---|---|---|---|
| D1 | Simplify v1 (Astra #25) | Keep or cut each: (a) steer rung for "events but no progress"; (b) semantic progress heuristics; (c) reply suppression; (d) memory save nudge; (e) wake target-change detection | Cut all five. Ladder = pgid dead, start window, idle (no events), per-tool, `open_span`, deadline, turn/token cap, all abort/kill → resume or wait. Suppression and save reminder become prompt guidance. Wakes = code backoff + elapsed escalation. | P1, P7, P13, P38, P39, P46, P62; shrinks §6.3 and M5/M7 |
| D2 | Real v1 scope and effort target | (a) full rev-2 scope, 14-16 wk; (b) cut v1 ~10-12 wk: D1 cuts + drop presence, `job_start` (clamped bash timeout + `wake_me` only), `files_search`, `queued` expiry; ntfy kept send-only; (c) ~8 wk minimum: CLI only, `readonly` + `code`, no ntfy | (b) | P61, P65, milestone plan, §3.10/§4/§12 |
| D3 | Irreversible gate and nonces in v1 | (a) ship `pr_merge` as the one named tool in v1, with nonce cards; (b) move S5 and F7-irreversible to v1.1; reserved memory prefixes writable only via `pp memory set` on the operator socket | (b): no consumer in v1, and it removes the nonce engine from v1 | P34, P35, P37, §9 prompts |
| D4 | macOS support level in v1 | (a) full parity; (b) supported with documented degradations (no peer-pid check, LaunchAgent watchdog, no cgroup containment); (c) Linux only, macOS v1.1. WSL2: best-effort in all options | (b) | P23, P20, P64, CI matrix |
| D5 | Peer-credential approach | (a) native addon (`SO_PEERCRED` / `LOCAL_PEERPID`, prebuilds for 2 OS × 2 arch, breaks plain `npm i -g`); (b) inherited-fd IPC for the agent channel (socketpair on fd 3, no path socket), operator socket 0600 + uid only; (c) helper binary; (d) drop pid checks | (b). Ancestry check on the operator socket becomes Linux-only best-effort via `/proc` if a pid is obtainable, else documented gap (threat model already excludes hostile threads) | P23, P22, §7.2, §8.2 |
| D6 | Process containment for detached bash | (a) package bash override registers each shell pgid with projectd + SIGTERM-first (portable); (b) + Linux cgroup v2 scope per child (`systemd-run --user --scope`); (c) + Linux subreaper (needs native); (d) override bash to run non-detached in pi's group | (a) everywhere, (b) on Linux when a systemd user session exists | P20, P21, S8 |
| D7 | v1 project cost cap | Period: lifetime / rolling 24 h / calendar day. Includes coordinator and retries: yes / no. Default number per project and per thread type. At 100 %: stop new starts only / `capped` mode | Rolling 24 h token cap including coordinator and retries; `capped` mode with a small reserve for operator answers. Operator sets the numbers | P47, P56 defaults table |
| D8 | Daemon topology | (a) one projectd per project, always on; (b) one per project, started on demand by `pp`, systemd template unit `pp@<id>`; (c) one machine daemon for all projects with a global `max_running` | (b) for v1; revisit (c) in v1.1 | P51, P55, P59 |
| D9 | Extending a thread at its deadline/cap | (a) operator card only; (b) one automatic +50 % code extension (audited), then an operator card; (c) coordinator tool with code limits | (b) | P5 |
| D10 | Reversible decision cards vs thread execution | (a) every card blocks the thread; (b) coordinator marks blocking vs advisory; advisory lets the thread proceed on the recommendation | (b), default blocking | P4, §9.2 |
| D11 | Changes after `done` | (a) reopen (`done` → `ready`, resume session); (b) new thread linked to the old one and its branch | (b): no new transitions | P3, P50 |
| D12 | `pp attach` input (§15 Q1) | (a) relay as-is to the thread as an `operator_attached` outbox event at the next run boundary; (b) summarise via coordinator | (a) | P7, P55 |

---

## 4. Spike rev 3

IDs S1-S19; "From" uses `R-Pn` for the probes in `04-readiness.md` §4 and `Pn` for issues above.
Rule: probes run against pinned pi 1.7.0 on Linux and macOS (per D4). Each is binary. A fail triggers the fallback and
an ADR entry. The spike builds only throwaway harness code; the happy-path loop (old §14 item 2) moves to M3-M4.

### 4.1 pi behaviour probes (day 1-3)

| # | Probe | Pass threshold | Fallback | From |
|---|---|---|---|---|
| S1 | Faux provider via test-only extension: scripted tool calls, hang, malformed stream | 20/20 scenarios replay with an identical event-type sequence | Local mock HTTP provider | R-P1 |
| S2 | `prompt`, `steer`, `clear_queue`, `abort`, `agent_before_settle` (appended message), `streamingBehavior`, `prompt` to an idle child | Each documented behaviour confirmed by a script | Redesign the named rung | R-P9, F8, F9 |
| S3 | Terminating batch: model emits `report` + `read` in one batch; `tool_call` hook blocks the sibling | Run ends after the batch 20/20; no side effect after `report` | projectd-only finalisation; drop `terminate` reliance | A2, P29 |
| S4 | Concurrent tools: two parallel calls, one hung | `open_tools` set flags the hung call at the per-tool limit 10/10 | Force sequential tool execution | A4, P11 |
| S5 | Prompt preflight failure (no model, no auth, extension throw) | `success:false`, no `agent_start`, classified correctly 5/5 | Treat any non-`started` response as a start failure | A5, P8 |
| S6 | Hung provider (no bytes): `clear_queue` + `abort` | Child settles or is killed within 30 s, 10/10 | Kill + resume only | R-P5 |
| S7 | Hung `sleep 3600` under the bash timeout set by the hook (model left it unset) | Killed at the clamp 10/10 | Abort backstop | R-P4, F7 |
| S8 | Detached bash containment (D6): `kill -9` pi during foreground `sleep 3600` and `sleep 3600 &`; then a pi crash; then projectd SIGTERM path | 10/10 no surviving descendant within 60 s (checked with `ps`) | Job-only long commands; cgroup on Linux | A1, P20 |
| S9 | `kill -9` mid-tool, then `--session` resume | 10/10 resume without corruption; completed-call list correct ≥ 9/10 (torn line, orphan tool_use) | Checkpoint from DB only (P18) | R-P6 |
| S10 | Launch contract per role: effective tool list; `bash -c env`; `-nc` + fenced injection; MCP off; web tools via explicit `-e` | Coordinator list = allowlist exactly; 0 `PP_*`/tokens/provider keys in env; repo context only fenced; 3/3 roles | Block M3 | R-P10, P25, P26, P32 |
| S11 | Project trust, MCP and AGENTS.md in a fresh worktree | No prompt, no MCP, no unfenced context in 5/5 | Pre-seed trust or change contract | R-P14 |
| S12 | Auth symlink: each child agent dir symlinks `auth.json`; 3 children; force 5 OAuth expiries | 0 auth failures; `~/.pi/agent/auth.json` updated in place; symlink intact | Refresh broker in projectd | R-P12, A6, P27 |
| S13 | Coordinator compaction off via own agent dir or `session_before_compact` cancel; force overflow | Global `settings.json` unchanged; no auto-compaction; overflow error observed and mapped to "rotate now" | Rotate earlier (60 %) | P28 |
| S14 | Token accounting: `turn_end` usage vs `get_session_stats` over a 20-turn run, incl. while streaming | Within 2 %; stats call < 50 ms | Use the correct one as the cap source | R-P13, P47 |

### 4.2 Platform probes (day 3-4)

| # | Probe | Pass threshold | Fallback | From |
|---|---|---|---|---|
| S15 | Agent channel per D5: inherited fd (socketpair on fd 3) closed before first tool call; or peer pid via addon | Channel works on both OSes; a bash tool in the child cannot use the fd | Documented degradation on macOS | R-P11, P23 |
| S16 | Single instance and kernel-released locks without native `flock`; sd_notify path | Second projectd refused; lock released on kill -9 10/10; systemd `WatchdogSec` fires on a hung loop | Helper binary | P22, P23 |
| S17 | pgid identity: record `(pgid, start time, boot_id)`, simulate pid reuse | 0 kills of non-owned processes | Skip reap, mark `stalled`, ask | P21 |
| S18 | 3 concurrent children for 30 min | 0 protocol errors; 0 leaked pgids; total RSS under the budget set in the ADR (e.g. 600 MB); start to `agent_start` p95 < 3 s | `max_running` default 1; warm coordinator | R-P2, R-P3 |
| S19 | One real-model smoke: operator message → thread → report → reply | Completes end to end once | Escalate before M1 | R-P15 |

### 4.3 Logic fault suite (gate for M5, not the spike; needs projectd)

Scripted cases with trace assertions, driven by a fault hook (`PP_FAULT=after_effect_before_commit:<tool>`) and a clock
abstraction that injects wall and monotonic deltas. From L21 and P7-P10, P15-P17:

1. abort → `agent_settled` → exactly one successor prompt (P7);
2. send between `clear_queue` and `abort`; two ticks on one condition → one action (P7);
3. kill -9 projectd between effect and commit for `reply`, `thread_start`, `files_put` → no duplicate send, no orphan (P15);
4. redelivery that replays tools in a different order and with changed args → no wrong cached result (P16);
5. `ask_coordinator` answer and `wake_me` timer landing before `report(waiting)` (P2);
6. report missing twice; report with no open obligation (P1);
7. stale pgid and stale lock after simulated reboot (P21, P22);
8. degraded entry, operator message while degraded, exit (P40);
9. suspend: injected wall/monotonic gap → one grace window, wall timers coalesced (P48, P49);
10. hung provider on every request → restart budget reached → `failed` + operator post (P10).

Pass: each 10/10, plus invariants "no `running`+`settled` > 1 tick + action deadline", "no duplicate channel send",
"no kill of a non-owned pgid". Exit artefact: ADR with S1-S19 results and D1-D12 answers.

---

## 5. Rev 3 edit plan (apply in order)

1. **Header and §16**: rev 3 status; drop or inline the external doc links (P52); new review-log table mapping rev-2
   claims corrected here (P67).
2. **§1, §2**: G3 reworded (P43); G4 operator-origin rule (P39); G5 per D4 (P64); G6 per D7 (P47); add a G → requirement
   trace row (P58).
3. **§3.2-§3.3**: full thread transition table incl. `ready`, `closed`, expiry outcomes, obligations, decision on a
   running thread, done-then-changes per D11 (P1-P4, P6); per-type tool rows (P31); attach input per D12 (P7); quiet
   hours marked v1.1 (P63). New subsection "Thread workspaces" (P50).
4. **§3.4**: reserved prefixes per D3 (P37); save reminder per D1 (P38); "memory compaction" (P60).
5. **§3.6-§3.8**: digest flush triggers and atomic membership, rename catch-up summary (P42, P17); suppression per D1 /
   operator exemption (P39); decision lifecycle and blocking/advisory per D10, reminders, `time_sensitive` (P4, P36);
   one presence threshold (P44).
6. **§3.9**: wake backoff and escalation per D1 (P46); coordinator `wake_me` (P45); jobs per D2, `readonly` excluded,
   own recorded groups (P31, P20).
7. **§3.10, §4**: v1 checklist per D2; C1 per D7; S5/F7 per D3; "Verified by" column (P58).
8. **§6.1-§6.3**: `open_tools` set (P11); launching/dispatching states (P8); defaults moved to the config table (P14,
   P56); ladder rewritten per D1 with thread and coordinator columns, R0/R6/R8, per-step deadlines, restart-budget
   rules, extend per D9, single ownership and run generation (P5, P7-P10, P12, P13); process control per D6 with
   identity tuple and lock rule (P20-P22); checkpoint definition (P18).
9. **§6.4**: run-end contract with batch rule, idempotency key with args digest, every prompt an outbox event, effect
   commit protocol and outbound outbox, acks only for delivered ids, hint acks and priority (P15-P17, P29, P41).
10. **§6.5-§6.6**: compaction via own agent dir (P28); degraded mode rules (P40); `capped` mode (P47); clock table and
    gap detection (P48, P49); store-failure safe mode (P19).
11. **§7.1-§7.2**: one projectd per D8 + registry (P51); package notes (bash override, timeout set, nudge append, editor
    dialog) (P30); argv with `-nc` for all roles, explicit `-e` map, MCP opt-in via per-run `mcp.json` (P25, P26);
    env allowlist without provider keys (P32); auth symlink, pi ≥ 1.7.0, scoped package and node spawn path (P27,
    P24); agent channel per D5 (P23).
12. **New §7.5 Wire protocols** (P52), **§7.3 → tool schema appendix** (P53), **§7.4 → DDL appendix** (P54).
13. **§8.2-§8.4**: peer checks per D5; S4 reworded, jobs vs ancestry (P33); irreversible gate per D3 with gate rows
    and nonce states if kept (P34, P35).
14. **§9**: prompts reworded for v1 (no *(enforced)* on the gate, hint responses end with an ack, summary guidance,
    model map wording) (P34, P41, P66).
15. **New sections**: Config and defaults (P56), Errors and logging (P57), CLI reference (P55), Testing (P58),
    Install and upgrade (P59), Glossary (P60).
16. **§12**: scope and estimate per D2 with every component, spike in/out stated, milestones M0-M9 from
    `04-readiness.md` §5 adjusted to D1/D2 (P61, P62).
17. **§13, §15**: risks updated (detached bash, native primitives, auth); close Q1 (D12) and Q2 (P27); keep Q3.
18. **§14**: replace with section 4 of this file (P65).
19. **Reuse**: fold in the pi-subagents result (section 2) into §11 and any affected section.

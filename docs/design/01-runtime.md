# Design 01: runtime state machines, watchdog, comms, clocks, cost (normative)

Status: rev 3 design, 2026-11-29. Binding inputs: `design/00-decisions.md` (D1–D59; D23 pending; Fable rulings folded in as rev 3.1; reconciled in
`design/05-reconciliation.md`). Process and workspace effects go through the D24 seams `ChildHost` (owned by
`design/03-process-security.md` §4.0) and `WorkspaceProvider` (owned by `design/02-store.md` §5). Supersedes prd.md rev 2 §3.3,
§3.6 (suppression, flush), §3.7 (resolution vs thread), §3.9 (wake backoff), §6.1–§6.6 and C1 where they conflict.
This file **owns** every state enum and event name below; `design/02-store.md` owns tables, DDL and crash recovery.
"MUST" items are testable; each section names the fault-suite case (consolidated §4.3, "FS-n") that checks it.

## 0. Glossary

| Term | Meaning |
|---|---|
| **child** | One pi 1.7.0 RPC process (coordinator or thread), spawned via `ChildHost.spawn` as a group leader; it has an RPC stream and an agent stream (D5, D24; the local host carries the agent stream on fd 3). One child = one `thread_runs` row (02's "child run") |
| **run** | One pi prompt from `dispatch` to `rpc.agent_settled` (pi's meaning) = one `dispatches` row in 02. A child may host several runs in sequence |
| **ChildHost** | D24 seam for every process effect: `spawn` → {rpc stream, agent stream, identity}, `signal`, `killTree`, `reap`, `isAlive(identity)`. v1 has one local implementation (03 §4.0) |
| **WorkspaceProvider** | D24 seam for every workspace effect: `prepare`, `collect` (deliverable as a git branch, pushed by projectd, D34), `cleanup`. v1: worktree/shared/none (02 §5) |
| **run_gen** | Per-thread (and per-coordinator) integer, incremented by every `dispatch`. Fences every event and action (§3.4) |
| **slot** | A `max_running` unit (default 2). Held by a thread while it has a `thread_runs` row with `run_state ≠ ended` |
| **obligation** | A durable wait item owned by a thread: `ticket` (from `ask_coordinator`), `timer` (from `wake_me`), `decision` (blocking card for the thread). Status `open → satisfied → delivered`, or `expired`/`cancelled` |
| **inbox event** | An `events` row (02 §1.1) addressed to a child (thread: brief, resume, answer, `thread_send`, `operator_attached`; coordinator: operator message, digest, card events incl. answers to non-blocking cards, timer). Every prompt to any child is built from inbox events with ids. "Outbox" means only push-channel rows (02 §1.3) |
| **terminal tool** | Thread: `report`. Coordinator: `reply`, `decision_request`, `no_reply_needed`. Returns `terminate: true` |
| **ack** | A coordinator tool's `event_ids` argument. Accepted only for ids delivered in the current run; an `origin=operator` id only by `reply` or `decision_request` (D17, §4) |
| **digest** | The one coordinator event that batches thread hints. Not operator-facing. The operator-facing batch is the **catch-up summary** |
| **hint** | A projectd note to the coordinator about a thread (report, state change, ladder step). Always goes into the digest |
| **card** | A decision row rendered for the operator. Blocking for its thread when it names a `thread_id`, else non-blocking (D10); `origin` = coordinator or projectd |
| **action** | A projectd operation on a child run by that child's actor (§3.4): `admit`, `spawn`, `dispatch`, `stop_run`, `kill`, `reap`, `checkpoint_steer` |
| **project fault** | A project-wide start blocker (auth, model, binary/config, provider down). Pauses dispatch; consumes no thread budgets |
| **active time** | Accumulated monotonic time a thread spends in `running` or `stalled`; persisted; drives deadlines |
| **operator post** | A `messages(dir='out')` row projectd itself writes (the CLI pulls it, DB-only, D26) plus, for push channels, an `outbox` row retried per 02 §1.3 |

Events: `rpc.*` the child's streams (RPC stdout; `rpc.hello` arrives on the agent stream; `rpc.exit` comes from
`ChildHost`); `tool.*` role tools on the agent stream; `cmd.*` coordinator tools; `op.*` operator socket; `tm.*`
wall timers; `wd.*` rungs; `int.*` internal.

- `rpc.hello` (package handshake on the agent stream: role, registered tools, bash override); `rpc.prompt_ok` /
  `rpc.prompt_failed(err)` (pi preflight failure, no `agent_start` follows, A5); `rpc.agent_start`;
  `rpc.agent_settled(aborted)` (true run end; `agent_end` ignored); `rpc.tool_start(id,name)` / `rpc.tool_end(id)`
  keyed by `toolCallId`; `rpc.span_start(kind ∈ retry, compaction)` / `rpc.span_end`; `rpc.turn_end(usage)`;
  `rpc.exit` (`ChildHost` reports the leader exited or the group gone; the local host also raises it on agent-stream
  EOF, 03 §3.1).
- `tool.report(kind ∈ waiting, done, failed, checkpoint)` (`working`/`unknown` do not exist); `tool.ask_coordinator`
  and `tool.wake_me` create a `ticket` / `timer` obligation and return its id at once.
- `cmd.thread_start/send/restart/cancel/close`, `cmd.decision_request`, `cmd.decision_close` (validated, then
  re-emitted as `op.decision_answer`, §1.5); `op.message`, `op.attach_input`, `op.decision_answer`,
  `op.thread_cancel/close/restart`.
- `tm.wake_due`, `tm.wait_expiry`, `tm.reminder`, `tm.retention`, `tm.coord_idle`; `wd.R0`…`wd.R8` (§3.3); `int.slot_free`,
  `int.reaped`, `int.action_done(successor)`, `int.gap`, `int.fault_set/clear`, `int.capped_set/clear`.

## 1. Thread lifecycle

### 1.1 States (11)

| State | Process | Slot | Exit / timeout |
|---|---|---|---|
| `queued` | no | no | New thread, never ran. Leaves on admission. No expiry (D2); listed in the catch-up summary after 1 h |
| `ready` | no | no | Resumable, needs a slot. Leaves on admission, **before** any `queued` (FIFO by `ready_at`). Same reminder |
| `running` | yes | yes | Has a `run_state` (§1.2). Bounded by the ladder and the deadline (§3) |
| `stalled` | yes or dying | yes | A ladder/cancel action holds the child (P6); shown as `working`. Bounded by per-step action deadlines (§3.5) |
| `waiting_timer` | no | no | Leaves on `tm.wake_due` (timer ≤ 24 h) or any waking inbox event |
| `waiting_coordinator` | no | no | Leaves on a coordinator answer; `tm.wait_expiry` 30 min after **delivery** to the coordinator → `waiting_operator` |
| `waiting_operator` | no | no | **Waits for the operator, with reminders** at 1 h, 4 h, 24 h, then daily in the catch-up summary. Cards never expire (D10) |
| `done` | no | no | Terminal outcome (D11). Exit only `close` (operator, coordinator, or `tm.retention` after `workspace.retention_days`, T27) |
| `failed` | no | no | Terminal outcome. Exit: operator restart card or `close` (as `done`) |
| `cancelled` | no | no | Terminal. Exit only `close` (as `done`) |
| `closed` | no | no | Archival: worktree removed, branch kept. Final |

### 1.2 Run states (`thread_runs.run_state`, also used by the coordinator)

`launching` (spawned, awaiting `rpc.hello`) → `dispatching` (prompt sent, awaiting `rpc.prompt_ok` + `rpc.agent_start`)
→ `streaming` → `settled` (run-end check in progress) → either `dispatching` again (same child, next run) or `ending`
(TERM/KILL sent, awaiting reap) → `ended` (reap confirmed; slot released in the same commit).
Invariant (MUST, FS-6): no thread is `running` with `run_state=settled` for longer than one tick + 5 s.

### 1.3 Transition table

Owner: **pd** = projectd code, **co** = coordinator command, **op** = operator, **wd** = watchdog action.
"kill" always means `stop_run(successor)` with the process-exit steps (§3.5); the thread state commits immediately,
the slot is released only by `int.reaped`.

| # | From | Event | Guard | Action | To | Owner |
|---|---|---|---|---|---|---|
| T1 | — | `cmd.thread_start(…, follows?)` | type and model allowed; fewer than `threads.starts_per_24h` starts in the rolling 24 h (else `E_OVER_LIMIT` + one operator post per window, D52); `follows` (D11) is `done`/`failed` | insert thread + brief inbox event; `WorkspaceProvider.prepare` for a `worktree` workspace (02 §5; `follows` → branch from that thread's branch tip; a dirty base never refuses: result `base_dirty: true` + count, D27) | `queued` | co |
| T2 | `queued`/`ready` | `int.slot_free` / tick | slot free; no project fault; mode ≠ `capped`; FIFO head (`ready` first); a `shared` workspace takes its lease here (busy → stays `queued(workspace_busy)`, 02 §5) | `admit` (slot + cost guard, one tx, §7); `ChildHost.spawn` | `running/launching` | pd |
| T3 | `running/launching` | `rpc.hello` | tool set == expected for role/type; bash override present | `dispatch` next prompt (coalesced inbox) | `running/dispatching` | pd |
| T4 | `running/launching` | `rpc.hello` mismatch, spawn ENOENT/EACCES | — | kill; `int.fault_set(config)` | `ready` (no budget used) | pd |
| T5 | `running/dispatching` | `rpc.prompt_failed` | class `auth`, `model`, `extension`, `config` | kill; `int.fault_set(class)` | `ready` (no budget used) | pd |
| T6 | `running/dispatching` | `rpc.prompt_failed` | class `busy` (already processing) or unknown | `wd.R0` path: kill + respawn, counted | `stalled` | wd |
| T7 | `running/dispatching` | `rpc.agent_start` | — | set watchdog baselines | `running/streaming` | pd |
| T8 | `running/streaming` | `tool.report(kind)` | schema valid; first report this run_gen; kind rules (§1.4) | accept; store checkpoint (report + HEAD sha + session entry id) | unchanged, `report_accepted` | pd |
| T9 | `running/streaming` | `rpc.agent_settled(aborted=false)` | no action holds the child | run-end check (§4) → outcome O1–O7 | per §1.4 | pd |
| T10 | `running` | `wd.R0`–`wd.R8` | `pending_action` empty | `stop_run(successor)` (§3) | `stalled` | wd |
| T11 | `stalled` | `int.action_done(resume)` | restart budget left or resume is free (§3.6) | `dispatch` resume (in place, or respawn `--session`) | `running` | wd |
| T12 | `stalled` | `int.action_done(resume)` | budget exhausted | kill; operator post "failed: cause, last checkpoint, one action" | `failed` | wd |
| T13 | `stalled` | `int.action_done(wait:<state,cause>)` | — | kill; create cause card if `waiting_operator` | that state | wd |
| T14 | `stalled` | `int.action_done(finalize)` | aborted run had an accepted report | apply §1.4 for that report | per §1.4 | wd |
| T15 | `waiting_timer` | `tm.wake_due` | not the 4th consecutive wake of this thread | timer → `satisfied` | `ready` | pd |
| T16 | `waiting_timer` | `tm.wake_due` | 4th consecutive wake of this thread with no non-waiting report between (keyed by thread, D1) | hint (flush) "waited N min" | `waiting_coordinator(wait_escalation)` | pd |
| T17 | `waiting_coordinator` | `cmd.thread_send(ticket_id?)` or `cmd.thread_restart` | ticket matches an open ticket, or no ticket given | ticket → `satisfied`; message → inbox | `ready` | co |
| T18 | `waiting_coordinator` | `tm.wait_expiry` | still waiting for this cause | projectd card (blocking): thread's `ask` options + "cancel thread", or for other causes "resume / re-brief by text / cancel" | `waiting_operator` | pd |
| T19 | `waiting_operator` | `op.decision_answer` (from `pp decide` or a validated `cmd.decision_close`, §1.5) | CAS card `open → resolved` | answer → inbox; operator ack posted | `ready` (or `cancelled` if the option is cancel) | op |
| T20 | `waiting_operator` | late `cmd.thread_send(ticket_id)` for a projectd card | card still open | resolve card "answered by coordinator"; operator post "no longer needed" | `ready` | co |
| T21 | `waiting_timer`/`waiting_coordinator` | waking inbox event: `cmd.thread_send`, `op.attach_input` | — | event → inbox | `ready` | co/op |
| T22 | `queued`/`ready`/`waiting_timer`/`waiting_coordinator` | `cmd.decision_request(thread_id)` | — | decision obligation `open` | `waiting_operator` | co |
| T23 | `running`/`stalled` | `cmd.decision_request(thread_id)` | — | decision obligation `open`; applied at run end (§1.4) | unchanged | co |
| T24 | any non-terminal | `cmd.thread_cancel` / `op.thread_cancel` | — | if process: `stop_run(cancel)`; obligations and cards → `cancelled`; `WorkspaceProvider.collect` (snapshot only, no push) | `cancelled` | co/op |
| T25 | `failed` | `cmd.thread_restart` | — | projectd card "restart X? cause" (blocking, operator-only) | `failed` | co |
| T26 | `failed` | restart card answered yes / `op.thread_restart` | — | reset `restarts_used`, `free_resumes` | `ready` | op |
| T27 | `done`/`failed`/`cancelled` | `cmd.thread_close` / `op.thread_close` / `tm.retention` (`workspace.retention_days` after the terminal state, owner pd) | no running child | `WorkspaceProvider.cleanup`: remove worktree, keep branch `pp/<id>-<slug>` | `closed` | co/op |
| T28 | `done`/`failed`/`cancelled`/`closed` | `cmd.thread_send` | — | reject `E_STATE` "use thread_start(follows=…)" (D11) | unchanged | co |
| T29 | `waiting_operator` (cause `deadline` or `thread_cost`) | `cmd.thread_send` | — | reject `E_OVER_LIMIT` with cause (P5); only the card resolves it | unchanged | co |

Inbox events for `waiting_operator` threads are held and delivered with the decision answer. A `tm.wake_due` for a
thread in `waiting_coordinator`/`waiting_operator` only marks the timer `satisfied` (delivered on the next dispatch).
`rpc.agent_settled(aborted=true)` and `rpc.exit` while an action holds the child are consumed by that action (§3.5).

### 1.4 Run-end outcomes (applied on `rpc.agent_settled` by T9, or by T14)

Derivation order is fixed. `report(waiting)` is accepted only if the thread has ≥ 1 obligation that is `open` or
`satisfied`; otherwise the tool returns `E_NO_OBLIGATION` in-run so the model can fix it.

| # | Run result | Next |
|---|---|---|
| O1 | `report(done)` | open obligations → `cancelled` (hint); kill; `done`; `WorkspaceProvider.collect` (snapshot; push only if `deliver.push=true`, else on `pp deliver`, D39, 02 §5); flush digest |
| O2 | `report(failed)` | same, but `collect` snapshots only (no push); `failed`; flush digest |
| O3 | `report(checkpoint)` or `report(waiting)`, and an open **blocking decision** | kill; `waiting_operator` (other satisfied events held) |
| O4 | `report(checkpoint)`, or `report(waiting)` with a `satisfied` obligation or a pending inbox event | `dispatch` next run in the same child, all satisfied/inbox events coalesced into one prompt ("one event per thread run"); `checkpoint` alone dispatches "continue from your checkpoint". Exception: the 3rd consecutive `checkpoint` run with no built-in tool call and no inbox event → kill; `waiting_coordinator(no_progress)`; flush digest (D1, a count) |
| O5 | `report(waiting)`, open ticket (none satisfied) | kill; `waiting_coordinator(ask)`; flush digest. Precedence: decision > ticket > timer |
| O6 | `report(waiting)`, only open timers | kill; `waiting_timer` (earliest due timer governs) |
| O7 | no accepted report (also invalid args, or every report rejected) | run ended on a provider/transport error stop → `resume` per §3.6 (free or counted). Else miss 1: `dispatch` contract re-prompt reusing the run's event id (not counted); miss 2 consecutive: kill; `waiting_coordinator(no_report)` |

A valid report (O1–O6) resets the miss counter, `restarts_used` and `free_resumes` (§3.6). `checkpoint` loops are
bounded by the no-progress count (O4), the deadline and the thread cost cap; no progress heuristic exists (D1).

### 1.5 Wait identities and decisions

- `ask_coordinator` returns `ticket_id`; `wake_me` returns `timer_id`. The coordinator answers with
  `thread_send(thread_id, text, ticket_id?)` (P45). A `ticket_id` that is not an open ticket of that thread →
  `E_NO_TICKET`, unless it matches a ticket escalated to a still-open projectd card (T20).
- An answer or timer that lands while the thread is `running`/`stalled` marks the obligation `satisfied` in the same
  transaction as the inbox event; O4 re-prompts at once (FS-5).
- Decisions (D10): a card with a `thread_id` is a blocking obligation of that thread per T22/T23/O3. A card without a
  `thread_id` blocks nothing; its answer is a card event to the coordinator, which relays it with `thread_send`.
  Cards never expire. Answer routes resolve through one CAS on the card; the loser gets "answered at T" (P4).
- **`decision_close` (confirms 03 §6.1).** `cmd.decision_close(decision_id, option, operator_message_id)` is a
  non-terminal coordinator tool. projectd validates it (card `origin=coordinator`; the message exists, has
  `origin=operator`, arrived after the card and has closed no other card) and then emits the same
  `op.decision_answer` as `pp decide`, so T19 / the non-blocking path and the CAS apply unchanged (`resolved_by=operator`,
  `answered_by_message_id` set). Cards with `origin=projectd` (T18, T25, deadline, thread cost) are rejected with
  `E_NOT_ALLOWED`; the only non-operator resolution of a projectd card is T20 (late ticket answer to a T18 card). It
  does not ack the operator event: that still needs `reply` (§5.2).
- Several cards per thread are allowed; each is its own obligation. A cancelled thread cancels its cards; a late
  answer gets "thread cancelled at T".

### 1.6 Deadline and caps (D9)

- Deadline = active time (§6). At `deadline − checkpoint_lead` the watchdog sends **one** `checkpoint_steer`
  ("finish the current tool, end the run with `report(checkpoint)`, start no new work").
- At the deadline (`wd.R8`): if the automatic extension is unused, grant +50 % (audited, operator-visible in the
  catch-up summary) and the successor is `resume` (free). Otherwise successor `wait:waiting_operator(deadline)` with a
  projectd card "extend by 50 % / cancel" (operator-only; the coordinator gets a hint, T29 applies).
- Threads have no turn cap (D1, Fable FB15); runs are bounded by the deadline, the cost caps and the no-progress
  count (O4). Thread cost or token cap (`wd.R7`) → `wait:waiting_operator(thread_cost)` card "raise by $N / cancel".
  Expiry for any cause is measured from the **first** entry for that cause (P5).

## 2. Coordinator lifecycle

### 2.1 States

Process state: `down → launching → idle ⇄ (dispatching → streaming → settled) → idle`; `stopping` while an action
holds it; `backoff` between recovery attempts. Project mode (orthogonal): `normal | degraded`, and `capped` (§7).
The coordinator is **never steered** (P13).

| # | From | Event | Guard | Action | To |
|---|---|---|---|---|---|
| K1 | `down` | a coordinator inbox event is deliverable | mode allows (§2.3) | spawn with handoff (instructions, memory, last 20 messages, open threads/cards, unacked ids "will be delivered next"); after an idle stop (K7) instead respawn with `--session <same file>`, no handoff, no rotation | `launching` |
| K2 | `launching` | `rpc.hello` ok | — | — | `idle` |
| K3 | `idle` | deliverable event | priority: operator > decision answers/card events > digest | `dispatch` one event | `dispatching` |
| K4 | `settled` | run-end check passes (§4) | context < 80 % (`get_session_stats`) | — | `idle` |
| K4b | `settled` | run-end check fails (unacked ids remain), process live, no action holds it | first consecutive miss | in-place re-prompt (nudge-mode redelivery of the unacked ids, listing them); not counted as a failure (D16) | `dispatching` |
| K5 | `settled` | check passes, context ≥ 80 % or overflow error | — | rotate: kill, `down`, K1 (not a failure) | `down` |
| K6 | any | **coordinator failure**: second consecutive run-end miss (after K4b), `rpc.exit`, `rpc.prompt_failed` (non-fault class), `wd.R0/R2/R4/R6/R7/R8` | — | `stop_run(recover)`: kill; record failure; operator post if an unacked id has `origin=operator` ("Your message (T) did not get an answer; retrying") | `down` (normal) or `backoff` (degraded) |
| K7 | `idle` | `tm.coord_idle`: no deliverable event for `coordinator.idle_stop` (30 min) | — | clean stop (stdin close, 03 §4.2), remember the session file; not a failure (D8) | `down(idle)` |

**Recovery rule (one path):** every coordinator failure = kill + rotate + redeliver **only the unacked** ids of the
failed run. The only in-place continuation is the K4b re-prompt after a first run-end miss (D16, Fable FB2). projectd
itself stays up after an on-demand start; only the coordinator child is stopped when idle (K7).

### 2.2 Failure counter and degraded mode (P40)

- One counter: coordinator failures (K6) with wall timestamps; K4b re-prompts and K7 idle stops are not failures. **Entry:** ≥ 2 failures within 10 min → `degraded`.
  On entry: operator post + push "Coordinator down since T; N threads running; `pp status`".
- **While degraded:** retries with backoff 1, 2, 5, 10, 10 … min; each retry is a K1 rotation delivering the
  highest-priority unacked event. projectd answers each new `op.message` with a fixed template (persisted reply,
  event stays unacked, marked `auto_answered_at`). projectd forwards thread `done`/`failed` and card creations to the
  operator in fixed templates. `waiting_coordinator` entries become projectd cards at once (no 30 min wait).
  Running threads continue; `ready` and `queued` threads are still admitted (their work was already delegated).
- **Exit:** one coordinator run that passes the run-end check (clears the counter; failures also age out after 10 min).
  On exit: operator post "Coordinator back". The backlog is
  delivered in priority order, one event per run; operator events carry "auto-answered at T with: …" so the real
  answer is not a duplicate. Thread hints accumulated while degraded go into one digest.

### 2.3 Admission while not normal

`degraded`: coordinator retry runs only; threads admitted. `capped`: coordinator only for `origin=operator` events,
from the reserve (§7); no thread admission. Project fault: no dispatch at all except one probe per backoff step (1, 2,
5, 10 min). A project fault (P8): `auth`/`model`/`config`/`extension` from `rpc.prompt_failed` or `rpc.hello`, or `provider_down`
when provider-error run ends with no progress hit ≥ 2 distinct children within 10 min, **or** one child has two
consecutive provider/transport error stops with no progress between them (D20, Fable FB3). One operator post on set and on
clear; no thread restart budget is consumed; the probe is a coordinator (or thread, if no coordinator event) dispatch.

## 3. Watchdog (after D1 cuts)

### 3.1 Signals (per child, per run_gen; no progress signal or fingerprint in v1, D1; the 30 s tick only reads and enqueues)

| Signal | Source | Notes |
|---|---|---|
| `run_state` | §1.2 | Rungs branch on it |
| `last_event_at` | any `rpc.*` event | monotonic |
| `open_tools` | map `toolCallId → {name, started_at}` from `rpc.tool_start/end` | Concurrent tools (A4). **Exempt** wait-type tools: `ask_coordinator`, `wake_me`, `report`, all coordinator role tools that only touch the store |
| `open_span` | `rpc.span_start/end` | retry or compaction |
| `turns`, `usage` | `rpc.turn_end` | per run / per thread / per project |
| `active_ms`, `pgid_alive` | §6; `rpc.exit` or `ChildHost.isAlive(identity)` each tick (local: identity check + `kill(-pgid,0)`) | deadline; crash |

### 3.2 Limits (config defaults; `pp config show --defaults`)

| Limit | `readonly` | `code` | Coordinator |
|---|---|---|---|
| Start window (spawn → `agent_start`) | 2 min | 2 min | 2 min |
| Idle base (no `rpc.*` event, no non-exempt open tool, no span) | 10 min | 10 min | 3 min |
| Idle factor by thinking level | off/minimal/low/medium ×1, high ×1.5, xhigh ×2 | same | same |
| Per-tool (oldest non-exempt open tool); in-child bash timeout `min(input ?? 10 min, L)`, L = per-tool − 1 min (`code`: 19 min; 03 §2.1) | 5 min | 20 min | 2 min |
| Span (retry/compaction) | 10 min | 10 min | 10 min |
| Deadline (active time) / checkpoint lead | 2 h / 10 min | 4 h / 15 min | 10 min per run / none |
| Turns per run | none (D1) | none (D1) | 30 |
| Restart budget (counted) / free resumes between valid reports | 2 / 3 | 2 / 3 | n/a (failure counter, §2.2) |

### 3.3 Rungs (first match wins, in this order)

| Rung | Guard | Thread successor | Coordinator |
|---|---|---|---|
| R1 | `pgid_alive=false` | reap → `resume` (respawn, counted) | K6 |
| R0 | `launching`/`dispatching` past start window, or T6 | kill → `resume` (respawn, counted) | K6 |
| R8 | `active_ms ≥ deadline` | §1.6: `resume` (free, extension) or `wait:waiting_operator(deadline)` | run deadline → K6 |
| R8c | `active_ms ≥ deadline − lead`, `streaming`, not yet sent this deadline period | `checkpoint_steer` only; does not hold the child | — |
| R7 | coordinator turn cap, or a cost/token cap failing at a `turn_end` check (§7) | thread cap → `wait:waiting_operator(thread_cost)`; project cap → `wait:ready(capped)` | turn cap → K6; project cap: run finishes, no new dispatch |
| R2 | oldest non-exempt open tool > per-tool | `resume` (counted) | K6 |
| R6 | `open_span` > span limit | `resume` (free if eligible, §3.6) | K6 |
| R4 | `streaming`, idle > base × factor | `resume` (free if eligible) | K6 |

"R9" (budget exhausted) is the guard of T12, not a rung; `settled` without a report is O7, not a rung.

### 3.4 Concurrency: one actor per child, run_gen fencing (P7)

- Each thread and the coordinator has one **actor**: a serialized mailbox in projectd. Every input for that child
  (`rpc.*`, `tool.*`, `cmd.*` targeting it, `op.attach_input`, `tm.*`, tick-enqueued rungs, action steps) is processed
  by its actor in arrival order. Nothing else writes to the child's stdin or kills its group.
- `pending_action` (persisted, CAS): at most one action per child. The tick enqueues a rung only if it is empty; a
  second tick on the same condition is a no-op (FS-2).
- `run_gen` is stamped on every `dispatch`. Each `rpc.*` event is attributed to the run_gen of the current dispatch of
  that process (runs in one child are strictly sequential: the actor never dispatches before `rpc.agent_settled`).
  Every `tool.*` call carries the receiving run_gen; a call whose run_gen ≠ the thread's current run_gen, or that
  arrives after the run's terminal tool was accepted, gets `E_STALE_RUN` and has no effect. Every store write made for
  an event or action MUST include `WHERE run_gen = ?` (§8).
- All deliveries (coordinator sends, attach input per D12, answers, timers, ladder prompts) are inbox/outbox events
  delivered only by the actor at a run boundary. While `pending_action` is set, deliveries are held (FS-2: a send
  between `clear_queue` and `abort` cannot reach pi).

### 3.5 `stop_run(successor)` and the after-abort rule

**Rule ABORT-OWNER (the only rule for what follows an abort):** the action that issues `stop_run` records its
`successor` at issue time in `pending_action`, sets the thread `stalled`, and owns the child until the successor state
commits. While it owns the child, `rpc.agent_settled(aborted)` and `rpc.exit` are consumed by the action and never
reach the run-end check (§4), the coordinator recovery rule or another rung. Exception: if the aborted run already had
an accepted report, the successor is replaced by `finalize` (T14). One abort → exactly one successor prompt (FS-1).

Steps, each with its own deadline; the fallback for any failed or late step is step 4:

1. Commit `pending_action`, `stalled`, hold deliveries.
2. `clear_queue` (5 s): cleared text is kept and folded into the successor prompt.
3. `abort` (30 s): wait for `rpc.agent_settled(aborted)`.
4. Process exit, when the successor is not an in-place resume or step 3 failed: `ChildHost.killTree` (D38, detail in
   03 §4.2): SIGTERM the pi pid **and, at the same moment, every live shell pgid the override registered** (D6) →
   10 s → SIGKILL the pi pgid and every non-empty shell group → `ChildHost.reap` confirms by identity tuple (5 s).
   Not confirmed: SIGKILL again each tick; after 60 s the run stays `ending` (slot held), becomes `unkillable` and
   raises an operator post (02 §3). A clean end that needs no process (O1–O3, O5, O6, K5) first closes stdin and waits
   ≤ 10 s (03 §4.2).
5. Commit the successor (`int.action_done`). Slot release happens only with `int.reaped`.

Successors: `resume` (in place if step 3 settled and the process lives, else respawn with `--session`), `finalize`,
`wait:<state,cause>`, `cancel`, `recover` (coordinator). Successor prompts are inbox events; a resume reuses the event
id of the interrupted run and lists completed tool calls since the checkpoint (best-effort parse, S9).

### 3.6 Restart budget (P10)

- **Counted** (`restarts_used += 1`): resumes after R0, R1, R2, and after R4/R6 when not free.
- **Free:** R8 extension resume; R4/R6 or a provider/transport error stop (classified on the last `message_end`) when
  the run made progress since its dispatch (≥ 1 `rpc.tool_end` or assistant text), up to `free_resumes` (3) between
  valid reports; beyond that they are counted. Free resumes wait 30 s, 2 min, 5 min.
- **Not thread-counted:** projectd-caused resumes (startup reconciliation, `int.gap` grace) and project-fault pauses.
  A second consecutive provider/transport error stop with no progress sets `provider_down` (§2.3) instead of
  spending a resume.
  Unclean projectd starts are counted in `daemon_boots`; 3 within 30 min → `safe` mode + operator post (02 §4 step 3).
- Reset on a valid report (O1–O6). `failed` is only revived by the operator (T25/T26).

## 4. Run-end contract

Checked by projectd on `rpc.agent_settled` (not aborted, not owned by an action). The in-child nudge is help, not
authority.

**Batch rule (pi `terminate` needs every result in the batch to terminate; A2/F4):**
1. A terminal tool MUST be alone in its batch, except that several coordinator terminal tools may share a batch. The
   package reads the batch from the assistant `message_end` before preflight and blocks every non-terminal sibling in
   its `tool_call` hook with "not executed: the terminal call must be last and alone" (S3 verifies).
2. After a terminal tool is accepted, the hook blocks every later tool call in the run and projectd rejects any role
   tool with `E_STALE_RUN` (built-ins are covered only by the hook).
3. The thread is finalized and the slot released only after settle **and** reap (§1.2).
4. Queued steering would continue a run after a terminating batch: only `checkpoint_steer` exists; on settle after it,
   projectd calls `clear_queue` and folds any leftover into the next prompt (P13).

**Thread:** outcome per §1.4. **Coordinator:** let D = ids delivered in the run, A = accepted acks. An id is acked
by the `event_ids` of `reply`, `decision_request`, `no_reply_needed` or `thread_send/start/restart/cancel`, with one
rule (D17, Fable FB1): an `origin=operator` id is acked **only** by `reply` or `decision_request`; any other tool that
lists it is rejected in-run with `E_NEEDS_REPLY` and acks nothing. Acks for ids ∉ D are rejected in-run
(`E_NOT_DELIVERED`). Pass ⇔ D ⊆ A. Else K4b (first consecutive miss) or K6 (second), for the unacked subset only.

**Delivered-id state in the child.** With every coordinator dispatch projectd sends `evt run_start{run_gen,
delivered: [{event_id, origin}]}` on the agent stream before the stdin prompt write (04 §2), and every ack-taking
tool result carries `unacked: string[]`. So the package knows which delivered ids are still unacked.

**Nudge policy:** one kind only (the memory nudge is cut, D1). `agent_before_settle` appends one `custom_message`
once per run: for a thread when no `report` was accepted ("End the run with report(...)"); for the coordinator when
**unacked delivered ids exist** ("…with reply or decision_request for operator events X, a visible action for Y").
Aborted runs skip it. projectd's re-prompt (thread O7 miss 1, coordinator K4b) is the second and last chance.
T2 test (FB1): coordinator `thread_start(event_ids=[operator id])` then stop → `E_NEEDS_REPLY`, nudge, `reply`.

## 5. G3 and G4

All operator posts are persisted `messages(dir='out')` rows: the CLI pulls them by cursor, so the commit is the
delivery (D26). Push channels get an `outbox` row in the same transaction, retried 30 s, 2, 10, 30 min, then hourly,
`dead` after 24 h (02 §1.3); ntfy pushes are content-free. Unseen rows and a push failing for > 1 h are shown in
`pp status` and the shell hook unseen count.
Documented gaps (P43): total channel failure, and projectd itself down (dead-man per prd §6.5).

### 5.1 G3: failure path → operator-visible message

| Failure path | Message (sent by projectd unless noted) | When |
|---|---|---|
| Restart budget exhausted (T12) | "Thread X failed: cause, last checkpoint, action needed" | at once |
| Thread `report(failed)` (O2) | coordinator via digest flush; projectd template if degraded or the digest is unacked | flush |
| No report twice (O7) / wake escalation (T16) / checkpoint loop (O4 `no_progress`) | coordinator hint; then T18 card after 30 min | chained |
| Thread-start budget refused (T1, `starts_per_24h`) | "Thread starts paused until T: N started in 24 h; raise `threads.starts_per_24h`" | first refusal per window |
| `waiting_coordinator` expiry (T18) | projectd card | 30 min after delivery |
| Deadline after extension / thread cost cap | projectd card | at once |
| Deadline auto-extension granted | catch-up summary line | next summary |
| Project fault set/clear | "Pi cannot start: auth/model/config/provider: error; fix: …" / "resolved" | at once |
| Coordinator failure with unacked operator event (K6; not K4b) | "Your message (T) did not get an answer; retrying" | at once |
| Degraded entry/exit (§2.2); capped entry, 80 % warning, exit (§7); unclean projectd restart, `safe` mode after 3 crash starts in 30 min (02 §4) | post (+ push on entry) | at once |
| `WorkspaceProvider.collect` push failed; run `unkillable` (§3.5) | post | at once |
| `queued`/`ready` > 1 h for a slot; open cards | catch-up summary (daily, and on the first message after ≥ 1 h of silence) | summary |
| Stale pgid skipped, uncertain effect at startup | `pp doctor` / store doc reconciliation post | per 02-store |
| Suspend/clock gap (`int.gap`) | none (internal, audited) | — |

### 5.2 G4: operator input → persisted visible response

| Input | Visible response |
|---|---|
| `op.message` (normal) | Coordinator `reply` or `decision_request` acking it. Every other tool listing it (`no_reply_needed`, `thread_*`) is **rejected** (`E_NEEDS_REPLY`, in-run); those ack only `thread`/`projectd`/`timer` events. No suppression (D1) |
| `op.message`, coordinator misses once | in-place re-prompt (K4b), then the real reply |
| `op.message`, coordinator fails | retry notice (K6), then the real reply |
| `op.message` while degraded | template auto-answer at once; real reply after exit, annotated |
| `op.message` while capped | coordinator answers from the reserve; reserve exhausted → template "capped until T or raise the cap" |
| `op.message` while a project fault is set | template "Pi cannot start: …; your message is queued" |
| `op.decision_answer` | projectd ack "Recorded: option X" (or "answered at T" / "thread cancelled at T") |
| `op.attach_input` (D12) | `operator_attached` inbox event; the thread's next report appears in the attach stream; to a terminal thread, `pp attach` refuses with the state |
| `op.thread_cancel/close/restart` | projectd ack with the resulting state |

### 5.3 Digest and flush (P41, P42)

Hints never become separate events. The digest flushes at once on: `ask_coordinator`, any `waiting_coordinator` entry,
`done`, `failed`, card creation by projectd, deadline extension; otherwise after a 5 min window or 10 hints (no
presence in v1, D2; P44). A `waiting_coordinator` expiry clock starts when the digest that carries it is dispatched.

## 6. Clocks

| Clock | Used for | Persisted |
|---|---|---|
| Monotonic (`performance.now`) | start window, idle, per-tool, span, action step deadlines, tick delta | no (baselines reset at projectd start = one grace window) |
| Active time (sum of monotonic deltas while `running`/`stalled`) | deadline, checkpoint lead | `threads.active_ms`, every tick and at every state exit |
| Wall (UTC epoch ms) | `wake_me` due, wait expiries, retention, coordinator idle stop, reminders, failure window, backoff, digest window, catch-up summary, cost rolling 24 h | yes |

- Deadlines pause in every state except `running`/`stalled` because active time accrues only there (P49).
- **Gap detection** each tick: `dw` = wall delta, `dm` = monotonic delta. `|dw − dm| > 30 s` (suspend: monotonic
  pauses on Linux and macOS; or an NTP step), or `dm > tick + 30 s` (event-loop stall) → `int.gap`.
- On `int.gap`: reset `last_event_at` and open-tool/span start times to now; no R2/R4/R6/R0 for one idle window;
  active time adds only `dm`. Due `wake_me` timers fire once each, coalesced per thread into one dispatch. Wait
  expiries and reminders that came due during the gap move to `now + 5 min` instead of firing.

## 7. Cost cap (D7)

- **Accounting:** one `usage` row per `rpc.turn_end` (tokens, $, child, run_gen, wall ts), coordinator included.
  Retries are runs and count. Source per S14.
- **Admission (D7, Fable FB4):** `admit` takes the slot (thread only) in **one transaction** guarded by
  `used_24h < project_cap` and, for a thread, `thread_used < thread_cap`, in dollars and, where set, in tokens
  (`cost.project_token_cap`, `cost.thread_token_cap`). There are no reservations and no top-ups.
- **Per-turn check:** after each `usage` insert (every `rpc.turn_end`) the actor re-reads the same guards; a failing
  guard fires R7. In-flight overshoot ≤ one turn per running child (stated limit; M8 acceptance test with two children
  at the cap).
- **Unpriced models:** a mapped model with no price in pi's table reports $0, so `pp init` requires the token caps
  when any mapped model has no price; `pp doctor` warns that dollars are notional under a subscription login.
- **Defaults:** project $20 / rolling 24 h; thread $5 cumulative over the thread's life (D7 "per thread run" read as per
  thread, see §10); token caps unset unless required; operator reserve $1 / 24 h outside the cap; warning at 80 %.
- **`capped` mode** at 100 %: post + push once; no thread admission (running runs end at their next failed `turn_end`
  check, successor `wait:ready(capped)`, not counted); coordinator dispatch only for `origin=operator` events from the
  reserve. Exit when `used_24h < 95 %` or the operator raises the cap (`pp config set`); post on exit.

## 8. Requirements on the store (for design/02-store.md)

1. **T-admit:** thread state, `thread_runs` row (`launching`, new run_gen), slot: one tx, guarded by the cost check (§7).
2. **T-spawn:** the identity returned by `ChildHost.spawn` (local: `(pgid, leader pid, start time, boot_id)`)
   committed after spawn, before `dispatch`; bash pgids appended as the override reports them (`shell_start`, 03 §2.1).
3. **T-dispatch:** `delivered_at` + the run's delivered ids + `run_state=dispatching`, committed before the stdin write.
4. **T-report:** `operations` row (02 §2) + `report_accepted` + checkpoint (`reports` row). **T-run-end:** next state, obligations, digest
   hint, `run_state`, audit. **T-reap:** `ended` + slot release, only after reap is confirmed.
5. **T-satisfy:** obligation `open → satisfied` + inbox event (+ `waiting_* → ready`). **T-decision:** CAS on card
   status (answer / late coordinator answer) + thread transition + operator ack (`messages` + push `outbox`).
6. `pending_action` per child is a persisted CAS column; at startup a non-empty one means "step 4, then successor".
7. Every event/action write carries a run_gen predicate; a 0-row update is a fenced no-op, audited.
8. Persisted: `threads.active_ms` (each tick), coordinator failure rows, `auto_answered_at`, operator posts (`messages`) and push `outbox`
   (`sent_at`, retries), per-run delivered-id set (acks are checked against it). `usage` insert is atomic with
   the guard read (§7).

## 9. Resolved issues (themes A, B, I, J)

| P-ID | Resolution |
|---|---|
| P1 | §1.3–§1.4: `working`/`unknown` removed; every report kind and miss maps to O1–O7; FS-6 invariant §1.2 |
| P2 | §1.4 derivation, §1.5 wait identities, `E_NO_OBLIGATION`, one event per thread run (O4) |
| P3 | `ready`, `closed` added; expiry of every state §1.1; `queued` expiry cut per D2 (summary reminder instead); D11 via T1 `follows` |
| P4 | D10 in T22/T23/O3/§1.5 (blocking iff the card names a thread; no expiry); CAS resolution; late answers |
| P5 | §1.6: D9 extension, T29 `E_OVER_LIMIT`, re-brief = `thread_send`, expiry from first entry |
| P6 | `stalled` = action holds the child on every rung; mapped to `working` (§1.1) |
| P7 | §3.4 actor + `pending_action` + run_gen; §3.5 ABORT-OWNER; attach input as inbox event |
| P8 | R0, R6, R8 rungs; `launching`/`dispatching`; `rpc.prompt_failed` T5/T6; project fault §2.3 |
| P9 | §2.1 coordinator column: one recovery path (kill + rotate + redeliver unacked), no steer; one in-place re-prompt for a first run-end miss (K4b) |
| P10 | §3.6 counted vs free vs projectd-caused; reset on valid report; `failed` revive by operator only |
| P11 | `open_tools` map by `toolCallId`, oldest non-exempt governs (§3.1) |
| P12 | §3.5 per-step deadlines, SIGKILL fallback |
| P13 | Coordinator never steered; checkpoint steer leftover folded (§4 rule 4) |
| P14 | "Idle" defined precisely, numbers in §3.2; gap 30 s §6; grace = one idle window; job timeout moot (`job_start` cut, D2) |
| P39 | §5.2: operator events need `reply`/`decision_request`; suppression cut (D1) |
| P40 | §2.2 one counter, entry/exit, backoff, templates, backlog |
| P41 | §5.3 hints in digest; `thread_*` take `event_ids`; priority K3; operator-only miss notice K6 |
| P42 | §5.3 immediate flush triggers; expiry from delivery; `waiting_operator` trigger dropped; "catch-up summary" |
| P43 | §5 persisted operator posts (DB-only CLI, push outbox with retry); §5.1 table; documented gaps (G3 rewording goes into prd rev 3) |
| P44 | Deferred with presence (D2): one 5 min digest window; no present/away band in v1 |
| P45 | Coordinator `wake_me` = `origin=timer` event, run ends with `no_reply_needed`; `thread_send(…, ticket_id?)` §1.5 |
| P46 | Backoff floors `in` (5, 10, 20, 40 min per thread, Fable FB15), 4th consecutive wake → T16; no target-state detection (D1) |
| P47 | §7 |
| P48 | §6 gap detection by wall vs monotonic delta |
| P49 | §6 clock table, persisted active time, coalescing |

25 P-IDs: 24 resolved, 1 deferred (P44, with presence per D2). P3's `queued` expiry and P14's job-timeout clause are
cut per D2.
Fault suite mapping: FS-1 §3.5, FS-2 §3.4, FS-5 §1.5, FS-6 O7/§1.2, FS-8 §2.2, FS-9 §6, FS-10 §3.6/T12; FS-3/4/7 in
02-store.

## 10. Decisions made here (accepted as D15–D22 in 00-decisions.md)

(1) `report` kinds are `waiting | done | failed | checkpoint`; `checkpoint` doubles as "still working, continue".
(2) Coordinator recovery: every failure rotates; a first run-end miss gets one in-place re-prompt (K4b, D16 as amended).
(3) Only `reply` and `decision_request` ack an `origin=operator` event (D17 as amended). (4) D7's "$5 per thread run"
is read as cumulative per thread; no reservations (D7 as amended).
(5) Start window 2 min (spawn → `agent_start`), down from 5/10 min; base idle 10 min × thinking factor.
(6) `provider_down` is a project fault when ≥ 2 children fail without progress in 10 min, or one child has two
consecutive provider-error stops without progress (D20 as amended). (7) A terminal tool must be
alone in its batch (siblings blocked), for both roles. (8) While `degraded`, `waiting_coordinator` entries become
operator cards at once.

## 11. Open items needing a spike probe

- S3: batch read from `message_end` before preflight; hook blocks siblings and post-terminal calls (§4).
- S2, S6: `clear_queue`/`abort` timing; `agent_settled(aborted)` always emitted; appended nudge message (§3.5, §4).
- S4: concurrent tools tracked by `toolCallId` (§3.1). S5: `prompt_failed` classes by error text (T5/T6).
- S7: bash clamp fires before the per-tool limit. S8, S17: SIGTERM-first + registered bash pgids, identity reap.
- S9: resume fidelity and completed-call list. S13: coordinator overflow → rotate (K5). S14: `turn_end` usage as
  cost source, tokens and $ (§7). S18: start-window default vs real spawn → `agent_start` latency.
- **S20:** span event names for auto-retry/compaction, and whether hidden thinking emits events
  (sets the idle factors in §3.2; D19).
- The merged probe list (S1–S22 with sub-IDs, owner doc per probe) is in `design/05-reconciliation.md` §4.

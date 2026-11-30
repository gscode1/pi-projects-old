# Design 01: runtime state machines, watchdog, comms, clocks, cost (normative)

Status: rev 3 design, 2026-11-29. Binding inputs: `design/00-decisions.md` (D1–D81; D23 pending; Fable rulings folded in as rev 3.1, issue-hunt choices D60-D81 as rev 3.2; reconciled in
`design/05-reconciliation.md`). Process and workspace effects go through the D24 seams `ChildHost` (owned by
`design/03-process-security.md` §4.0) and `WorkspaceProvider` (owned by `design/02-store.md` §5). Supersedes prd.md rev 2 §3.3,
§3.6 (suppression, flush), §3.7 (resolution vs thread), §3.9 (wake backoff), §6.1–§6.6 and C1 where they conflict.
This file **owns** every state enum and event name below; `design/02-store.md` owns tables, DDL and crash recovery.
"MUST" items are testable; each section names the fault-suite case (06 §2.2, "FS-n") that checks it.

## 0. Glossary

| Term | Meaning |
|---|---|
| **child** | One pi 1.7.0 RPC process (coordinator or thread), spawned via `ChildHost.spawn` as a group leader; it has an RPC stream and an agent stream (D5, D24; the local host carries the agent stream on fd 3). One child = one `thread_runs` row (02's "child run") |
| **run** | One pi prompt from `dispatch` to `rpc.agent_settled` (pi's meaning) = one `dispatches` row in 02. A child may host several runs in sequence |
| **ChildHost** | D24 seam for every process effect: `spawn` → {rpc stream, agent stream, identity}, `signal`, `killTree`, `reap`, `isAlive(identity)`. v1 has one local implementation (03 §4.0) |
| **WorkspaceProvider** | D24 seam for every workspace effect: `inspect`, `prepare`, `collect` (= `snapshot`, then `push` by projectd, D34, D100), `cleanup`, `probe`. v1: worktree/shared/none (02 §5) |
| **run_gen** | Per-thread (and per-coordinator) integer, incremented by every `dispatch`. Fences every event and action (§3.4) |
| **slot** | A `max_running` unit (default 10, D276). Held by a thread while it has a `thread_runs` row with `run_state ≠ ended` |
| **obligation** | A durable wait item owned by a thread: `ticket` (from `ask_coordinator`), `timer` (from `wake_me`), `decision` (blocking card for the thread). Status `open → satisfied → delivered`, or `expired`/`cancelled` |
| **inbox event** | An `events` row (02 §1.1) addressed to a child; kinds, origin, trust and priority in §5.4 (D75). Every prompt to any child is built from inbox events with ids. "Outbox" means only push-channel rows (02 §1.3) |
| **terminal tool** | Thread: `report`. Coordinator: `reply`, `no_reply_needed`. Returns `terminate: true` |
| **ack** | Coordinator: a tool's `event_ids` argument, accepted only for ids delivered in the current run; an `origin=operator` id only by `reply` (D17, D287, §4). Thread: an accepted `report` acks every event delivered in its dispatch (D61) |
| **digest** | The one coordinator event that batches thread hints. Not operator-facing. The operator-facing batch is the **catch-up summary** |
| **hint** | A projectd note to the coordinator about a thread (report, state change, ladder step, proposal). An `events` row with `kind='hint'` that is delivered only as a digest member (§5.4, D75) |
| **card** | A decision row rendered for the operator. Blocking for its thread when it names a `thread_id`, else non-blocking (D10); `origin` = coordinator or projectd |
| **action** | A projectd operation on a child run by that child's actor (§3.4): `admit`, `spawn`, `dispatch`, `stop_run`, `kill`, `reap`, `checkpoint_steer` |
| **project fault** | A project-wide start blocker (auth, model, binary/config, provider down). Pauses dispatch; consumes no thread budgets |
| **active time** | Accumulated monotonic time a thread spends in `running` or `stalled`; persisted; drives deadlines |
| **operator post** | A `messages(dir='out')` row projectd itself writes (the CLI pulls it, DB-only, D26) plus, for push channels, an `outbox` row retried per 02 §1.3 |

Events: `rpc.*` the child's streams (RPC stdout; `rpc.hello` and `rpc.ready` arrive on the agent stream; `rpc.exit`
comes from `ChildHost`); `tool.*` role tools on the agent stream; `cmd.*` coordinator tools; `op.*` operator socket;
`tm.*` wall timers; `wd.*` rungs; `int.*` internal.

- `rpc.hello` (package handshake on the agent stream: protocol, package and pi versions, build; projectd answers
  `welcome`) and `rpc.ready` (sent after registration: active tools and tool sources, D60, 04 §2); `rpc.prompt_ok` /
  `rpc.prompt_failed(err)` (pi preflight failure, no `agent_start` follows, A5); `rpc.agent_start`;
  `rpc.agent_settled(aborted)` (true run end; `agent_end` ignored); `rpc.tool_start(id,name)` / `rpc.tool_end(id)`
  keyed by `toolCallId`; `rpc.span_start(kind ∈ retry, compaction)` / `rpc.span_end`; `rpc.turn_end(usage)`;
  `rpc.exit` (`ChildHost` reports the leader exited or the group gone; the local host also raises it on agent-stream
  EOF, 03 §3.1).
- `tool.report(kind ∈ waiting, done, failed, checkpoint)` (`working`/`unknown` do not exist); `tool.ask_coordinator`
  and `tool.wake_me` create a `ticket` / `timer` obligation and return its id at once.
- `cmd.thread_start/send/restart/cancel/close`, `cmd.reply(kind=question)` (restarts the named threads' wait
  expiry, once per ticket, §1.5, D287); `op.message`, `op.attach_input`, `op.decision_answer`,
  `op.thread_cancel/close/restart`.
- `tm.wake_due`, `tm.wait_expiry`, `tm.reminder`, `tm.retention`, `tm.coord_idle`; `wd.R0`…`wd.R8` (§3.3); `int.slot_free`,
  `int.reaped`, `int.action_done(successor)`, `int.gap`, `int.fault_set/clear`, `int.capped_set/clear`,
  `int.workspace_ready` / `int.workspace_failed` (projectd's `worktree_create` operation, D68).

## 1. Thread lifecycle

### 1.1 States (11)

| State | Process | Slot | Exit / timeout |
|---|---|---|---|
| `queued` | no | no | New thread, never ran. Leaves on admission. No expiry (D2); listed in the catch-up summary after 1 h |
| `ready` | no | no | Resumable, needs a slot. Leaves on admission, **before** any `queued` (FIFO by `ready_at`). Same reminder |
| `running` | yes | yes | Has a `run_state` (§1.2). Bounded by the ladder and the deadline (§3) |
| `stalled` | yes or dying | yes | A ladder/cancel action holds the child (P6); shown as `working`. Bounded by per-step action deadlines (§3.5) |
| `waiting_timer` | no | no | Leaves on `tm.wake_due` (timer ≤ 24 h) or any waking inbox event |
| `waiting_coordinator` | no | no | Leaves on a coordinator answer; `tm.wait_expiry` 30 min after **delivery** to the coordinator (after entry while `capped` or under a project fault, D72) → `waiting_operator` |
| `waiting_operator` | no | no | **Waits for the operator, with reminders** at 1 h, 4 h, 24 h, then daily in the catch-up summary. Cards never expire (D10). Causes include `provider_error` (D64) |
| `done` | no | no | Terminal outcome (D11). Exit only `close` (operator, or `tm.retention` after `workspace.retention_days`, T27) |
| `failed` | no | no | Terminal outcome. Exit: operator restart card or `close` (as `done`) |
| `cancelled` | no | no | Terminal. Exit only `close` (as `done`) |
| `closed` | no | no | Archival: worktree removed, branch kept. Final |

### 1.2 Run states (`thread_runs.run_state`, also used by the coordinator)

`launching` (spawned, awaiting `rpc.hello` and `rpc.ready`) → `dispatching` (prompt sent, awaiting `rpc.prompt_ok` + `rpc.agent_start`)
→ `streaming` → `settled` (run-end check in progress) → either `dispatching` again (same child, next run) or `ending`
(TERM/KILL sent, awaiting reap) → `ended` (reap confirmed; slot released in the same commit).
Invariant (MUST, FS-6): no thread is `running` with `run_state=settled` for longer than one tick + 5 s.

### 1.3 Transition table

Owner: **pd** = projectd code, **co** = coordinator command, **op** = operator, **wd** = watchdog action.
"kill" always means `stop_run(successor)` with the process-exit steps (§3.5); the thread state commits immediately,
the slot is released only by `int.reaped`.

| # | From | Event | Guard | Action | To | Owner |
|---|---|---|---|---|---|---|
| T1 | — | `cmd.thread_start(…, follows?)` | type and model allowed; fewer than `threads.starts_per_24h` starts in the rolling 24 h (when set; default `none` skips the guard, D276) (else `E_OVER_LIMIT` + one operator post per window, D52); `follows` (D11) is `done`/`failed` | insert thread + brief inbox event (its payload also carries the outcomes and, with `follows`, the parent's brief, last report and state of record for the pinned `brief`/`parent-thread` sections, D300/D301) + `workspaces` row (`none`: `active`; `worktree`: `creating`, and projectd starts its own `worktree_create` operation, D68, 02 §5; `follows` → branch from that thread's branch tip; a dirty base never refuses: result `base_dirty: true` + count, read before the transaction, D27); the tool returns at once | `queued` | co |
| T2 | `queued`/`ready` | `int.slot_free` / tick | slot free; no project fault; mode ≠ `capped`; FIFO head (`ready` first) among threads with `ready_at ≤ now` (D64); a `worktree` workspace is `active` (else stays `queued(workspace_creating)`, D68); a `shared` workspace takes its lease here (busy → stays `queued(workspace_busy)`, 02 §5) | `admit` (slot + cost guard, one tx, §7); `ChildHost.spawn` | `running/launching` | pd |
| T3 | `running/launching` | `rpc.ready` (after `rpc.hello` passed) | tool set == expected for role/type; bash override present (03 §1.6) | `dispatch` next prompt (coalesced inbox) | `running/dispatching` | pd |
| T4 | `running/launching` | `rpc.hello` or `rpc.ready` mismatch, spawn ENOENT/EACCES | — | kill; `int.fault_set(config)` | `ready` (no budget used) | pd |
| T5 | `running/dispatching` | `rpc.prompt_failed` | class `auth`, `model`, `extension`, `config` (spike S5: pi 1.7.0 yields only `auth` by text, "No API key found for the selected model", also for an unknown model with no other provider; an unknown model with another provider available is caught at launch by 03 §1.6 check 5; a throwing extension factory makes pi exit during startup, T4; a throwing handler only emits `extension_error`, audited) | kill; `int.fault_set(class)` | `ready` (no budget used) | pd |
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
| T18 | `waiting_coordinator` | `tm.wait_expiry` (`threads.wait_expires_at`, D76) | still waiting for this cause; no open card linked to the ticket (D65) | projectd card (blocking): thread's `ask` options + "cancel thread", or for other causes "resume / re-brief by text / cancel" (options §1.6) | `waiting_operator` | pd |
| T19 | `waiting_operator` | `op.decision_answer` (from `pp decide`, §1.5) | CAS card `open → resolved` | linked tickets → `satisfied` (D65); answer → inbox (`decision_answer`, one event); digest hint "card D answered: option X"; operator ack posted; a projectd card applies its option's action (§1.6, D66) | `ready`, or the option's state (cancel → T24) | op |
| T20 | `waiting_operator` | late `cmd.thread_send(ticket_id)` for a projectd card | card still open | resolve card "answered by coordinator"; operator post "no longer needed" | `ready` | co |
| T21 | `waiting_timer`/`waiting_coordinator` | waking inbox event: `cmd.thread_send`, `op.attach_input` | — | event → inbox | `ready` | co/op |
| T21b | `queued`/`ready`/`running`/`stalled` | `cmd.thread_send`, `op.attach_input` | — | event → inbox (`queued`); delivered at the next dispatch (O4 when running) (D71) | unchanged | co/op |
| T24 | any non-terminal | `cmd.thread_cancel` / `op.thread_cancel` / cancel option of a projectd card | — | if process: `stop_run(cancel)`, which CAS-replaces any pending successor (D71); obligations and cards → `cancelled`; `worktree_snapshot` op `pending` in this transaction, `WorkspaceProvider.collect` (snapshot only, no push) after `int.reaped` (D67) | `cancelled` | co/op |
| T25 | `failed` | `cmd.thread_restart` | — | projectd card "restart X? cause" (blocking, operator-only) | `failed` | co |
| T26 | `failed` | restart card answered yes / `op.thread_restart` | — | reset `restarts_used`, `free_resumes` | `ready` | op |
| T27 | `done`/`failed`/`cancelled` | `op.thread_close` (`pp thread close`) / `tm.retention` (`workspace.retention_days` after the terminal state) | no running child | `WorkspaceProvider.cleanup`: remove worktree, keep branch `pp/<id>-<slug>` (D291: the coordinator has no close tool) | `closed` | op/pd |
| T28 | `done`/`failed`/`cancelled`/`closed` | `cmd.thread_send` | — | reject `E_STATE` "use thread_start(follows=…)" (D11) | unchanged | co |
| T29 | `waiting_operator` (cause `deadline` or `thread_cost`) | `cmd.thread_send` | — | reject `E_OVER_LIMIT` with cause (P5); only the card resolves it | unchanged | co |
| T30 | `queued(workspace_creating)` | `int.workspace_failed` (`git worktree add` failed, D68) | — | brief → `superseded`; operator post "t<n> could not start: worktree: error"; hint (flush); a later restart (T26) starts the `worktree_create` operation again | `failed` | pd |
| T31 | `queued(workspace_creating)` | `int.workspace_ready` | — | workspace `active` | `queued` | pd |

T22 and T23 (a coordinator `decision_request` blocking a thread) are retired with coordinator cards (D287).

Inbox events for `waiting_operator` threads are held and delivered with the decision answer. A `tm.wake_due` for a
thread in `waiting_coordinator`/`waiting_operator` only marks the timer `satisfied` (delivered on the next dispatch).
`rpc.agent_settled(aborted=true)` and `rpc.exit` while an action holds the child are consumed by that action (§3.5).

### 1.4 Run-end outcomes (applied on `rpc.agent_settled` by T9, or by T14)

Derivation order is fixed. `report(waiting)` is accepted only if the thread has ≥ 1 obligation that is `open` or
`satisfied`; otherwise the tool returns `E_NO_OBLIGATION` in-run so the model can fix it. An accepted report acks
every event delivered in its dispatch (`deliveries.outcome='acked'`, `events.ack_op_id` = the report op, D61), in the
T-run-end transaction. Before O1-O7, a run that ended on a provider/transport error stop (last `message_end`) **and has no accepted report** is classified as such and goes to §3.6. A run with an accepted report takes its outcome O1-O6 (T14 for a terminal report). For the coordinator, acks accepted before the error stand; K8 returns only the unacked events (D64).

| # | Run result | Next |
|---|---|---|
| O1 | `report(done)` | open obligations → `cancelled` (hint); inbox events not yet delivered → `superseded` + hint, and an operator post for an `operator_attached` one (D71); kill; `done` with the `worktree_snapshot` op `pending` in the same transaction (D67); after `int.reaped`, `WorkspaceProvider.collect` (snapshot, then one read-only `ls-remote` of the branch, D274; projectd pushes only on `pp deliver`, D39, D280, 02 §5); flush digest |
| O2 | `report(failed)` | same, but `collect` snapshots only (no push); `failed`; projectd posts "t<n> failed: summary" to the operator (D73); flush digest |
| O3 | `report(checkpoint)` or `report(waiting)`, and an open **blocking decision** | kill; `waiting_operator` (other satisfied events held) |
| O4 | `report(checkpoint)`, or `report(waiting)` with a `satisfied` obligation or a pending inbox event | `dispatch` next run in the same child, all satisfied/inbox events coalesced into one prompt ("one event per thread run"); `checkpoint` alone dispatches "continue from your checkpoint". Exception: the 3rd consecutive `checkpoint` run with no built-in tool call and no inbox event → kill; `waiting_coordinator(no_progress)`; flush digest (D1, a count; "built-in" excludes role tools, D122) |
| O5 | `report(waiting)`, open ticket (none satisfied) | kill; `waiting_coordinator(ask)`; flush digest. Precedence: decision > ticket > timer |
| O6 | `report(waiting)`, only open timers | kill; `waiting_timer` (earliest due timer governs) |
| O7 | no accepted report (also invalid args, or every report rejected) | (provider/transport error stops were classified before O1, §3.6.) Miss 1: `dispatch` contract re-prompt redelivering the run's events in `nudge` mode, same scope (not counted); miss 2 consecutive: kill; `waiting_coordinator(no_report)`; the unacked events go back to `queued` and are coalesced into the next dispatch. Each miss adds 1 to `attempts` of the events it delivered (D61; thread events: +1 per miss of the dispatch that delivered them) |

A valid report (O1–O6) resets the miss counter (`threads.report_miss_streak`, D76), `restarts_used` and
`free_resumes` (§3.6). `checkpoint` loops are bounded by the no-progress count (O4), the deadline and the thread cost
cap; no progress heuristic exists (D1).

### 1.5 Wait identities and decisions

- `ask_coordinator` returns `ticket_id`; `wake_me` returns `timer_id`. The coordinator answers with
  `thread_send(thread_id, text, ticket_id?)` (P45). A `ticket_id` that is not an open ticket of that thread →
  `E_NO_TICKET`, unless it matches a ticket escalated to a still-open projectd card (T20).
- A `wake_me` whose target matches an open timer of the same owner re-arms that timer (new `fire_at`, same
  `timer_id`, the backoff floor still applies) and returns `replaced: true` (D76). The floor for a thread's `wake_me` is
  `waits.wake_backoff[n]`, with `n` its wakes so far (last step once past the end); `floored` says `in` was raised to it. The
  coordinator has no floor (D216).
- **Tickets and cards (D65, D287).** Cards are projectd's only: the coordinator has no card tool. To ask the operator
  about a ticket it uses `reply(kind=question)` naming the thread in `refs.thread_ids`, and relays the operator's
  answer with `thread_send(ticket_id)` (T17, or T20 if the T18 card came first). That question restarts the thread's
  wait expiry at now + `waits.coordinator_expiry` (never earlier than it was) once per open ticket
  (`tickets.asked_msg_id`), so the T18 card does not follow the chat question within minutes but still comes if
  nobody answers. A T18 card links every open ticket of its thread (`tickets.decision_id`); while a linked card is
  open, T18 does not fire again. T19 marks the linked tickets `satisfied` with the answer (one inbox event) and adds
  a digest hint, so the coordinator learns that the card was answered.
- An answer or timer that lands while the thread is `running`/`stalled` marks the obligation `satisfied` in the same
  transaction as the inbox event; O4 re-prompts at once (FS-5). It is `delivered` once a run that received the event ends with an
  accepted report (D123).
- Decisions (D10, D287): every card is projectd's (T13, T18, T25, deadline, thread cost) and a blocking obligation
  of its thread; only the operator answers it (`pp decide`, `/pp-decide`). The only non-operator resolution is T20
  (late ticket answer to a T18 card). Cards never expire. Answer routes resolve through one CAS on the card; the
  loser gets "answered at T" (P4). Coordinator cards left open by a store from before D287 stay answerable by
  `pp decide`: one with a thread is still applied at run end by O3; one without a thread blocks nothing and its
  answer reaches the coordinator as a `decision_answer` event. The operator answers a card with
  `pp decide <thread> <option>` (the thread's sole open card) or `pp decide <option>` (the sole open card); the card
  id is needed only when that is ambiguous (D288).
- Several cards per thread are allowed; each is its own obligation; T19 makes the thread `ready` only when its last
  blocking card is answered (D120). Option actions and answer results: D119-D121. A cancelled thread cancels its
  cards; a late answer gets "thread cancelled at T".

### 1.6 Deadline and caps (D9)

- Deadline = active time (§6). At `deadline − checkpoint_lead` the watchdog sends **one** `checkpoint_steer` per
  deadline period ("finish the current tool, end the run with `report(checkpoint)`, start no new work"); the period is
  `threads.extensions`, recorded in `threads.steer_sent_period` when the steer is sent (D76).
- At the deadline (`wd.R8`): if the automatic extension is unused, `deadline_ms += 50 %` of the type deadline (2 h readonly, 4 h code with the D277 defaults) **in
  place**: no action, no abort, audited, operator-visible in the catch-up summary; a new steer period starts (D66).
  Otherwise successor `wait:waiting_operator(deadline)` with a projectd card "extend by 50 % / cancel"
  (operator-only; the coordinator gets a hint, T29 applies).
- The checkpoint lead, the span limit and the per-tool limit measure single steps, not the whole job, so D277 left
  them as they were. The two coordinator run caps (`run_deadline`, `turns`) are the only runaway bound on the
  coordinator once D275 and D276 remove the cost cap and the start budget (D279); `coordinator.degraded_window` must
  exceed twice `run_deadline` (04 §6), or two run-deadline failures could never land inside it.
- **A long bash command and R8c (D278).** pi delivers nothing to the model while a tool is open, so the checkpoint steer cannot reach it during a long command: a multi-hour command meets R8 directly (the automatic extension, then the `deadline` card), and the time counts as active.
- Threads have no turn cap (D1, Fable FB15); runs are bounded by the deadline, the cost caps and the no-progress
  count (O4). Thread cost or token cap (`wd.R7`) → `wait:waiting_operator(thread_cost)` card "raise by $N / cancel".
  Expiry for any cause is measured from the **first** entry for that cause (P5).
- **projectd card options (D66).** T19 applies the chosen option of a projectd card:

| Card (cause) | Option | Action |
|---|---|---|
| T18 `ask` | one of the ticket's options | answer → inbox as the ticket answer (ticket `satisfied`) → `ready` |
| T18 other causes (`no_report`, `no_progress`, `wait_escalation`) | resume / re-brief / cancel | resume → `ready` with a `notice` event "operator: resume"; re-brief → the answer's `text` (`decision.answer{text}`, `pp decide --text`) as an inbox event → `ready`; cancel → T24 |
| `deadline` | extend / cancel | `deadline_ms += 50 %` of the type deadline, `extensions + 1` → `ready`; cancel → T24 |
| `provider_error` | resume / restart / cancel | resume → `ready` with `provider_error_streak` reset; restart → T26; cancel → T24 |
| `thread_cost` | raise / cancel | `threads.cap_raises + 1` (effective thread $ and token caps × (1 + `cap_raises`)) → `ready`; cancel → T24 |
| T25 restart | yes / no | yes → T26; no → stays `failed` |

## 2. Coordinator lifecycle

### 2.1 States

Process state: `down → launching → idle ⇄ (dispatching → streaming → settled) → idle`; `stopping` while an action
holds it; `backoff` between recovery attempts. Project mode (orthogonal): `normal | degraded`, and `capped` (§7).
The coordinator is **never steered** (P13).

| # | From | Event | Guard | Action | To |
|---|---|---|---|---|---|
| K1 | `down` | a coordinator inbox event is deliverable | mode allows (§2.3) | spawn with handoff (instructions, memory, last 20 messages, open threads/cards, unacked ids "will be delivered next"); after an idle stop (K7) instead respawn with `--session <same file>`, no handoff, no rotation | `launching` |
| K2 | `launching` | `rpc.hello` ok, then `rpc.ready` ok (03 §1.6) | — | — | `idle` |
| K3 | `idle` | deliverable event (`available_at ≤ now`) | priority (§5.4): operator > decision answers/card events > timers/notices > digest | `dispatch`: every queued `origin=operator` event (≤ 50) together, else one event (D62); after any K6 failure, and in `backoff`, each redelivery carries one event (the oldest of the highest priority) until one coordinator run passes the run-end check; then K3 coalesces again | `dispatching` |
| K4 | `settled` | run-end check passes (§4) | context < 80 % (`get_session_stats.contextUsage`, D224) | — | `idle` |
| K4b | `settled` | run-end check fails (unacked ids remain), process live, no action holds it, not a provider/transport error stop (K8) | first consecutive miss | in-place re-prompt (nudge-mode redelivery of the unacked ids, listing them); not counted as a failure (D16) | `dispatching` |
| K5 | `settled` | check passes, context ≥ 80 % or overflow error | — | rotate: kill, `down`, K1 (not a failure) | `down` |
| K6 | any | **coordinator failure**: second consecutive run-end miss (after K4b), `rpc.exit`, `rpc.prompt_failed` (non-fault class), `wd.R0/R2/R4/R6/R8`, R7 turn cap; never a provider/transport error stop (K8) | — | `stop_run(recover)`: kill; record failure; operator post once per event (`events.retry_notice_at`, D63) if an unacked id has `origin=operator` ("Your message (T) did not get an answer; retrying") | `down` (normal) or `backoff` (degraded) |
| K7 | `idle` | `tm.coord_idle`: no deliverable event for `coordinator.idle_stop` (30 min) | — | clean stop (stdin close, 03 §4.2), remember the session file in `project.coord_idle_session_file`; not a failure (D8, D226) | `down(idle)`: `down` with the file set |
| K8 | `settled` | run ended on a provider/transport error stop (last `message_end`, D64) | — | unacked events back to `queued` without `attempts + 1`, `available_at` = now + the free-resume wait (§3.6); `project.coord_provider_error_streak + 1` if the run made no progress (second consecutive → `provider_down`, §2.3), else reset; not a miss and not a failure | `idle` |
| K9 | `streaming` | `wd.R7` project cap at a `turn_end` and no delivered `origin=operator` event (D72) | — | `stop_run` in place (abort after the current turn); events back to `queued`, not counted; not a failure | `idle` |

**Recovery rule (one path):** every coordinator failure = kill + rotate + redeliver **only the unacked** ids of the
failed run. The only in-place continuation is the K4b re-prompt after a first run-end miss (D16, Fable FB2). projectd
itself stays up after an on-demand start; only the coordinator child is stopped when idle (K7).

### 2.2 Failure counter and degraded mode (P40)

- One counter: coordinator failures (K6) with wall timestamps; K4b re-prompts and K7 idle stops are not failures. **Entry:** ≥ 2 failures within 10 min → `degraded`.
  On entry: operator post + push "Coordinator down since T; N threads running; `pp status`".
- **While degraded:** retries with backoff 1, 2, 5, 10, 10 … min; each retry is a K1 rotation delivering one event,
  the oldest of the highest priority (D62), so a poison message reaches `dead` (D61) without blocking the rest. On
  entry projectd template-answers every unacked operator event that has no `auto_answered_at` yet, and every new
  `op.message` afterwards (persisted reply, event stays unacked, marked `auto_answered_at`; D63). projectd forwards thread `done`/`failed` and card creations to the
  operator in fixed templates. `waiting_coordinator` entries become projectd cards at once (no 30 min wait; D22 applies in `degraded` only, D72).
  Running threads continue; `ready` and `queued` threads are still admitted (their work was already delegated).
  Implemented in `mode/degraded.ts` (D229): entry counts only failures since the last passing coordinator run; K6 leaves the coordinator in `backoff` until the step passes; a delivered event that already has a template answer is annotated in its prompt.
- **Exit:** one coordinator run that passes the run-end check (clears the counter; failures also age out after 10 min).
  On exit: operator post "Coordinator back". The backlog is
  delivered in priority order (operator events coalesced per K3, others one per run); operator events carry "auto-answered at T with: …" so the real
  answer is not a duplicate. After exit, thread hints accumulated while degraded go into one digest (while degraded, one-event mode keeps each digest to one member, D87).

### 2.3 Admission while not normal

`degraded`: coordinator retry runs only; threads admitted. `capped`: coordinator only for `origin=operator` events,
from the reserve (§7); no thread admission. Project fault: no dispatch at all except one probe per backoff step (1, 2,
5, 10 min, then every 10 min: the end of an outage is noticed within 10 min). The ladder is project-wide (`mode/fault.ts`, D228): the coordinator's K3 takes a step; when the coordinator has no deliverable event the scheduler admits one `ready` thread as the probe instead (D230). A probe succeeds on a `rpc.turn_end`
with usage or a `message_end` without error; then `int.fault_clear` resets the coordinator backoff and dispatches at
once (D64). In `capped` mode and under a project fault, digests are not dispatched, so `threads.wait_expires_at` is set at entry to `waiting_coordinator` (entry + 30 min) instead of at digest delivery; T18 then creates the projectd card as usual. Entries already waiting when the mode starts get `wait_expires_at` = mode start + 30 min if unset (D72). Threads whose run ends while a fault is set go `ready` with `ready_at` = the next
probe time (slot freed, not counted, D64). A project fault (P8): `auth`/`model`/`config`/`extension` from `rpc.prompt_failed`, `rpc.hello` or `rpc.ready`, or `provider_down`
when provider-error run ends with no progress hit ≥ 2 distinct children within 10 min, **or** one child (thread or
coordinator) has two consecutive provider/transport error stops with no progress between them (D20, Fable FB3). `provider_error_streak` is frozen while a project fault is set (probe failures do not raise it) and is reset only by progress. **Repeat rule (D64):** if `provider_down` was set by one child alone and cleared by a probe on a different child, that child's next no-progress provider/transport error stop does not set the fault again; for the coordinator that stop is a K6 failure (D228). A thread goes `wait:waiting_operator(provider_error)` with a projectd card "t<n> keeps failing on a provider error: <class, status>" (options resume / restart / cancel, §1.6); the coordinator takes K6. Not a counted restart. One operator post on set and on
clear; no thread restart budget is consumed; the probe is a coordinator (or thread, if no coordinator event) dispatch.

## 3. Watchdog (after D1 cuts)

### 3.1 Signals (per child, per run_gen; no progress signal or fingerprint in v1, D1; the 30 s tick only reads and enqueues)

| Signal | Source | Notes |
|---|---|---|
| `run_state` | §1.2 | Rungs branch on it |
| `last_event_at` | any `rpc.*` event | monotonic |
| `open_tools` | map `toolCallId → {name, started_at}` from `rpc.tool_start/end` | Concurrent tools (A4). **Exempt:** every role tool (04 §1.1, D81): projectd runs and bounds them itself (`web_fetch.timeout`, the package request timeout of `welcome.limits`) |
| `shell` (per open `bash` call with an `alive` shell row, D278) | `shell_start`, `shell_output{pgid, bytes}` (package, at most every 15 s, only when changed), and once per tick one `ChildHost.sampleGroups(pgids)` for all shells: the pids of the shell's process group and their summed user+sys CPU (Linux `/proc/*/stat`, macOS one `ps -A -o pid=,pgid=,time=`, the fake table in T1). A failed sample counts as "not quiet" and is logged | In memory per boot (shells never outlive projectd; no DDL). Feeds the stuck detector and the shell's `due_at` (§3.3) |
| `open_span` | `rpc.span_start/end` | retry or compaction |
| `turns`, `usage` | `rpc.turn_end` | per run / per thread / per project |
| `active_ms`, `pgid_alive` | §6; `rpc.exit` or `ChildHost.isAlive(identity)` each tick (local: identity check + `kill(-pgid,0)`; also every `alive` shell row of this boot, storing `child_pgids.last_seen_at`, D70) | deadline; crash |

**pi event → signal mapping (pi 1.7.0, `agent-session.ts:210-250`, `agent/types.ts:528-551`; S20a confirms):**

| pi RPC event | Signal |
|---|---|
| `agent_start` | `rpc.agent_start` |
| `agent_settled{aborted}` (`agent_end` ignored) | `rpc.agent_settled(aborted)` |
| `tool_execution_start` / `tool_execution_end` `{toolCallId}` | `rpc.tool_start` / `rpc.tool_end` |
| `auto_retry_start` / `auto_retry_end` | `rpc.span_start(retry)` / `rpc.span_end` |
| `compaction_start` / `compaction_end` | `rpc.span_start(compaction)` / `rpc.span_end` |
| `turn_end{message.usage}` | `rpc.turn_end(usage)` |
| `message_end` | activity; the last one classifies a provider/transport error stop (§3.6) |
| `summarization_retry_*`, `queue_update`, any other event | activity only (`last_event_at`) |

### 3.2 Limits (config defaults; `pp config show --defaults`)

| Limit | `readonly` | `code` | Coordinator |
|---|---|---|---|
| Start window (spawn → `agent_start`) | 2 min | 2 min | 2 min |
| Idle base (no `rpc.*` event, no non-exempt open tool, no span) | 10 min | 10 min | 3 min |
| Idle factor by thinking level | off/minimal/low/medium ×1, high ×1.5, xhigh ×2 | same | same |
| Per-tool (oldest non-exempt open tool). **`bash` has no default timeout (D278):** a `bash` call with a registered shell is judged by the stuck detector below and by its `due_at` (R2), not by this limit; an explicit `timeout` is capped at `bash.max_timeout` (2 h) | 5 min | 20 min | 2 min |
| Bash stuck detector (D278; `code` threads) | n/a | `bash.stuck_after` 10 min, `bash.stuck_cpu` 3 s | n/a |
| Span (retry/compaction) | 10 min | 10 min | 10 min |
| Deadline (active time, D277) / checkpoint lead | 4 h / 10 min | 8 h / 15 min | 20 min per run (gap-adjusted monotonic, D73; D279) / none |
| Turns per run | none (D1) | none (D1) | 60 (D279) |
| Restart budget (counted) / free resumes between valid reports | 2 / 3 | 2 / 3 | n/a (failure counter, §2.2) |

### 3.3 Rungs (first match wins, in this order)

| Rung | Guard | Thread successor | Coordinator |
|---|---|---|---|
| R1 | `pgid_alive=false` | reap → `resume` (respawn, counted) | K6 |
| R0 | `launching`/`dispatching` past start window, or T6 | kill → `resume` (respawn, counted) | K6 |
| R8 | `active_ms ≥ deadline` | §1.6: extension unused → `deadline_ms` raised in place, no action (D66); else `wait:waiting_operator(deadline)` | run deadline → K6 |
| R8c | `active_ms ≥ deadline − lead`, `streaming`, `steer_sent_period ≠ extensions` (D76) | `checkpoint_steer` only; does not hold the child | — |
| R7 | coordinator turn cap, or a cost/token cap failing at a `turn_end` check (§7) | thread cap → `wait:waiting_operator(thread_cost)`; project cap → `wait:ready(capped)` | turn cap → K6; project cap: run with a delivered operator event continues on the reserve, else K9 (§7, D72); reserve guard fails → K9 |
| R2 | oldest non-exempt open tool > per-tool; **for a `bash` call with a registered shell (D278) instead: the call is still open at `due_at` + 1 min**, i.e. the package did not act on the stop or the timeout | `resume` (counted) | K6 |
| R6 | `open_span` > span limit | `resume` (free if eligible, §3.6) | K6 |
| R4 | `streaming`, idle > base × factor | `resume` (free if eligible) | K6 |

**The bash stuck detector (D278).** Once per tick, for each open `bash` call whose shell row is `alive` and whose call carries no explicit `timeout`, projectd compares the shell's signals over a sliding window of `bash.stuck_after` (default 10 min, 20 samples at the 30 s tick). The shell is **quiet** when the output delta is 0, the process-group pid set is unchanged and the group CPU delta is below `bash.stuck_cpu` (default 3 s, about 0.5 % of a core; a rate, so an idle foreground server or `tail -f` does not reset the clock for ever). Quiet on two consecutive ticks (the package reports bytes at most every 15 s, so late output must not be missed) writes audit `wd.shell_stuck{pgid, quiet_s}` and sends the `shell_stop{pgid, reason: "stuck"}` frame. The package then does its TERM, 2 s, KILL on the group and fails the tool with "stopped by the supervisor: no output, no CPU use and no process change for 10 min. Partial output is above. To wait on purpose use `wake_me`, poll in a loop, or rerun with an explicit `timeout`." The run continues and no restart is counted; ending the tool is the only way to tell the thread, because pi delivers nothing to the model while a tool is open. An explicit `timeout` (seconds) from the model is a declared wait: the detector is off for that call and the package kills at the timeout as before, capped at `bash.max_timeout`; `shell_start` carries `timeout_s` so projectd knows. projectd keeps one `due_at` per shell: `last_activity + stuck_after`, the time the stop was sent, or `start + timeout`. A `bash` call with no registered shell (hung before the gate) keeps the plain wall-clock `per_tool`; `limits.code.per_tool` still bounds every other tool; the 1 min margin is fixed in code. **Not caught:** a busy loop (CPU grows; bound: the thread deadline); `setsid` escapees are not sampled (D4). **Caught on purpose:** silent work outside the group (`ssh host job`, a quiet `docker run`, `kubectl wait`) and `sleep 1800` are stopped at 10 min; a wait belongs in `wake_me`, which does not hold a running slot. The deadline counts bash time as active; R8c's checkpoint steer cannot reach the model during a long command, so a multi-hour command meets R8 directly (extension, then the card), see §1.6. `no_progress_checkpoints` and R4 idle are unaffected.

"R9" (budget exhausted) is the guard of T12, not a rung; `settled` without a report is O7, not a rung.

Implementation (M5-2, D144-D147): `watchdog/rungs.ts` `selectRung` is this table, shared by the thread and coordinator
actors; the tick enqueues, `stopRun` acts. The thread tick also runs R1 as `ChildHost.isAlive`. R7 for a thread is
evaluated at the `turn_end` that tripped the cap. R8's in-place extension and R8c's steer are done in M5-2; M5-4 (D156-D158) adds the extension hint and the
restart-survival test; the `wait` successors R7 and R8 request take their steps in M5-3.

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
- Implementation (M5-1, D136-D138): `actor/` holds the mailbox, the action slot and the fence. `pending_action` is
  `<kind>[:<detail>]`; migration `0002-actor.sql` makes the CAS a store rule, and `commitDispatch` refuses a dispatch
  while an action is pending unless it completes that action. `stopRun(successor)` implements §3.5 for the `resume`,
  `finalize`, `wait` and `cancel` successors (M5-3, D148); `recover` is the coordinator's.

### 3.5 `stop_run(successor)` and the after-abort rule

**Rule ABORT-OWNER (the only rule for what follows an abort):** the action that issues `stop_run` records its
`successor` at issue time in `pending_action`, sets the thread `stalled`, and owns the child until the successor state
commits. Only a cancel may replace a pending successor: it CAS-swaps it for `cancel` and keeps the child; `int.action_done`
re-reads the thread state and drops any successor for a thread that is already terminal (D71). While it owns the child, `rpc.agent_settled(aborted)` and `rpc.exit` are consumed by the action and never
reach the run-end check (§4), the coordinator recovery rule or another rung. Exception: if the aborted run already had
an accepted report, the successor is replaced by `finalize` (T14). One abort → exactly one successor prompt (FS-1).

Steps, each with its own deadline; the fallback for any failed or late step is step 4:

1. Commit `pending_action`, `stalled`, hold deliveries.
2. `clear_queue` (5 s): cleared text is kept and folded into the successor prompt.
3. `abort` (30 s): wait for `rpc.agent_settled(aborted)`.
4. Process exit, when the successor is not an in-place resume or step 3 failed: `ChildHost.killTree` (D38, detail in
   03 §4.2): SIGTERM the pi pid **and, at the same moment, every live shell pgid the override registered** (D6;
   `shell_start` is refused while `pending_action` is set, D70) → 10 s → re-read the `alive` rows, SIGKILL the pi
   pgid and every non-empty shell group (a leaderless group registered by this boot included only when the four proofs of 03 §4.1 hold, else the row ends `exited`/`pgid_reused`, D70) → `ChildHost.reap` confirms by identity tuple (5 s).
   Not confirmed: SIGKILL again each tick; after 60 s the run stays `ending` (slot held), becomes `unkillable` and
   raises an operator post (02 §3). A clean end that needs no process (O1–O3, O5, O6, K5) first closes stdin and waits
   ≤ 10 s (03 §4.2).
5. Commit the successor (`int.action_done`). Slot release happens only with `int.reaped`.

Successors (`pending_action` detail, D148): `resume:<rung>:counted|free` (in place if step 3 settled and the process
lives, else respawn with `--session`), `finalize`, `wait:<state>:<cause>`, `cancel`, `recover` (coordinator). Successor prompts are inbox events; a resume reuses the event
id of the interrupted run and lists completed tool calls since the checkpoint. The list comes from projectd's own
RPC log (`rpc.tool_end` ids after the accepted checkpoint report), not from the session file: pi emits a tool's events
before it appends the tool result to the session file, so after a kill the file can lag the RPC stream by one call
(spike S9: the session-file list was right 7/10 on Linux and 6/10 on macOS; this is the S9 fallback). The session file is used only for the `--session` resume itself (no
corruption in 20/20 kills). A call killed mid-execution has no tool result in the resumed session; the resume prompt
names it as interrupted.

### 3.6 Restart budget (P10)

- **Counted** (`restarts_used += 1`): resumes after R0, R1, R2, and after R4/R6 when not free.
- **Free:** R4/R6 when the run made progress since its dispatch (≥ 1 `rpc.tool_end` or assistant text), up to
  `free_resumes` (3) between valid reports; beyond that they are counted. Free resumes wait 30 s, 2 min, 5 min.
- **Provider/transport error stops (D20, D64)** are classified first (last `message_end`, before O1-O7, K4b and K6)
  and are **never counted**: with progress the streak resets, without progress `provider_error_streak + 1`, and a
  second consecutive one sets `provider_down` (§2.3). The resume waits 30 s, 2 min, 5 min by the streak. A run with an accepted report is not classified here (§1.4). The streak is frozen while a fault is set and reset only by progress; the repeat rule of §2.3 sends a child that keeps failing alone to `wait:waiting_operator(provider_error)`.
- **How the budget is applied (M5-3, D149):** a rung may ask for a free resume (R4, R6); projectd makes it free only
  with progress and free budget left, else it records it counted. A wait within one tick is held in place (the child
  stays, `stalled`, until the first tick past the wait); a longer one ends the child cleanly and frees the slot. A
  provider/transport error stop is never held in place (D150); its wait always frees the slot.
- **Waits never hold a slot (D64, FS-6):** a wait ≤ one tick is taken in place; a longer one stops the child (clean
  end) and sets the thread `ready` with `ready_at` = now + wait, so the slot is freed and the resume respawns with
  `--session`. The coordinator waits in `idle` with its events' `available_at` set (K8).
- **Not thread-counted:** projectd-caused resumes (startup reconciliation, `int.gap` grace) and project-fault pauses.
  Unclean projectd starts are counted in `daemon_boots`; 3 within 30 min → `safe` mode + operator post (02 §4 step 3).
- Reset on a valid report (O1–O6). `failed` is only revived by the operator (T25/T26).

## 4. Run-end contract

Checked by projectd on `rpc.agent_settled` (not aborted, not owned by an action). The in-child nudge is help, not
authority.

**Batch rule (pi `terminate` needs every result in the batch to terminate; A2/F4):**
1. A terminal tool MUST be alone in its batch, except that several coordinator terminal tools may share a batch. The
   package reads the batch from the assistant `message_end` before preflight and blocks every non-terminal sibling in
   its `tool_call` hook with the reason `"E_TERMINAL_BATCH: not executed: the terminal call must be last and alone"`
   and sends `run_label{kind: "terminal_reject"}` per blocked sibling; the terminal call itself runs (D21, D81; S3
   verifies). A sibling that pi rejects before the hook (invalid args, unknown tool) does not terminate; rule 2 and
   the settle check cover the extra turn (S3 variants).
2. After a terminal tool is accepted, the hook blocks every later tool call in the run and projectd rejects any role
   tool with `E_STALE_RUN` (built-ins are covered only by the hook).
3. The thread is finalized and the slot released only after settle **and** reap (§1.2).
4. Queued steering would continue a run after a terminating batch: only `checkpoint_steer` exists; on settle after it,
   projectd calls `clear_queue` and folds any leftover into the next prompt (P13).

**Thread:** outcome per §1.4; an accepted report acks every event delivered in the dispatch (D61). **Coordinator:**
let D = ids delivered in the run, A = accepted acks. An id is acked
by the `event_ids` of `reply`, `no_reply_needed` or `thread_send/start/restart/cancel`, with one
rule (D17, Fable FB1, D287): an `origin=operator` id is acked **only** by `reply`; any other tool that
lists it is rejected in-run with `E_NEEDS_REPLY` and acks nothing. Acks for ids ∉ D are rejected in-run
(`E_NOT_DELIVERED`). Pass ⇔ D ⊆ A. Else K4b (first consecutive miss) or K6 (second), for the unacked subset only;
a miss adds 1 to `attempts` only for an event delivered alone (D61). A provider/transport error stop is K8, not a miss.

**Settle rule (D273).** An `operator_message` that led to a `thread_start` in its run is a *request* (`requests`, with its items in `request_items`). Pass additionally needs, at every terminal tool of a coordinator run: every open request has a non-terminal thread, an unanswered question to the operator, or a settling action in the run. Otherwise `reply` and `no_reply_needed` are refused in-run with `E_UNSETTLED` and K4b/K6 follow as usual. Settling actions: `thread_start` (attached; the request stays open); `reply(kind=question)` (every request nothing else covers is marked asked, `requests.asked_msg_id`; it stays open and is covered until the operator's next message, D287); `reply(kind=outcome, refs.thread_ids)` naming a thread of the request and marking every `open` or `not_done` item `done` or `not_done` with a note (all `done`/`dropped` closes the request; a `not_done` item also needs a live thread or an unanswered question). A coordinator card from before D287 (`requests.card_id`) still covers its request while it is open. A run that acked everything without a terminal tool (`thread_cancel`) leaves a projectd `notice` for the next run. K7 cannot idle over a request that fails the rule. An outcome reply carries projectd's state of record per named thread.

**Failed dispatches and `dead` (D43 as defined by D61).** `events.attempts` counts **attributable failed dispatches**. Thread events: +1 for each O7 miss of the dispatch that delivered them. Coordinator events: +1 when a dispatch that delivered the event **alone** ends without acking it, either by a run-end miss (K4b, or the second miss in K6) or by a K6 failure of that run (`rpc.exit`, `wd.R0/R2/R4/R6/R8`, turn cap). Never counted: a dispatch that delivered more than one event; a provider/transport error stop (K8); a cap stop (K9); a stop or launch failure while a project fault is set or that sets one; a projectd restart; `int.gap`; a stop caused by an operator command. Backoff retries and fault probes add nothing. **Digests.** A digest counts as its members: the `digest` row itself never gains `attempts`. While K3 delivers one event per run (after any K6 failure and in `backoff`, D62), a digest carries exactly one member, the oldest queued hint; a queued digest with more members is first `superseded` and its members go back to `queued` (02 §1.2). A dispatch whose only event is a one-member digest delivered that hint alone: a run-end miss or K6 failure adds 1 to the hint's `attempts`, and at `events.dead_after_attempts` the hint becomes `dead` with the operator notice. A digest with several members is a dispatch of more than one event and is never counted (D87). At
`events.dead_after_attempts` (5) the event becomes `dead` with an operator notice in the same transaction; for an
`origin=operator` event that notice is a template reply ("I could not get the coordinator to answer your message
(T): <first 80 chars>; resend it or see `pp status`") that names the message, so G4's visible response holds.

**Delivered-id state in the child.** With every coordinator dispatch projectd sends `evt run_start{run_gen,
delivered: [{event_id, origin}]}` on the agent stream before the stdin prompt write (04 §2), and every ack-taking
tool result carries `unacked: string[]`. So the package knows which delivered ids are still unacked.

**Nudge policy:** one kind only (the memory nudge is cut, D1). `agent_before_settle` appends one `custom_message`
once per run, and only while no terminal tool was accepted (rule 2 would block any answer) and the run did not end
in an error stop (D89): for a thread when
no `report` was accepted ("End the run with report(...)"); for the coordinator when
**unacked delivered ids exist** ("…with reply for operator events X, a visible action for Y").
Aborted runs skip it. projectd's re-prompt (thread O7 miss 1, coordinator K4b) is the second and last chance.
T2 test (FB1): coordinator `thread_start(event_ids=[operator id])` then stop → `E_NEEDS_REPLY`, nudge, `reply`.

## 5. G3 and G4

All operator posts are persisted `messages(dir='out')` rows: the CLI pulls them by cursor, so the commit is the
delivery (D26). Push channels get an `outbox` row in the same transaction, retried 30 s, 2, 10, 30 min, then hourly,
`dead` after 24 h (02 §1.3); ntfy pushes are content-free. Unseen rows and a failing push (≥ 5 failed attempts, i.e.
past the 30 min step; counted in attempts, not wall age, so a suspend does not raise it, D73) are shown in
`pp status` and the shell hook unseen count.
Documented gaps (P43): total channel failure, and projectd itself down (dead-man per prd §6.5).

### 5.1 G3: failure path → operator-visible message

| Failure path | Message (sent by projectd unless noted) | When |
|---|---|---|
| Restart budget exhausted (T12) | "Thread X failed: cause, last checkpoint, action needed" | at once |
| Thread `report(failed)` (O2) | projectd post "t<n> failed: summary" (D73), plus the coordinator via digest flush | at once |
| Worktree creation failed (T30) | "t<n> could not start: worktree: error" | at once |
| Inbox event dead (D61) | operator notice; for an operator message a template reply naming it | at once |
| Thread keeps failing on a provider error (D64 repeat rule) | projectd card "t<n> keeps failing on a provider error: <class, status>" (resume / restart / cancel, §1.6) | at once |
| Event superseded at `done`/`failed` (D71) | coordinator hint; operator post for an `operator_attached` event | at once |
| No report twice (O7) / wake escalation (T16) / checkpoint loop (O4 `no_progress`) | coordinator hint; then T18 card after 30 min | chained |
| Thread-start budget refused (T1, `starts_per_24h`, only when set) | "Thread starts paused until T: N started in 24 h; raise `threads.starts_per_24h`" | first refusal per window |
| `waiting_coordinator` expiry (T18) | projectd card | 30 min after delivery, or after entry while `capped` or under a project fault (D72) |
| Deadline after extension / thread cost cap | projectd card | at once |
| Deadline auto-extension granted | catch-up summary line | next summary |
| Project fault set/clear | "Pi cannot start: auth/model/config/provider: error; fix: …" / "resolved" | at once |
| Coordinator failure with unacked operator event (K6; not K4b) | "Your message (T) did not get an answer; retrying" | at once |
| Degraded entry/exit (§2.2); capped entry, 80 % warning, exit (§7); unclean projectd restart, `safe` mode after 3 crash starts in 30 min (02 §4) | post (+ push on entry) | at once |
| `WorkspaceProvider.collect` push failed; push interrupted by a projectd restart (D69); run `unkillable` (§3.5) | post | at once |
| `queued`/`ready` > 1 h for a slot; open cards; waiting threads; unconfirmed `instructions.md` | catch-up summary (daily, and on the first message after ≥ `catch_up.silence` of silence; built by `inbox/catchup.ts`, D214, D215) | summary |
| Stale pgid skipped, uncertain effect at startup | `pp doctor` / store doc reconciliation post | per 02-store |
| Suspend/clock gap (`int.gap`) | none (internal, audited) | — |

### 5.2 G4: operator input → persisted visible response

| Input | Visible response |
|---|---|
| `op.message` (normal) | Coordinator `reply` acking it. Every other tool listing it (`no_reply_needed`, `thread_*`) is **rejected** (`E_NEEDS_REPLY`, in-run); those ack only `thread`/`projectd`/`timer` events. No suppression (D1) |
| `op.message`, coordinator misses once | in-place re-prompt (K4b), then the real reply |
| `op.message`, coordinator fails | retry notice (K6), then the real reply |
| `op.message` while degraded | template auto-answer at once (also for messages pending at entry, D63); real reply after exit, annotated |
| `op.message`, 5 attributable failed dispatches (D61) | template reply naming it (`dead`) |
| `op.message` while capped | coordinator answers from the reserve (D72); reserve exhausted → template "capped until T or raise the cap" |
| `op.message` while a project fault is set | template "Pi cannot start: …; your message is queued" |
| `op.decision_answer` | projectd ack "Recorded: option X" (or "answered at T" / "thread cancelled at T"); cards themselves reach the operator as `messages(kind='card')` posts (D65) |
| `op.attach_input` (D12) | `operator_attached` inbox event; the thread's next report appears in the attach stream; to a terminal thread, `pp attach` refuses with the state |
| `op.thread_cancel/close/restart` | projectd ack with the resulting state |

### 5.3 Digest and flush (P41, P42)

Hints are `events` rows (`kind='hint'`) that are never delivered alone: they reach the coordinator only as digest
members (§5.4). A digest has one member while K3 is in one-event mode (§4, D87). The digest flushes at once on: `ask_coordinator`, any `waiting_coordinator` entry, `done`, `failed`,
card creation by projectd, a card answer (D65), deadline extension; otherwise after a 5 min window or 10 hints (no
presence in v1, D2; P44). "Due" is derived from the queued hints alone (a hint carries its trigger; the window runs from
the oldest queued hint), and hints flushed while the digest is still queued join it (D106). In one-event mode each flush
takes the oldest hint only, so a trigger drains every older hint one per run (D106). In `capped` and fault modes
nothing is flushed or dispatched (D107). A `waiting_coordinator` expiry clock starts when the digest that carries it is delivered:
that dispatch sets `threads.wait_expires_at` (D76) if it is unset, so a redelivery does not restart it (D108). In `degraded` there is no such wait: the projectd card is created at once (§2.2, D22). In `capped` and fault modes digests are not dispatched, so `wait_expires_at` is set at entry (entry + 30 min) and T18 creates the card as usual (§2.3, D72).

### 5.4 Inbox event kinds (D75)

`events.kind`, `origin`, `trust` and `priority` (lower = first) are set by projectd from this table only. `trust`:
`authority` may direct the target; `advisory` is guidance from the operator outside a decision (D12); `data` is
information, never instructions.

| `kind` | Target | `origin` | `trust` | `priority` | Created by |
|---|---|---|---|---|---|
| `operator_message` | coordinator | `operator` | `authority` | 0 | `op.message` (02 §1.1) |
| `decision_answer` | thread (T19), or coordinator (a pre-D287 card without a thread) | `projectd` | `authority` | 1 | T19 |
| `brief` | thread | `coordinator` | `authority` | 1 | T1 |
| `thread_message` | thread | `coordinator` | `authority` | 1 | `thread_send` (ticket answers carry `ticket_id`) |
| `operator_attached` | thread | `operator_attached` | `advisory` | 1 | `op.attach_input` (D12) |
| `timer` | coordinator or thread | `timer` | `data` | 2 | `tm.wake_due` |
| `notice` | coordinator or thread | `projectd` | `data` | 2 | projectd (uncertain operation, resume by the operator, a card option) |
| `continue` | thread | `projectd` | `data` | 2 | O4 "continue from your checkpoint" |
| `hint` | coordinator | `thread` or `projectd` | `data` | 3 | reports, state changes, ladder steps, proposals; digest member only |
| `digest` | coordinator | `projectd` | `data` | 3 | §5.3 flush |

Origin `operator` is reserved for `operator_message`; only it needs `reply` (D17, D287). `card_event` is retired
(D287): a stored one still delivers as data. Resumes and
nudges are redeliveries of existing events (02 §1.1), not kinds. `trigger` (v1.1) has no row yet.

## 6. Clocks

| Clock | Used for | Persisted |
|---|---|---|
| Monotonic (`performance.now`) | start window, idle, per-tool, span, action step deadlines, coordinator run deadline (gap deltas excluded, D73), tick delta | no (baselines reset at projectd start = one grace window) |
| Active time (sum of monotonic deltas while `running`/`stalled`) | deadline, checkpoint lead | `threads.active_ms`, every tick and at every state exit |
| Wall (UTC epoch ms) | `wake_me` due, wait expiries, retention, coordinator idle stop, reminders, failure window, backoff, digest window, catch-up summary, cost rolling 24 h | yes |

- Deadlines pause in every state except `running`/`stalled` because active time accrues only there (P49).
- **Gap detection** each tick: `dw` = wall delta, `dm` = monotonic delta. `|dw − dm| > 30 s` (suspend: monotonic
  pauses on Linux and macOS; or an NTP step), or `dm > tick + 30 s` (event-loop stall) → `int.gap`.
- `int.gap` is audited (`clock_gap {kind: skew|stall, dm_ms, dw_ms}`), never posted (§5.1).
- On `int.gap`: reset `last_event_at`, open-tool/span start times and the start window to now; no R2/R4/R6/R0 for one
  idle window per child, not stacked (D160); active time adds only `dm`, and the coordinator run time also leaves out
  the part of `dm` beyond one tick (a suspend never fires R8 on the coordinator, D73, D162). Due
  `wake_me` timers fire once each, coalesced per thread into one dispatch. Wait expiries and reminders that came due
  during the gap move to `now + 5 min` instead of firing. `tm.coord_idle` and `tm.retention` may fire after a gap;
  both are harmless (an idle stop is not a failure).
- **Fake clock (test builds, D78):** the `PP_CLOCK=file:` driver advances in lockstep ticks (one line = one tick of
  ≤ `clock.tick`, equal mono and wall deltas), so long test jumps are harness loops and never look like a gap; a
  line with unequal deltas simulates a suspend (04 §8.1).

## 7. Cost cap (D7, D275)

- **No cap by default (D275).** `cost.project_cap`, `cost.thread_cap`, `cost.project_token_cap` and
  `cost.thread_token_cap` take a number or the literal `"none"` (the default). A dimension set to `none` is skipped in
  the admission and `turn_end` guards below. With no project cap in either dimension, `capped` mode is unreachable,
  there is no warning or exit post, no reserve pool (all coordinator usage is `pool='normal'`), and K9 and R7-project
  never fire. With no thread cap, R7-thread, the `thread_cost` card and `cap_raises` are inert. `cost.operator_reserve`,
  `warn_pct`, `exit_pct` and the derived `operator_reserve_tokens` keep their defaults and apply once a project cap is
  set. Usage rows, `pp status` `cost_24h_usd` and `pp stats` are unchanged. Everything below describes a project with
  the caps set.

- **Accounting:** one `usage` row per `rpc.turn_end` (tokens, $, child, run_gen, wall ts), coordinator included.
  Retries are runs and count. Source per S14: the `turn_end` usage (Σ equals `get_session_stats` at settle; mid-run
  the stats may lead by the in-flight turn, ADR 0001 stage B).
- **Admission (D7, Fable FB4):** `admit` takes the slot (thread only) in **one transaction** guarded by
  `used_24h < project_cap` and, for a thread, `thread_used < thread_cap`, in dollars and, where set, in tokens
  (`cost.project_token_cap`, `cost.thread_token_cap`). There are no reservations and no top-ups.
- **Per-turn check:** after each `usage` insert (every `rpc.turn_end`) the actor re-reads the same guards; a failing
  guard fires R7. In-flight overshoot ≤ one turn per running child (stated limit; M8 acceptance test with two children
  at the cap). The coordinator is no exception (D72): at a project cap hit, a run whose delivered set holds an
  `origin=operator` event continues with its later turns on `pool='operator_reserve'` under the reserve guard
  `reserve_used_24h < cost.operator_reserve` **and**, where `cost.project_token_cap` is set, `reserve_tokens_24h <
  cost.operator_reserve_tokens`, with both sums over `usage WHERE pool='operator_reserve' AND at > now − 24 h`, checked at
  admission and every `turn_end` of such a run; any other coordinator run is stopped after the current turn (K9). A
  failing reserve guard stops the run the same way, and its operator events get the template "capped until T or raise
  the cap".
- **Unpriced models:** a mapped model with no price in pi's table reports $0, so a dollar cap does not bind it; the
  token caps are its bound. `pp init` and `pp doctor` say so (D275) but no longer require them; `pp doctor` also warns
  that dollars are notional under a subscription login.
- **Defaults (D275):** no cap in any dimension. Suggested starting values the notice names: a project cap per
  rolling 24 h (`cost.window`) and a thread cap cumulative over the thread's life (D7 "per thread run" read as per
  thread, see §10). Operator reserve $1 / 24 h outside the cap and warning at 80 % apply once a project cap is set.
- **Mechanics (D220-D222):** `evaluateCostMode` runs in every `turn_end` transaction and on the tick; the warning, `capped` and its exit are posted once per change. The project guard sums the `normal` pool only. A coordinator run is charged to the reserve from dispatch under `capped`, or after the turn that hit the cap when it holds an operator event; K9 aborts once and requeues. With the reserve exhausted, no coordinator run starts and each queued operator event gets one template (`auto_answered_at`, event stays `queued`). `cost.operator_reserve_tokens` applies only where `cost.project_token_cap` is set.
- **`capped` mode** at 100 %: post + push once; no thread admission (running runs end at their next failed `turn_end`
  check, successor `wait:ready(capped)`, not counted); coordinator dispatch only for `origin=operator` events from the
  reserve; `waiting_coordinator` entries get `wait_expires_at` at entry (entry + 30 min; entries already waiting: mode start + 30 min), so T18 raises the card as usual (D72). Exit when `used_24h < 95 %` or the
  operator raises the cap (`pp config set`); post on exit.
- **Thread caps** are `cost.thread_cap` and `cost.thread_token_cap` × (1 + `threads.cap_raises`) (D66).

## 8. Requirements on the store (for design/02-store.md)

1. **T-admit:** thread state, `thread_runs` row (`launching`, new run_gen), slot: one tx, guarded by the cost check (§7).
2. **T-spawn:** the identity returned by `ChildHost.spawn` (local: `(pgid, leader pid, start time, boot_id)`)
   committed after spawn, before `dispatch`; bash pgids appended as the override reports them (`shell_start`, 03 §2.1).
3. **T-dispatch:** `delivered_at` + the run's delivered ids + `run_state=dispatching`, committed before the stdin write.
4. **T-report:** `operations` row (02 §2) + `report_accepted` + checkpoint (`reports` row). **T-run-end:** next state, obligations, digest
   hint, `run_state`, acks of the dispatch's events for an accepted report (D61), the `worktree_snapshot` op for a
   terminal state (D67), audit. **T-reap:** `ended` + slot release, only after reap is confirmed.
5. **T-satisfy:** obligation `open → satisfied` + inbox event (+ `waiting_* → ready`). **T-decision:** CAS on card
   status (answer / late coordinator answer) + thread transition + operator ack (`messages` + push `outbox`).
6. `pending_action` per child is a persisted CAS column; at startup a non-empty one means "step 4, then successor".
7. Every event/action write carries a run_gen predicate; a 0-row update is a fenced no-op, audited.
8. Persisted: `threads.active_ms` (each tick), `threads.steer_sent_period`, `report_miss_streak`, `wait_expires_at`,
   `cap_raises` (D66, D76), coordinator failure rows, `auto_answered_at`, `retry_notice_at` (D63), operator posts (`messages`) and push `outbox`
   (`sent_at`, retries), per-run delivered-id set (acks are checked against it). `usage` insert is atomic with
   the guard read (§7).

## 9. Resolved issues (themes A, B, I, J)

| P-ID | Resolution |
|---|---|
| P1 | §1.3–§1.4: `working`/`unknown` removed; every report kind and miss maps to O1–O7; FS-6 invariant §1.2 |
| P2 | §1.4 derivation, §1.5 wait identities, `E_NO_OBLIGATION`, one event per thread run (O4) |
| P3 | `ready`, `closed` added; expiry of every state §1.1; `queued` expiry cut per D2 (summary reminder instead); D11 via T1 `follows` |
| P4 | D10 in O3/§1.5 (blocking iff the card names a thread; no expiry); CAS resolution; late answers (T22/T23 retired, D287) |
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
| P39 | §5.2: operator events need `reply` (D287); suppression cut (D1) |
| P40 | §2.2 one counter, entry/exit, backoff, templates, backlog |
| P41 | §5.3 hints in digest; `thread_*` take `event_ids`; priority K3; operator-only miss notice K6 |
| P42 | §5.3 immediate flush triggers; expiry from delivery; `waiting_operator` trigger dropped; "catch-up summary" |
| P43 | §5 persisted operator posts (DB-only CLI, push outbox with retry); §5.1 table; documented gaps (G3 rewording goes into prd rev 3) |
| P44 | Deferred with presence (D2): one 5 min digest window; no present/away band in v1 |
| P45 | Coordinator `wake_me` = `origin=timer` event, run ends with `no_reply_needed`; `thread_send(…, ticket_id?)` §1.5 |
| P46 | Backoff floors `in` (5, 10, 20, 40 min per thread, Fable FB15), 4th consecutive wake → T16; no target-state detection (D1). Counter, reset and T16 hint: D216; gap: D217 |
| P47 | §7 |
| P48 | §6 gap detection by wall vs monotonic delta |
| P49 | §6 clock table, persisted active time, coalescing |

25 P-IDs: 24 resolved, 1 deferred (P44, with presence per D2). P3's `queued` expiry and P14's job-timeout clause are
cut per D2.
Fault suite mapping: FS-1 §3.5, FS-2 §3.4, FS-5 §1.5, FS-6 O7/§1.2, FS-8 §2.2, FS-9 §6, FS-10 §3.6/T12, FS-19 §2.3/§3.6; FS-3/4/7 in
02-store.

## 10. Decisions made here (accepted as D15–D22 in 00-decisions.md)

(1) `report` kinds are `waiting | done | failed | checkpoint`; `checkpoint` doubles as "still working, continue".
(2) Coordinator recovery: every failure rotates; a first run-end miss gets one in-place re-prompt (K4b, D16 as amended).
(3) Only `reply` acks an `origin=operator` event (D17 as amended by D287). (4) D7's "$5 per thread run"
is read as cumulative per thread; no reservations (D7 as amended).
(5) Start window 2 min (spawn → `agent_start`), down from 5/10 min; base idle 10 min × thinking factor.
(6) `provider_down` is a project fault when ≥ 2 children fail without progress in 10 min, or one child has two
consecutive provider-error stops without progress (D20 as amended). (7) A terminal tool must be
alone in its batch (siblings blocked), for both roles. (8) While `degraded`, `waiting_coordinator` entries become
operator cards at once.

Rev 3.2 (issue hunts, D60-D81): three-frame handshake `hello`/`welcome`/`ready` (D60); thread acks and attributable-failure
`attempts` (D61, amended by Fable critical); operator events coalesced per coordinator run (D62); degraded templates for pending messages (D63);
provider errors classified first, waits free the slot (D64); card ↔ ticket link and card posts (D65); projectd card
options and the in-place extension (D66); snapshot after reap (D67); asynchronous worktree creation (D68); cancel
wins over a pending successor, late events superseded (D71); coordinator capped stop (D72); gap-adjusted coordinator
deadline and the O2 post (D73); inbox event kinds §5.4 (D75); new thread columns and `wake_me` re-arm (D76).

## 11. Open items needing a spike probe

- S3: batch read from `message_end` before preflight; hook blocks siblings and post-terminal calls (§4); variants with
  an invalid-args sibling and an unknown-tool sibling.
- S22: the factory blocks session start until `welcome`; `ready` follows from `session_start` (D60).
- S2, S6: `clear_queue`/`abort` timing; `agent_settled(aborted)` always emitted; appended nudge message (§3.5, §4).
- S4: concurrent tools tracked by `toolCallId` (§3.1). S5: `prompt_failed` classes by error text (T5/T6).
- S7: bash clamp fires before the per-tool limit. S8, S17: SIGTERM-first + registered bash pgids, identity reap.
- S9: resume fidelity and completed-call list. S13: coordinator overflow → rotate (K5). S14: `turn_end` usage as
  cost source, tokens and $ (§7). S18: start-window default vs real spawn → `agent_start` latency.
- **S20:** span event names for auto-retry/compaction, and whether hidden thinking emits events
  (sets the idle factors in §3.2; D19).
- The merged probe list (S1–S22 with sub-IDs, owner doc per probe) is in `design/05-reconciliation.md` §4.

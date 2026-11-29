# Review 02: liveness logic (state machines, failure handling)

Reviewed: `prd.md` rev 2 (624 lines), 2026-11-29. Lens: logic correctness of the thread and coordinator state
machines, the watchdog ladder, the run-end contract, crash consistency, clocks, and G3 coverage. Not covered: pi API
feasibility and general doc consistency.

Summary: **3 Blocker, 18 Major, 10 Minor.** Rev 2 fixed the shape of the rev 1 liveness findings, but the tables are
still written as independent rules with no single owner for each transition. The worst gaps: a settled child that
reported `working` (or was given `report(unknown)`) has no rung and holds a slot forever; after any `abort`, three
different rules each claim the next transition; and the startup reap kills recorded pgids with no proof that they still
belong to pi-projects.

---

## 1. Reconstructed transition tables

Notation: `?` means the PRD does not define the transition. `!` means two rules define it differently.

### 1.1 Thread state machine (§3.3 L88–107, §6.2 L276, §6.3, §3.7, §3.9, §9.3 L495)

| # | From | Trigger | To | Owner | Source | Issue |
|---|---|---|---|---|---|---|
| T1 | (new) | `thread_start`, slot free | `running` | projectd | L73–74 | No `starting` intent state, so a crash between the worktree/spawn and the commit is not recoverable (L4) |
| T2 | (new) | `thread_start`, no slot | `queued` | projectd | L92 | — |
| T3 | `queued` | slot frees | `running` | projectd | implied | Priority against resumes is undefined (M-min4) |
| T4 | `queued` | 24 h | `?` | projectd | L92 | "Operator notice", but the end state is undefined (stays queued? cancelled?) |
| T5 | `running` | `report(done)` | `done` | projectd | L98 | — |
| T6 | `running` | `report(failed)` | `failed` | projectd | L98 | — |
| T7 | `running` | `report(working)` | `?` | — | L495 | **Undefined.** The child is settled and still holds a slot. No rung matches (L1) |
| T8 | `running` | `report(waiting)` + pending `wake_me` | `waiting_timer` | projectd | L94 | Breaks if the timer already fired (L7) |
| T9 | `running` | `report(waiting)` + open ticket | `waiting_coordinator` | projectd | L95, L104 | Breaks if the ticket is already answered (L7) |
| T10 | `running` | `report(waiting)` with neither, or with both | `?` | — | — | Undefined (L7) |
| T11 | `running` | turn cap or token cap | `waiting_coordinator` | ladder | L292 | `!` Conflicts with T16 after the abort (L2) |
| T12 | `running` | deadline | `waiting_coordinator` | projectd | L276 | There is no abort step and no ladder row (L8) |
| T13 | `running` | coordinator `decision_request(thread_id)` | `waiting_operator` | projectd | L96 | The child is still running. Is it killed? (L14) |
| T14 | `running` | pgid dead | `stalled` → resume → `running` | ladder | L286 | Counts as a restart |
| T15 | `running` | hung provider / no progress / open_tool | abort → resume (stays `running`) | ladder | L287–290 | Not counted as a restart, so it can loop forever (L9). `!` with T16 and C5 (L2) |
| T16 | `running` (settled, no report) | `agent_settled` | prompt once → second miss: `report(unknown)`, "treat as idle" | ladder | L288 | "unknown" is not a state, and "idle" has no rung (L1) |
| T17 | `running` | restarts exhausted | `failed` + operator post | projectd | L293 | — |
| T18 | `waiting_timer` | timer fires, slot free | `running` | projectd | L94, L101 | — |
| T19 | `waiting_timer` | timer fires, no slot | `?` | — | L101 | Is the thread waiting for a slot in `waiting_timer` or in `queued`? Which expiry applies? (L14) |
| T20 | `waiting_timer` | timer + 10 min grace | `?` | — | L94 | Undefined outcome (L14) |
| T21 | `waiting_timer` | 4 unchanged checks | operator told; then `?` | projectd | L175–176 | projectd cannot observe "state change of target" (M-min7) |
| T22 | `waiting_coordinator` | coordinator `thread_send` | `running` (needs slot) | coordinator | L101 | Re-hits the deadline or cap at once, which loops (L10) |
| T23 | `waiting_coordinator` | 30 min | "escalate to operator" → `?` | projectd | L95 | Undefined end state, and no reply path from the operator to the thread (L14) |
| T24 | `waiting_operator` | card resolved (nonce / `decision_close`) | `running` (needs slot) | projectd | L152–156 | — |
| T25 | `waiting_operator` | `time_sensitive` expiry | recommended → `running`, or "cancel" → `?` | projectd | L159–160 | Is "cancel" `cancelled` (the thread) or a cancelled decision? (L14) |
| T26 | `done` | operator "asks for changes" | `?` | — | L80–81 | `done` is not terminal in §3.2 but is terminal in §3.3. No `closed` state exists (L14) |
| T27 | any non-terminal | `thread_cancel` | `cancelled` | coordinator | L98 | — |
| T28 | `failed` | `thread_restart` | `?` | coordinator | L298 | Can a coordinator revive a thread whose restarts are exhausted? (L9) |
| T29 | any | projectd restart | reap → resume | projectd | L301 | Does it count as a restart? Stale lock files block it (L9, L15). The reap kills the wrong processes (L3) |

**Unreachable or underused states.** `stalled` is entered only from T14. Every other rung acts on a `running` thread
with no visible state, so no state stands for "a ladder action is in flight" (needed by L6). Rex maps `stalled → error`
(L519), so a normal recovery flashes as an error.

**States with no exit.** `running` after T7 or T16 (L1). `queued` after T4. The end state of T20, T23 and T26.

### 1.2 Coordinator state machine (§3.2, §6.4, §6.5)

| # | From | Trigger | To | Owner | Source | Issue |
|---|---|---|---|---|---|---|
| C1 | `idle` | outbox has an undelivered event | `running(event)` | projectd | L70 | Priority order of operator message, digest and ladder hint is undefined (L11) |
| C2 | `running` | `agent_settled`, all acked | `idle` | projectd | L312 | — |
| C3 | `running` | `agent_settled`, missing ack | operator "retrying" → rotate → redeliver | projectd | L314–315 | For a digest or a hint, the "your message" text is wrong (L11) |
| C4 | after C3 | second miss | `degraded` | projectd | L315 | `!` §6.5 says "fails twice in 10 min" (L12) |
| C5 | `running` | hung provider / idle / per-tool | ladder: abort → "resume prompt" | ladder | L322 | `!` Aborted run → C3 (rotate + redeliver), L313 (L2) |
| C6 | `running` | coordinator turn cap (30) | ladder row "→ `waiting_coordinator`" | ladder | L292 | Meaningless for the coordinator (L8) |
| C7 | `running` | 10 min run deadline | `?` | — | L273 | Undefined (L8) |
| C8 | `running` | pgid dead | `?` resume from session, or rotate | ladder | L286 vs L273 "Restarts: Rotate" | Ambiguous (L8) |
| C9 | `idle` | context ≥ 80 % | `rotating` → `idle` | projectd | L324 | The check point is undefined (between runs? mid-run?). Handoff + redelivery duplicates the event (M-min1) |
| C10 | `degraded` | capped backoff retry | `?` | projectd | L327 | No success criterion, and no rule for what the retry delivers (L12) |
| C11 | `degraded` | operator message | projectd auto-answer | projectd | L326 | Is the message also queued for the coordinator after recovery? If so, the reply is duplicated (L12) |
| C12 | `degraded` | thread events (done, failed, hints) | `?` | — | — | Not surfaced to the operator (L12) |
| C13 | any | project token cap at 100 % | `?` | — | L231 | Does the coordinator stop? (L19) |

### 1.3 Watchdog ladder as a transition table (§6.3)

Inputs per child: `run_state ∈ {starting, streaming, settled}`, `open_tool`, `open_span`, the time since activity and
since progress, `turns`, `restarts`, `deadline_used`.

| Rung | Guard | Action sequence | Next state on success | On action-deadline miss | Issue |
|---|---|---|---|---|---|
| R0 | `starting`, past the start window | **missing** | — | — | No row (L8) |
| R1 | pgid dead | reap → `stalled` → resume | `running` (restarts+1) | "next rung" = ? | — |
| R2 | `open_tool` > per-tool | clear_queue → abort(30 s) → TERM/KILL → resume | `running` | — | The sequence takes over 30 s inside a 30 s action deadline (M-min6). Restart count? (L9) |
| R3 | `settled`, no report | prompt once; second miss → `report(unknown)` → "idle" | `?` | — | Dead end (L1). It also fires after R2/R4/R5/R7 aborts (L2) |
| R4 | `streaming`, no event ≥ idle | clear_queue → abort → resume | `running` | — | Uncounted loop (L9) |
| R5 | `streaming`, no progress ≥ idle | steer; +½ window → clear_queue → abort → resume | `running` | — | Same |
| R6 | `open_span` > 10 min | **missing** | — | — | The limit exists (L274) but no action does (L8) |
| R7 | turn or token cap | clear_queue → abort → `waiting_coordinator` | `waiting_coordinator` | — | The aborted run then triggers R3 (L2) |
| R8 | deadline | **missing** in the ladder (only L276) | `waiting_coordinator` | — | No abort (L8) |
| R9 | restarts exhausted | `failed` + operator post | `failed` | — | Defined only for counted restarts (L9) |
| R10 | `settled` + `report(working)` | **missing** | — | — | (L1) |

Cross-cutting: there is no rule that only one action per child may be in flight, and the tick re-enqueues every 30 s
(L6). No rule says which rung wins when two guards hold at once (e.g. R4 and R7).

---

## 2. Findings

### Blocker

**L1. A settled child with no further prompt has no rung and holds a slot forever.** §6.3 L288, §9.3 L495, §3.3 L93.
- Scenario A: a thread ends a run with `report(state=working, …)`, which §9.3 allows. Nothing defines what follows.
  projectd does not prompt again, the coordinator gets a hint but has no reason to `thread_send`, and every idle rung
  is guarded by `streaming`. The child sits `settled` in `running` with its slot held. No deadline fires either, if the
  deadline counts only active run time. The result is a silent stall: G3 is broken.
- Scenario B: R3's second miss writes `report(state=unknown)`, "then treat as idle". "unknown" is not a state in §3.3,
  and "idle" has no rung. Same outcome.
- Fix: make `settled` a state with its own exit, owned by projectd.
  - `report(working)` → projectd auto-prompts "continue" (capped by the turn and deadline budget). Or drop `working`
    from the report states and require `waiting|done|failed`.
  - R3's second miss → `waiting_coordinator(cause=no_report)` with the child killed, so the 30 min expiry chain applies.
  - Add an invariant test: "no thread in `running` with `run_state=settled` for longer than one tick plus one action
    deadline".

**L2. After an abort, three rules claim the next transition.** §6.3 L287–292, §6.4 L312–316.
- §6.4 L313: "Aborted runs skip `agent_before_settle`, so they take the same path". An aborted run settles with no
  report or ack, which triggers:
  - (a) for a thread, R3 ("prompt once: End the run with report(...)");
  - (b) for the coordinator, C3 (operator "retrying", rotate, redeliver).
- The rung that aborted has its own successor: R2/R4/R5 send a resume prompt, R7 moves to `waiting_coordinator` and
  should kill the child.
- Scenario: R7 aborts on the turn cap → the state becomes `waiting_coordinator` → `agent_settled` arrives → R3 prompts
  the child → a new run starts in a thread that is "waiting" and should have no process. For the coordinator, a
  hung-provider abort produces both a resume prompt and a rotation with a redelivery, so the same event runs twice.
- Fix: a ladder action owns the child from `clear_queue` until its successor state is committed. While that ownership
  lasts, `agent_settled` from the aborted run is consumed by the action and does not go to the run-end check. Write this
  as one rule in §6.3 and reference it from §6.4. Kill the child (do not leave it settled) on every move to a `waiting_*`
  state.

**L3. The startup reap kills recorded pgids without checking who owns them.** §6.3 L300–302, §4 L8 L223.
- After a reboot, or a long projectd outage, the pgids stored in `thread_runs` may have been reused by unrelated
  processes of the same user. "Reaps every recorded pgid before any resume" then SIGKILLs the operator's editor, a
  shell, or another project's children.
- Fix: store a `(pgid, leader pid, leader start time, boot_id)` tuple. Kill only if the boot id matches and the leader's
  start time matches (`/proc/<pid>/stat` field 22 on Linux, `proc_pidinfo` / `ps -o lstart` on macOS). Alternatively
  require that a per-run lock (see L15) is held by a member of the group. Skip the kill and audit `stale_pgid` otherwise.
  Add this to `pp doctor` and to the spike.

### Major

**L4. Crash consistency of side effects compared with the store is unspecified, and the outbox is not stated to be
transactional.** §7.4 L386–388, §6.4 L317–318, L6 L221.
- The PRD has an `events` outbox for *inbound* agent events and a unique `tool_calls` key. It never states the commit
  order relative to external effects.
- Scenarios:
  - (a) `reply`: the channel send succeeds, projectd dies before the `tool_calls` row commits → the redelivery sends a
    second reply.
  - (b) `thread_start`: the worktree and child are created, projectd dies before the `threads` row commits → an orphan
    worktree, and a child whose pgid was never recorded, so it is never reaped (this breaks L8).
  - (c) the reverse order: the row commits as `running` with no child → resume of a session file that does not exist.
  - (d) a named irreversible tool: the nonce is consumed and `pr_merge` executes, projectd dies before recording the
    result → the resume repeats the merge, or the nonce is gone and the thread loops, refused.
  - (e) `delivered_at` is set before or after the prompt is written to the child's stdin? That decides whether a crash
    loses the event or duplicates it.
- Fix: state the protocol explicitly in §7.4.
  - Every tool handler does one transaction: insert a `tool_calls` row with `status=intent`, plus any resulting events
    and outbound messages. Then it performs the effect, then commits `status=done, result`.
  - Outbound channel messages get their own outbox table with `sent_at` and an idempotency token per channel (ntfy
    supports the `X-Message-Id`-style dedup; the CLI uses message ids).
  - On startup, `intent` rows are reconciled per tool: `thread_start` → look for the worktree and branch;
    `reply` → resend with the same token; irreversible tools → **never** auto-retry, but post to the operator).
  - `thread_start` writes a `starting` row with the pgid recorded right after spawn, before the first prompt.
  - `delivered_at` is set in the same transaction that marks the child busy. On startup, every delivered-but-unacked
    event is redelivered with the "actions already taken" list.

**L5. The idempotency key `(event_id, tool, ordinal)` returns wrong results on divergent replays, and thread runs
have no event id.** §6.4 L317–318, §7.4 L387.
- The key ignores args. On redelivery after rotation, the model may call `thread_send(B, …)` first, where the first
  pass called `thread_send(A, …)` first. The second pass gets A's cached result for B's call, B never receives its
  message, and the model believes it does.
- Similarly, a first pass that made 2 `thread_start` calls and a second pass that makes 1 differently-briefed call
  returns thread #1's id.
- Thread tool calls (`job_start`, `files_put`, `wake_me`, `report`) run in runs prompted by a brief, a resume, a ladder
  prompt or an answer. The PRD never says these prompts are outbox events with ids, so the key cannot protect them, and
  "do not repeat these" (L296–297) is prompt-only.
- Fix: the key becomes `(event_id, tool, args_digest)`, keeping the ordinal only to break ties between identical
  calls. A call with the same `(event_id, tool, ordinal)` but a different digest gets an explicit
  `conflict: previously called with …` result, not the cached one. Every prompt to any child, including ladder prompts
  and resumes, is an outbox event with an id. A resume reuses the id of the event whose run was interrupted.

**L6. Sends and ladder actions are not serialised per child: `clear_queue` → `abort` races, and the tick
double-enqueues.** §6.3 L281–282, L287–290, §3.3 L106–107.
- Scenario A: between `clear_queue` and `abort`, a coordinator `thread_send` or `pp attach` input is delivered to the
  child with `streamingBehavior` → it sits in pi's queue → `abort` keeps it (the rev-1 finding again) → a new run starts
  and races the resume prompt.
- Scenario B: the R5 action is still waiting for `abort` (up to 30 s) when the next tick sees the same condition and
  enqueues a second R5. Two resumes lead to two prompts, or the second `abort` hits the new run.
- Scenario C: `pp attach` input goes straight to the child, not through the outbox, so it cannot be put back into the
  resume prompt ("text cleared from the queue (from the outbox)", L295–296, assumes all queued text came from the
  outbox).
- Fix: one actor (a mailbox) per child in projectd. All sends (coordinator, attach, timers, ladder) go through the
  outbox and are delivered only by that actor. While a ladder action holds the child (`state=stalled`, which gives the
  state its purpose, see §1.1), deliveries are held. The tick enqueues at most one action per child: it checks a
  `pending_action` column. Attach input becomes an outbox event with `origin=operator_attached`.

**L7. An answer or timer that arrives before `report(waiting)` produces a wait that never resolves, and several
pending wakes are unordered.** §3.3 L104–105, §3.9 L173–174, §6.4.
- Scenario A: the thread calls `ask_coordinator`, and the coordinator answers within seconds while the thread is still
  finishing its run. The answer is delivered to a running child (or held, see L6). Then `report(waiting)` lands and
  sets `waiting_coordinator`, but the ticket is already answered. The thread waits for a message that came before. The
  30 min expiry escalates a non-problem to the operator.
- Scenario B: `wake_me(in=30s)` followed by a slow report → the timer fires while `running` → T8 sets `waiting_timer`
  with no timer pending → grace expiry (T20, undefined).
- Scenario C: a thread has both a timer and an open ticket, or two `wake_me` targets → which `waiting_*` state applies
  and which expiry? Two events firing in the same tick → two prompts, or one run with two events? "One event per run" is
  defined only for the coordinator (L70, L208).
- Fix: derive the waiting state from open obligations at `report(waiting)` time. If any obligation is already satisfied
  (answer or timer fired), re-prompt at once with it. If several are open, the state is
  `waiting_coordinator > waiting_timer` by priority, and expiries run per obligation. Define one event per thread run
  as well, with fired wakes coalesced into the next prompt. `report(waiting)` with no open obligation → reject with an
  error so the in-child nudge fires.

**L8. Ladder rows are missing (start window, `open_span` over its limit, deadline while streaming), and the thread rows
are applied to the coordinator unchanged.** §6.2 L267–277, §6.3, §6.5 L322.
- The start window (5/10 min) has no rung. A child that spawns but never emits `agent_start` (an auth prompt, a hung
  extension load) is `starting` forever.
- The `open_span` 10 min limit has no action.
- The deadline (L276) has no abort step: a `streaming` child "goes to `waiting_coordinator`" while still running.
- For the coordinator, "the ladder with its own limits" (L322) maps R7 to `waiting_coordinator` (meaningless) and R1 to
  "resume from the session file" while §6.2 says "Restarts: Rotate". The 10 min-per-run deadline has no action.
- Fix: add R0 (start window → kill → restart, counted), R6 (`open_span` limit → abort as R4), R8
  (deadline → clear_queue → abort → kill → `waiting_coordinator`). Add a coordinator column to the ladder: pgid dead →
  rotate + redeliver; turn cap / deadline / idle → abort → treat as a C3 miss (one owner, see L2).

**L9. Restart-budget semantics are undefined, so abort→resume loops are unbounded and projectd's own restarts spend
thread budgets.** §6.2 L271–272, §6.3 L286–293, L298–299.
- Only R1 says "counts as a restart". R2/R4/R5 resume without counting, so a provider that hangs on every request loops
  abort → resume → hang every idle window (15/30 min). Each resume resets `turns` (per run), so the turn cap never fires.
  The only bound is the deadline (2/4 h). There is no operator message during that time, and then only an indirect one
  via `waiting_coordinator`.
- The scope of the budget (per run? per thread lifetime? reset after a successful `report`?) is undefined. A long-lived
  `readonly` thread with budget 1 fails on its second crash, even days apart.
- A projectd crash and restart (L301) resumes every thread. If that counts, a projectd bug fails threads. If it does
  not, a crash loop resumes forever.
- Can `thread_restart` (L298) revive a `failed` thread, which would reset the counter the coordinator "cannot reset"?
- Fix: count every resume caused by a rung (R0–R8) against `restarts`. Reset it after a run that ends with a valid
  report. Do not count projectd restarts against threads; count them separately, and alert the operator on N restarts in
  M minutes. `thread_restart` on `failed` needs an operator decision card.

**L10. A thread that hits its deadline or a cap loops through the coordinator forever, because no one can extend
limits.** §6.2 L276–277, §6.3 L292, L298–299, §4 C1 L231.
- The deadline sends the thread to `waiting_coordinator` with "extend, re-brief or cancel", but the coordinator's
  allowed responses are `thread_send`, `thread_restart`, `thread_cancel` and `decision_request`, with no extend, and it
  "cannot reset counters".
- A `thread_send` resumes the thread, which is still over its deadline or token cap → it goes straight back to
  `waiting_coordinator` → a new coordinator run. Each cycle resets the 30 min expiry, so the escalation to the operator
  (T23) never fires. The loop is bounded only by the project token cap, and it is silent.
- Fix: add an `extend(thread_id, budget)` path that is a reversible operator decision (or a fixed one-time code
  extension of N %, audited). A `thread_send` to a thread over its limit is rejected with the cause. The
  `waiting_coordinator` expiry is measured from the first entry for that cause, not from the latest.

**L11. Coordinator ladder hints cannot satisfy the run-end contract; hints flood the one-event-per-run queue; and the
miss message assumes an operator message.** §6.3 L282, L298–299, §6.4 L306–315, §3.6 L140.
- Every rung "sends a hint to the coordinator" (L282). A hint is an event, so the coordinator must ack it with `reply`,
  `react`, `decision_request` or `no_reply_needed`. But L298 limits responses to a ladder hint to `thread_send`,
  `thread_restart`, `thread_cancel` and `decision_request`.
- Read literally, `no_reply_needed` is not allowed → each hint run is a miss → rotation → second miss → `degraded`.
  Read loosely, a coordinator that only calls `thread_send` (not a terminating visible action) has its run go on, and
  then has to be nudged.
- During a provider outage, every thread emits hints every window. Each is one coordinator run, and the coordinator is
  itself on the failing provider.
- C3's message "Your message (time) did not get an answer" is wrong for a digest or hint miss, and a partially acked
  digest (§3.6 L140) triggers a full rotation.
- Fix: route hints into the digest (one event), not one event each. Allow `no_reply_needed` and `react` as acks for
  hints. Make `thread_send`/`restart`/`cancel` take `event_ids` and count as acks. Set the outbox priority:
  operator > decision answers > digest. On a miss, redeliver only the unacked ids, and send the operator message only
  when an unacked id has `origin=operator`.

**L12. Degraded mode has two entry rules, no exit rule, no proactive notice, and drops thread outcomes.** §6.4 L315,
§6.5 L326–328.
- Entry: "a second miss" (§6.4) and "fails twice in 10 min" (§6.5) disagree. Is a second miss three days later
  degraded?
- Exit: "retries the coordinator with capped exponential backoff" without saying what a retry delivers (the oldest
  unacked event?) or what counts as success (one clean run? two?).
- Operator messages answered by projectd in degraded mode: are they still queued for the coordinator? If yes, the
  operator gets two answers after recovery. If no, the request is lost.
- While degraded, thread `done`, `failed` and digests have no consumer. The operator is told only when they themselves
  write, so an away operator with a degraded coordinator gets no push for `done`. This conflicts with §3.8 L167 and G3.
- Fix:
  - Entry: N misses or failures within a window (one rule, in one place).
  - On entry: a push to the operator ("coordinator down").
  - While degraded: projectd forwards `done`/`failed`/decision events to the operator directly, in its own fixed
    templates.
  - Operator messages stay unacked in the outbox and are marked "auto-answered at T". After recovery, the coordinator
    gets them with that note.
  - Exit: one run that acks its event. On exit: notify the operator.

**L13. The clock rules do not detect suspend and do not see NTP steps; persistence across restarts and which clock
drives each timer are undefined.** §6.6 L333–336, §4 L9 L224, §3.9 L177–178, §3.3 L100.
- On both Linux (`CLOCK_MONOTONIC`) and macOS (`mach_absolute_time`, which Node's `performance.now`/`hrtime` use), the
  monotonic clock does **not advance during suspend**, and it is immune to NTP steps. So "a tick gap well over 30 s" on
  the monotonic clock sees neither suspend nor NTP. It sees only event-loop stalls.
- Meanwhile `at` timers, decision reminders (1 h / 4 h / 24 h), the 24 h queue expiry, the "twice in 10 min" window and
  `operator_last_seen` presence use wall time (L177 says UTC epoch ms) and **do** jump after a suspend. After a lid-open,
  every wall timer fires at once, but no grace window applies to them.
- Monotonic values do not survive a projectd restart or reboot, so the "deadline excluding waits" must be persisted as
  consumed active duration. The PRD does not say so.
- The deadline pause list (L100: `waiting_*`, quiet hours) omits `queued`, waiting for a slot, projectd downtime,
  degraded, and `open_span`. Quiet hours are v1.1 (L169) while the pause is stated as v1.
- Fix: detect a gap by comparing the wall delta with the monotonic delta per tick (or with `CLOCK_BOOTTIME` on Linux).
  A gap of more than 30 s between them means a suspend or step. On a gap: reset activity baselines, apply one grace
  window equal to one idle window to R4/R5, and coalesce wall timers that came due into one delivery each.
- Also state the clock for every timer in a table (limits and deadlines: accumulated active time, persisted each tick;
  expiries, reminders, presence: wall). Define the deadline as accumulated time in `running` only.

**L14. Several waiting and terminal exits are undefined.** §3.3 L92–98, L101, §3.2 L80–81, §3.7 L159–160.
- Covered in table 1.1: T4 (queued 24 h → ?), T19 (a waiting thread with no free slot: which state, which expiry),
  T20 (`waiting_timer` grace expiry → ?), T23 (`waiting_coordinator` escalation → which state, and how the operator's
  answer reaches the thread), T25 ("cancel" of what), T26 (`done` → "asks for changes" → ?, and no `closed` state).
- T13: the coordinator raising a decision for a *running* thread sets `waiting_operator` (no process) while the child
  runs.
- Fix: add a `ready` (resumable, needs a slot) state with FIFO slot allocation and no expiry of its own. Define T4 →
  `cancelled` + operator notice, and T20 → re-check the timer and resume. T23 → `waiting_operator` with a
  projectd-created card ("extend / re-brief / cancel"), answerable on the CLI. `done` → `reopened` →
  `ready` on "asks for changes", plus an explicit `closed` terminal state. A decision for a running thread is attached as
  a pending obligation and takes effect at the next `report(waiting)` (L7's rule).

**L15. A stale per-run lock file after a crash blocks every resume.** §6.3 L302.
- "A lock file per thread run prevents two children from using one session file." If this is an existence-based lock
  file, then after `kill -9` of projectd or of a child (the exact cases the ladder handles), the file remains. The resume
  then refuses, the refusal is counted as a failure, and the thread goes to `failed` for a reason that has nothing to do
  with it.
- Fix: use `flock` on the lock file, held by the child process (inherited fd) so the kernel releases it on death. Or
  store the owner's `(pid, start time)` tuple and treat a dead owner as stale. Add "kill -9 projectd, then restart" to
  the spike (it is there) with an assertion that no lock refusals occur.

**L16. The irreversible gate cannot bind a card to `(tool, args digest)`, and late or expired nonces are undefined.**
§3.7 L148–153, §8.4 L423–427.
- `decision_request(question, options, recommended, reason, thread_id?)` has no tool or args parameter, yet the nonce
  must be bound to `(decision_id, tool, args digest)` and `irreversible` is set "when the decision gates a named
  irreversible tool". No flow creates that binding.
- After approval, the thread must call the tool again with byte-identical args. After a resume, the args may differ (a
  new ref) → refused → the operator is asked again, which loops.
- A nonce click after a `time_sensitive` expiry, or after the thread was cancelled, has no defined result.
- Fix: a refused irreversible call makes projectd itself create the pending gate row `(thread_id, tool, args,
  digest)`. The coordinator's `decision_request` may only reference that gate id. On approval, projectd **executes the
  stored call** (not the thread's re-call) and delivers the result as an event. Expiry and cancel invalidate the nonce in
  the same transaction, and a late click returns "expired at T; outcome X" to the operator.

**L17. Reply suppression can suppress the answer to an operator message (G4).** §3.6 L142–144, §2 G4 L42.
- After two `info` replies, the third is downgraded to a checklist update. If that third reply answers an
  `origin=operator` event (the model labelled it `info`), the operator's message gets no visible response.
- Fix: never downgrade a reply whose `event_ids` include an `origin=operator` event.

**L18. The save-reminder nudge and the missing-action nudge share the single continuation per run, and the reminder
follows a terminating tool.** §3.4 L122–123, §6.4 L306–311.
- The visible actions return `terminate: true`. The save reminder is "one continuation" after a run that handled an
  operator message, and the nudge counter is "per run, so the nudge fires once".
- If the reminder uses the continuation, a later missing action cannot be nudged. If the reminder runs after `reply`
  terminates, the run has already ended, so is it a second run with no event (which breaks one event per run and the
  ack check)?
- Fix: drop the in-run save reminder. Instead, add a field to the visible actions (`memory: saved|none`), or have
  projectd append the reminder to the *next* prompt. Keep a separate counter per nudge kind.

**L19. The project token cap can silence the coordinator.** §4 C1 L231, §6.2.
- "Stop new starts at 100 %" leaves open whether coordinator runs count and are stopped. If they are, operator messages
  get no answer, and degraded mode is not entered because nothing "failed". If they are not, the coordinator can burn
  without bound by re-prompting capped threads (L10).
- Fix: at 100 %, projectd enters a defined `capped` mode that works like degraded mode: projectd answers itself, tells
  the operator once, and refuses thread resumes. The coordinator keeps a small reserved budget for answering operator
  messages only.

**L20. "Operator-visible" is not verified: outbound delivery failure has no retry, fallback or escalation.** §2 G3
L41, §3.8, §8.3.
- If ntfy is down or misconfigured, or no CLI session is attached, the "failed" message from R9 or the degraded notice
  is written to `messages`, but nobody sees it. G3 claims more than the design ensures.
- Fix: an outbound outbox (L4) with retry and backoff. `pp status` and the shell prompt hook show the count of unseen
  items. `pp doctor` sends an ntfy test. State in G3 that the message is "queued durably and retried", and treat total
  channel failure as a documented gap, like the dead-man.

**L21. The spike does not exercise the riskiest logic.** §14 L563–569.
- The spike covers hang, no response, no report, kill -9 + resume, no visible action, and a projectd restart. It does
  not cover:
  - L2: abort → settled → one successor only;
  - L6: a send between `clear_queue` and `abort`, and the tick double-enqueuing;
  - L4: kill -9 projectd *between* a side effect and its commit (reply, `thread_start`);
  - L5: redelivery that replays tools in a different order;
  - L7: an `ask_coordinator` answer landing before `report(waiting)`;
  - L1: `report(working)`;
  - L3/L15: a stale pgid and lock after a reboot;
  - L12: degraded entry and exit;
  - L13: suspend.
- A fake clock in projectd cannot test suspend semantics, and it does not drive the children's own timers (the clamped
  bash `timeout` in "sleep 3600" runs on real time).
- Fix: add these as scripted cases with trace assertions: "exactly one prompt after abort", "no duplicate channel
  send", "no thread in running+settled > 1 tick", "no kill of a non-owned pgid". Put a fault-injection hook in projectd
  (`PP_FAULT=after_effect_before_commit:<tool>`). Simulate suspend by injecting wall and monotonic deltas into the clock
  abstraction, and run the hang test with a short real per-tool timeout.

### Minor

- **M-min1. Rotation handoff duplicates events.** §6.5 L325. The handoff includes "unacked events", and the outbox
  also redelivers them, so the new session sees the same event twice in its first run. Fix: the handoff lists unacked
  events by id only, marked "will be delivered next".
- **M-min2. Acks for events not delivered in the run.** §6.4 L307, L312. Nothing stops the coordinator from acking an
  event id seen in the handoff or a digest but not delivered in this run, which closes an operator message it never
  answered. Fix: accept acks only for event ids delivered in the current run.
- **M-min3. Presence has an undefined band.** §3.8 L166. "Present" is under 10 min and "away" is over 30 min. The batch
  window and push rules for 10–30 min are not defined. Fix: one threshold, or define the band as "present".
- **M-min4. Resumes can starve.** §3.3 L101. New `thread_start` calls and resuming threads compete for `max_running`
  with no ordering. Fix: FIFO by readiness time, with resumes ahead of new starts.
- **M-min5. `stalled` is used for R1 only.** §3.3 L97. Other rungs leave the thread `running`, and Rex shows `stalled`
  as an error. Fix: use `stalled` for "a ladder action holds the child" on every rung (it ties into L6), and map it to
  Rex `working`.
- **M-min6. Action deadline compared with sequence length.** §6.3 L281, L287. The 30 s action deadline cannot contain
  abort(30 s) + TERM + grace + KILL. "Next rung applies" on a miss is undefined for R1 and R3. Fix: give each step its
  own deadline. The fallback at every step is a group SIGKILL; there is no "next rung".
- **M-min7. Who owns wake timing, and what is a target change?** §3.9 L173–176. Is `wake_me(in=…)` the agent's value
  or overridden by the 5/10/20/40 backoff? projectd cannot observe "a state change of the target" (a PR URL) unless the
  thread reports it. Fix: the backoff floors `in`. The thread's `report(waiting, target_state=…)` supplies the
  comparison value.
- **M-min8. Auth and config failures burn restart budgets.** An expired provider login fails every child at once, and
  each counts restarts until `failed`, so N operator messages go out. Fix: classify non-retryable start errors
  (auth, binary missing) as a project-level fault: one notice, and pause all resumes.
- **M-min9. Job lifecycle on a kill or restart is undefined.** §3.9 L179–180. Whether `job_start` processes are in the
  child's pgid (killed on abort) or projectd's own (they survive), and whether projectd re-adopts or reaps them on
  restart. Fix: give each job its own recorded group under the L3 tuple. Reap on thread cancel, keep on resume, and time
  out on wall plus monotonic time.
- **M-min10. Store write failures are unhandled.** A full disk or `SQLITE_BUSY` stops audit and outbox writes. projectd
  must still tell the operator. Fix: on a store write error, go to a read-only safe mode, send a direct ntfy or stderr
  notice, and stop the ladder from acting without a record.

---

## 3. G3 failure-path coverage

| Failure path | Operator-visible message today? | Finding |
|---|---|---|
| Restarts exhausted | Yes (R9) | L9: rung loops never reach it |
| Coordinator run-end miss | Yes ("retrying") | L11: wrong text for non-operator events |
| Degraded entry | Only when the operator writes | L12 |
| Thread done/failed while degraded | **No** | L12 |
| `report(working)` / `report(unknown)` dead end | **No** | L1 |
| Start window exceeded | **No** (no rung) | L8 |
| `open_span` over its limit | **No** (no rung) | L8 |
| Hung-provider abort→resume loop | Only after the deadline, indirectly | L9 |
| Deadline/cap loop via coordinator | **No** (expiry reset each cycle) | L10 |
| Project token cap reached | **No** if the coordinator is capped | L19 |
| `waiting_coordinator` 30 min | Yes | L14: no path back for the answer |
| Queued 24 h | Yes | L14: end state undefined |
| Wake target unchanged ×4 | Yes | M-min7 |
| Stale lock blocks resume | Eventually, as a misleading `failed` | L15 |
| Crash between effect and commit | **No** (silent duplicate or orphan) | L4 |
| Irreversible call refused after a resume | **No** (loops) | L16 |
| Channel delivery failure | **No** | L20 |
| Store write failure | **No** | M-min10 |
| projectd total outage / systemd restart limit | No (documented gap) | — |

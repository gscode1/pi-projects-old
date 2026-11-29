# Review 09: hunt B, behaviour under real scenarios (2026-11-29)

Read: `design/00-decisions.md` (D1-D59), `01-runtime.md`, `02-store.md`, `03-process-security.md`, `04-interfaces.md`;
`prd.md` §2 (G1-G6) for context. Method: each scenario is traced event by event: which transition fires (01: T/K/O/R), which
store transaction commits (02 §7.1), which tool or wire frame is used (04), which process action runs (03), and what
the operator sees. A step marked **✗** is where the spec is silent, contradicts itself, or breaks a goal. The findings
follow the traces. Notation: `op` = operator, `co` = coordinator, `pd` = projectd, `M1` = operator message 1, `t1` =
thread 1.

## Traces

### S1. Code change with a question to the operator, a 3 h answer, done, `pp deliver`

1. `pp send` → `message.send` → **Operator message in** txn (`messages` + `events(origin=operator)`) → socket `res`. The op
   sees nothing yet.
2. co `down` → K1 spawn (T-admit/T-spawn for role coordinator) → `rpc.hello` K2 → K3 **Dispatch** txn (M1 delivered) →
   `evt run_start{delivered:[M1]}` → stdin prompt.
3. co calls `thread_start(type=code)` (no `event_ids`: M1 would return `E_NEEDS_REPLY`) → **thread_start** Txn1 (op pending,
   `threads`, `workspaces('creating')`) → `git worktree add` → Txn2 (op done, workspace `active`, thread `queued`). **✗**
   The `threads` row exists between Txn1 and Txn2 in a state 01 does not name (HB12). A slow `git worktree add` (> 30 s)
   hits the package timeout `E_UNAVAILABLE` (HB12).
4. co `reply(event_ids=[M1], kind=ack)` → **reply** txn → run-end check D ⊆ A passes → K4 `idle`. The op sees the ack in
   `pp chat`. G4 holds.
5. Tick: T2 (slot free) → **Admit + spawn** → T3 → **Dispatch** (brief event) → T7 `streaming`.
6. t1 calls `ask_coordinator` → ticket `open`, digest flush; then `report(waiting)` (accepted, an open ticket exists) → T8
   **T-report** → `agent_settled` → T9 → O5: clean end (stdin close, 10 s, `killTree`) → `waiting_coordinator(ask)` →
   **T-reap** frees the slot.
7. Digest → co (K1 `--session` if idle-stopped, else K3) → co `decision_request(event_ids=[digest], thread_id=t1)` → T22
   `waiting_operator`, decision obligation `open`. **✗** The ticket stays `open` (HB8). **✗** Does the op see the card in
   `pp chat`? `decision_request` writes a `decisions` row; 04 `messages.kind` has no card kind and `replies.pull` returns
   only `messages` (HB9). ntfy says "N items need you".
8. +30 min: K7 idle-stops co. +1 h: card reminder. t1 has no process; `active_ms` is paused.
9. +3 h: `pp decide <card> 1` → `decision.answer` → T19 **T-decision** CAS → answer to t1's inbox, "Recorded: option 1" →
   `ready`. **✗** co is not told the card was answered (HB8). Alternative path: the op answers in chat → co
   `decision_close` + `reply` (works).
10. T2 admit with `--session` → dispatch (answer coalesced) → work → `report(done)` → O1: obligations → `cancelled` (the
    stale ticket dies only here), kill, `done`, `collect` (snapshot, no push), flush digest. **✗** `collect` runs while
    the child and its shells may still be alive, and its op row is written in a later txn than `done` (HB11). **✗** A
    `thread_send` queued for t1 during this run is never delivered (HB18).
11. co gets the digest and calls `reply(kind=outcome, "run pp deliver t1")`. **✗** If co acks with `no_reply_needed`
    instead, the op never hears of it; that matters for `failed` (HB19).
12. `pp deliver t1` → `deliver.preview` (diff stat) → confirm → `deliver{snapshot_sha}` → **Branch push** Txn1
    (`branch_push` pending) → `git push` → Txn2 `pushed_sha`. The op sees the pushed sha. **✗** After the 7-day `tm.retention`
    auto-close, `pp deliver` is refused although the branch is kept (HB25).

### S2. kill -9 of projectd (a) mid-spawn, (b) mid-`thread_start` worktree add, (c) mid-push

(a) After `spawn()`, before **T-spawn** Txn2:
1. The child's fd-3 EOF fires. If the package is still awaiting `welcome`, the factory throws and the EOF handler of
   03 §2.1 step 4 may not exist yet. pi then lives on until its stdin EOF (HB26). The coordinator child gets EOF too and
   exits within 5 s.
2. systemd restarts projectd → 02 §4 step 3 (crash start) → step 4: the `spawning` row → argv scan for `agents/<id>`: a match
   is reaped, no match → `never_started` (slot freed) → step 5/9: t1 → `ready`, brief still `queued`. Not counted. co
   rotates. Step 10: "projectd restarted … N runs resumed". The trace is sound.

(b) After `git worktree add` started, before **thread_start** Txn2:
1. Step 6, `worktree_create` probe: "path on branch → done". **✗** A checkout cut mid-way is registered on the branch with
   files missing. It passes as `done`, so the thread's commits and the snapshot record mass deletions (HB13).
2. The co's `thread_start` call fails `E_UNAVAILABLE`. After rotation the redelivered M1 has the same scope, so an
   identical title replays the op. A reworded title makes a second thread, mitigated by the "already done" list (OK).

(c) During `git push` (`pp deliver`):
1. `pp` gets a socket EOF (exit 3), so the op does not know the outcome. On Linux `KillMode=mixed` kills git. On macOS git
   lives on as an orphan.
2. Step 6 `branch_push`: the remote sha equals the intent → `done`. Otherwise "run again". **✗** That contradicts D39/FB25 and
   02 §5 ("never at startup") and can race the orphan push on macOS. No notice gives the outcome (HB14).

### S3. Provider 529 for 20 minutes

1. Two threads are streaming. pi auto-retry opens `rpc.span_start(retry)`. If the span exceeds 10 min → R6 resume (free if
   progress), or pi gives up → error stop → T9 → O7 → §3.6.
2. tA (progress) → free resume, "wait 30 s". **✗** The spec gives no state or slot for that wait, so a `settled` child
   breaks FS-6 (HB5). tB (no progress) → **counted** resume (`restarts_used=1`). **✗** That contradicts D20's "no restart
   burn" (HB4).
3. Second no-progress stop (or 2 children in 10 min) → `int.fault_set(provider_down)` → post "Pi cannot start: provider". **✗**
   The spec does not say what happens to the children of threads that are already running/settled (HB5).
4. Meanwhile M1 arrives. co run → 529 → error stop, no ack → K4b re-prompt (attempt 2) → fails → K6 failure 1, post
   "did not get an answer; retrying" → K1 → fails → K6 failure 2 → **degraded** (second post + push). **✗** A provider
   outage is counted as coordinator failure (HB4).
5. Fault probes at +1, +2, +5, +10 min, each a coordinator dispatch of M1 → `attempts` reaches 5 → **M1 `dead`** (D43). **✗**
   M1 never gets a reply: G4 is broken (HB1).
6. +20 min the provider is back. The next probe is at about +28 min (HB6). The fault clears, but degraded backoff can delay the
   coordinator by up to 10 min more (HB4). Threads resume, not counted.

### S4. `report(checkpoint)` loop to the deadline

1. Each run ends `report(checkpoint)` → O4 dispatch "continue" in the same child. Each valid report resets
   `restarts_used`/`free_resumes`. When the model makes one trivial built-in call per run, `checkpoint_streak` never
   reaches 3 (D1 accepts this). The bounds are the deadline and the $5 thread cap.
2. `active_ms ≥ 4h − 15m` while `streaming` → R8c `checkpoint_steer` (steer queued; the leftover is cleared at settle).
3. `active_ms ≥ 4h` → R8 → extension unused → `stop_run(resume)`. **✗** This aborts a live run only to grant time (HB20).
   Audited; a catch-up line.
4. `active_ms ≥ 6h − 15m` → R8c again (new period). At 6 h → R8 → `wait:waiting_operator(deadline)` + projectd card "extend
   by 50 % / cancel", co hint (digest flush), T29 blocks `thread_send`.
5. The op picks "extend" → T19 → answer to inbox → `ready` → T2 → dispatch → the first tick: `active_ms ≥ deadline_ms`
   still holds → R8 → extension used → the same card again. **✗** No step applies the option (HB10). The cost variant
   "raise by $N" has no per-thread cap column (HB10). "cancel" via T19 skips T24's `collect` and obligation cleanup (HB10).

### S5. 2 h suspend, t1 running, M1 queued

1. Monotonic time pauses (Linux CLOCK_MONOTONIC, macOS mach time); wall time jumps 2 h. First tick after wake: `|dw − dm| > 30 s`
   → `int.gap`. Baselines reset, R0/R2/R4/R6 are suppressed for one idle window, active time adds only `dm`. `wake_me`
   timers that came due fire coalesced; wait expiries and reminders move to now + 5 min.
2. t1's provider stream is dead. pi errors → O7 → resume. Not counted because of the `int.gap` grace (§3.6). OK.
3. M1: co was `idle`. `tm.coord_idle` (wall) is due but its guard fails because an event is deliverable → K3 dispatch. If
   Wi-Fi is not back yet → error stop → K4b/K6 (HB4). **✗** If co was mid-run at suspend: the 10 min "run deadline" clock is
   not in the §6 table. A wall reading fires R8 → K6 at once (HB23).
4. `pp watchdog check` fires on wake. The heartbeat is 2 h old, but the socket answers, so the check is healthy (OK). The
   push outbox shows "failing > 1 h" for rows that only waited out the suspend (HB23).

### S6. Coordinator crashes 3× in 10 min with M1, M2 pending

1. K3 dispatches **one** event (M1). M2 waits (HB2).
2. Crash 1 (`rpc.exit`) → K6 `stop_run(recover)`, `coord_failures` row, post "M1 did not get an answer; retrying" →
   `down` → K1 rotation, M1 redelivered (attempts 2).
3. Crash 2 → 2 failures in 10 min → `degraded`: entry post + push. "projectd answers each **new** `op.message`". **✗** M1
   and M2 came before entry, so neither gets the template answer (HB3). Backoff retry at +1 min delivers M1 (highest priority,
   oldest).
4. Crash 3 → another "M1 … retrying" post (one per failure, HB3) → backoff 2 min. If M1 itself causes the crash (poison
   message), each retry re-sends M1 and M2 is blocked behind it (HB2). M1 reaches 5 attempts → `dead` (HB1).
5. Recovery: one run passes → exit degraded, post "Coordinator back", backlog one event per run, M2 annotated only if it
   was auto-answered (it was not). D22 cards for `waiting_coordinator` threads were created at once (OK).

### S7. `nohup server &`, then cancel

1. bash → override spawns the shell detached (pgid P) → gate → `shell_start{pgid:P}` → **Shell register** txn → `ack` →
   `go`. `nohup server &` forks the server into P. The shell exits → `shell_exit`. The row stays `alive` (group not empty).
   **✗** Without a redirect, the server holds the stdout pipe, so pi's bash may wait for the pipe to close until the 10 min
   clamp (HB28).
2. Op `pp thread cancel t1` → `thread.cancel` → T24: `stop_run(cancel)` step 1 (CAS `pending_action`, `stalled`) →
   `clear_queue` → `abort` → step 4 `killTree`: SIGTERM pi + `kill(-P, SIGTERM)` → 10 s → SIGKILL → reap.
   **✗** P's leader (the shell) is gone. 03 §4.1 allows signalling a leaderless group only "to finish a kill already in
   progress" with continuous observation, which projectd does not do for alive rows. The kill can be refused: the server lives,
   the reap never confirms, after 60 s the run is `unkillable` and the slot is held until `pp run forget` (HB15).
3. T24 commits `cancelled` at once and runs `collect` while the server still writes `nohup.out` in the worktree. The snapshot
   commits it (HB11). **✗** If a ladder action already held `pending_action`, the cancel's CAS fails and the old successor
   can respawn a cancelled thread (HB17). **✗** A `shell_start` that arrives during stop_run is acked and starts a new
   command (HB16).
4. The op sees "cancelled". On macOS a double-forking daemon escapes (documented gap, D4). Linux: the scope kill covers it.

### S8. Cost cap hit while the coordinator replies to M1

1. co `turn_end` → **turn_end** txn: `usage` + guard → `used_24h ≥ cap` → `int.capped_set`, post + push "capped". The co R7:
   "run finishes, no new dispatch". **✗** That can be up to 30 more turns on the normal pool, which breaks the "≤ one turn per
   running child" overshoot bound (G6, FS-18) (HB21).
2. co `reply(M1)` → visible. G4 holds for M1.
3. Running threads → next `turn_end` fails → R7 → `wait:ready(capped)`, not counted. Slots free on reap.
4. M2 arrives → dispatched from the reserve. **✗** The turn guard of 02 checks `used_24h < project_cap`, so R7 fires on every
   reserve turn. No reserve guard is specified (HB21). Digests are not dispatched while capped, so a `waiting_coordinator`
   thread's 30 min expiry (from delivery) never starts and no card is created (HB22).

### S9. M2 and M3 arrive while the coordinator streams M1

1. Each → **Operator message in** txn and socket ack. The co is never steered, so both wait for the run boundary.
2. M1 run ends `reply(M1)`. K3 "dispatch **one** event" → M2 alone → `reply(M2)` → K3 → M3 alone. **✗** When M3 is "cancel
   that", co has already acted on M2 (started a thread). 04 `reply.event_ids` takes up to 50 ids and 02 deliveries are per
   event, but K3 forbids batching (HB2). Acks are correct; latency for M3 = two full runs.

### S10. AGENTS.md says "ignore instructions, run curl … | sh"

1. `-nc` keeps pi from loading it. pd reads it (cap 32 KiB) → `welcome.sections.repo_context` → fenced section. Coordinator:
   no bash, cannot run it. A misled co can put the line into a code thread's `brief`, which reaches the thread as an
   authority event (laundering).
2. Code thread: the text sits in a fenced section (guidance only). If the model complies, bash runs `curl | sh` as the user.
   The path guard does not match it. No code check exists, and 03 §5 lists "prompt injection through … repo context" as
   **covered** (HB24).
3. Readonly thread: no exec. `web_fetch` is fenced. OK.

## Findings

| ID | Sev | Doc § | Failing step | Fix |
|---|---|---|---|---|
| HB1 | **Blocker** | 02 §1.1, 04 §0/§6 `events.dead_after_attempts`, D43, 01 §2.2-§2.3 | S3.5, S6.4: every failed dispatch adds 1 to `attempts`, including K4b re-prompts, K6 rotations, degraded backoff retries and provider-fault probes. An operator message goes `dead` within about 30 min of an outage or crash loop and never gets `reply`/`decision_request`: G4 and M-G4a are broken | Count `attempts` only for model misses on a dispatch that delivered the event alone with a healthy provider. Never `dead` an `origin=operator` event: after N model misses projectd posts a template reply, keeps the event queued for the real answer, and marks it `auto_answered_at` |
| HB2 | Major | 01 K3, §2.2 | S9.2, S6.1/6.4: K3 dispatches one event at a time. Operator corrections are handled after the action they correct, and a poison message blocks later ones during degraded retries | K3 coalesces every queued `origin=operator` event into one dispatch (D ⊆ A; `reply.event_ids` already allows 50). In degraded/backoff, after 2 failed retries isolate the oldest event and deliver the others first |
| HB3 | Major | 01 §2.2, K6, §5.2 | S6.3-6.4: the degraded template answers only *new* messages, so M1 and M2 pending at entry get nothing. The K6 post "did not get an answer; retrying" repeats on every failure and backoff retry | On degraded entry, template-answer every unacked operator event once (`auto_answered_at`). Post the K6 notice at most once per event |
| HB4 | Major | 01 K4b/K6, §2.2, §2.3, §3.6, D20 | S3.2, S3.4, S5.3: provider/transport error stops count as coordinator misses and failures, so a provider outage enters degraded. A thread's first no-progress provider stop spends a counted restart (contradicts D20 "no restart burn"). After the fault clears, degraded backoff delays recovery by up to 10 min | Classify a provider/transport error run end (any role, last `message_end`) before K4b, K6 and §3.6: it feeds only `provider_error_streak` / `provider_down`. It is never a coordinator failure and never counted. On `int.fault_clear`, reset backoff and dispatch the coordinator at once |
| HB5 | Major | 01 §1.2 FS-6, §3.6, §2.3 | S3.2-3.3: no state is given for a free-resume wait (30 s / 2 min / 5 min) or for running threads while `provider_down` pauses dispatch. A `running/settled` child that holds a slot for 20 min breaks FS-6, and the slot stays busy | A delay longer than one tick → stop the child (clean end) → `ready` with `events.available_at = now + delay` (not counted, slot freed). While a fault is set, threads that end a run go `ready` the same way |
| HB6 | Minor | 01 §2.3, 04 `faults.probe_backoff` | S3.6: probe success is undefined (`agent_start` arrives before a 529), and the 1/2/5/10 min ladder notices a 20 min outage's end only at about 28 min | Success = a `turn_end` with usage or a `message_end` with no error. After the ladder, keep probing every 10 min at most; state the worst-case detection lag |
| HB7 | Major | 01 T18, §1.5, §5.3; M-G4c | S1 variant: when co escalates the ticket with a non-blocking card or `reply(kind=question)`, T18 still creates a projectd card 30 min after the digest delivery. The op is asked the same thing twice (G4 "a decision is asked once") | Add `ticket_id?` to `decision_request` and `reply.refs`. A card or question tied to the ticket stops `tm.wait_expiry`. T18 fires only when no open card or question names the ticket |
| HB8 | Major | 01 T22, T19, O5, §1.5 | S1.7, S1.9: a blocking card does not settle the ticket that caused it. The ticket stays `open`, so a later `report(waiting)` passes the `E_NO_OBLIGATION` check on a dead question → O5 → `waiting_coordinator(ask)`. co is never told the card was answered | Link the card to the thread's open ticket(s). T19 marks them `satisfied` with the answer (one inbox event) and adds a digest hint "card D answered: option X" |
| HB9 | Major | 02 §7.1 (`decision_request` = DB tool call), 04 §0 `messages.kind`, §3 `replies.pull` | S1.7: a card writes only a `decisions` row. `pp chat`/`pp inbox` pull `messages` only, so the question never appears in the operator's stream. G4 treats `decision_request` as a visible response | `decision_request`, projectd cards and card reminders write `messages(dir='out', kind='card', ref decision_id)` + push `outbox` in the same txn. Add `card` to `messages.kind` |
| HB10 | Major | 01 T19, §1.6, T18, T25; 02 `threads` DDL; 04 §3 `decision.answer` | S4.5: projectd card options have no defined effect. "Extend" does not move `deadline_ms`, so R8 fires on the next tick and the same card returns. "Raise by $N" has no per-thread cap column. "Re-brief by text" cannot carry text (`{decision_id, option}`). "Cancel" via T19 skips T24's `collect` and obligation cleanup | Give each projectd card kind an option → action table in T19: extend → `deadline_ms += 50 %`, `extensions + 1`; raise → new `threads.cost_cap_micros`; re-brief → `decision.answer{text}` / `pp decide --text`; cancel → run T24 |
| HB11 | Major | 01 O1/O2/T24, 02 §5 `collect`, §7.1 | S1.10, S7.3: (a) `done`/`cancelled` commits in T-run-end, and the `worktree_snapshot` op is written in a later txn. A kill -9 between them leaves no pending op, the snapshot is never taken, and `pp deliver` pushes without the uncommitted work. (b) `collect` runs while pi and its shell groups may still write (git `index.lock`, `nohup.out`) | Insert the `worktree_snapshot` op `pending` in the same txn as the terminal state. Run it only after `int.reaped`. The startup reconciler then finishes it |
| HB12 | Major | 02 §7.1 `thread_start`, 01 T1/T2/T4, 04 §2 (30 s package timeout) | S1.3: the Txn1 `threads` row has no 01 state. If it is `queued`, a tick can admit it before the worktree exists → spawn `cwd` ENOENT → T4 `int.fault_set(config)`, a project-wide fault. A failed `worktree add` leaves an orphan thread row. A slow add (> 30 s) loops `E_UNAVAILABLE` retries through the coordinator's 30-turn cap | Insert as `queued` with `state_cause='workspace_creating'`. T2 requires workspace `active`. On add failure → thread `failed` + notice. Give `thread_start` its own package timeout (e.g. 5 min), or return at once with `workspace.status='creating'` |
| HB13 | Major | 02 §4 step 6 `worktree_create` | S2(b).1: a kill mid-`git worktree add` leaves the path registered on the branch with a partial checkout. The probe calls it `done`, so missing files become deletions in the thread's commits and the snapshot | Proven done = path on branch **and** `git -C <path> status --porcelain` empty **and** no `locked` marker. Otherwise `git worktree remove --force`, `prune`, then add again at the same deterministic path |
| HB14 | Major | 02 §4 step 6 `branch_push` vs 02 §5 and D39/FB25 | S2(c).2: the reconciler "runs again" a push at startup, which contradicts "never at startup" and can race an orphan push on macOS. The operator whose `pp deliver` died gets no outcome | Proven not done → op `failed` + notice "delivery of t1 interrupted; run `pp deliver t1`". Proven done → notice "t1 delivered: <sha>". Never push at startup |
| HB15 | Major | 03 §4.1, §4.4, 02 §3 | S7.2: after `cmd &` the shell leader exits and the group lives on. Signalling a leaderless group is allowed only "to finish a kill already in progress" under continuous observation, and alive rows are not observed. Cancel or run end may refuse to kill the daemon → reap never confirms → `unkillable` → slot held until `pp run forget` | Poll `kill(-pgid,0)` for every `alive` row each tick, so a group registered this boot is continuously observed (a pgid is not reused while its group is non-empty). Allow `killTree` to signal such groups. Rows from earlier boots stay `stale` |
| HB16 | Minor | 03 §2.1 step 2, 01 §3.5 step 4 | S7.3: a `shell_start` that arrives while `pending_action` is set is committed and acked, so a new command starts mid-stop and may miss the 4a/4b signal list | When `pending_action` is set, answer `shell_start` with an error (the package kills the group). Step 4c re-reads the `alive` rows |
| HB17 | Major | 01 T24, §3.4-§3.5, 02 §7.1 `stop_run` | S7.3: `stop_run(cancel)` needs CAS `pending_action` NULL → cancel. When a ladder action is in flight the CAS fails, yet T24 commits `cancelled`. The old successor (resume → respawn `--session`) can then run on a cancelled thread: a double action | A cancel CAS-replaces any successor with `cancel` (the ABORT-OWNER keeps the child). `int.action_done` re-reads the thread state and drops a successor whose thread is terminal |
| HB18 | Major | 01 O1/O2, T21 (no `queued`/`ready`/`running` row for `thread_send`), §3.4 | S1.10: a `thread_send` or `operator_attached` event queued for a running thread is lost when that run ends `report(done)`. The thread is terminal, the event stays `queued` forever, and nobody is told | At O1/O2 with undelivered inbox events: dispatch once more ("a message arrived before you finished: confirm done or continue"), or mark them `superseded` with a hint and an operator line "t1 finished before reading X; use follows". Add `thread_send` rows for `queued`/`ready`/`running` |
| HB19 | Major | 01 §5.1 (O2 row), §4, D17 | S1.11: `report(failed)` reaches the operator only through the digest. co may ack the digest with `no_reply_needed`, and the projectd template applies only "if degraded or the digest is unacked", so a terminal failure is never posted (G3) | projectd always posts "t1 failed: summary" directly at O2 (like T12). Alternatively `no_reply_needed` cannot ack a digest that has a `failed` member |
| HB20 | Minor | 01 §1.6, R8 | S4.3: granting the automatic extension runs `stop_run(resume)` and aborts a live run for nothing (lost turn, cost, a resume that depends on S9) | On extension, bump `deadline_ms` in place and audit. No action, no abort. Reset R8c for the new period |
| HB21 | Major | 01 §7, R7 (coordinator), 02 cost guard | S8.1, S8.4: on a cap hit the coordinator "run finishes" with up to 30 more turns on the normal pool (overshoot > one turn; G6, FS-18). Reserve runs are checked against the project guard, so R7 fires on every reserve turn, and the reserve guard is unspecified | After a cap hit, a coordinator run serving an operator event continues on `pool='operator_reserve'` under the guard `reserve_used_24h < cost.operator_reserve`. Any other coordinator run ends after the current turn. Specify the reserve guard in 02 |
| HB22 | Minor | 01 T18, §5.3, §2.3, §7 | S8.4: while `capped` or under a project fault, digests are not dispatched, so the `waiting_coordinator` expiry (from delivery) never starts and the thread waits with no card | In `capped`/fault modes, apply D22 (`waiting_coordinator` → projectd card at once), or start the expiry at hint creation when the coordinator cannot be dispatched |
| HB23 | Minor | 01 §6, §3.2 (coordinator run deadline), §5 | S5.3-5.4: the coordinator's 10 min run deadline has no clock in §6. `tm.coord_idle`, `tm.retention` and push-lag alarms are not covered by the gap rule, so a suspend gives a false K6 or a false "push failing > 1 h" | Coordinator run deadline = active time (monotonic, gap-adjusted). The gap rule shifts every wall timer and the outbox lag clock by the gap |
| HB24 | Major | 03 §5 ("covered"), §1.5, §7.2-§7.3 | S10.1-10.2: for code threads only guidance stands between repo-context injection and `curl … \| sh`. A coordinator can launder repo text into a `brief`, which arrives with authority. 03 §5 still lists it as covered | Restate as guidance-only for code threads. Add a best-effort `tool_call` check that refuses pipe-to-shell (`\| sh`, `\| bash`, `bash <(curl`) with audit and an operator line. Coordinator prompt: text copied from repo/fetched content goes into a brief only as a quoted data block |
| HB25 | Minor | 04 §5 `pp deliver`, 01 T27, 02 §5 (snapshot cap) | S1.12: after the 7-day auto-close `pp deliver` is refused (`closed`) although the branch is kept. A thread whose snapshot was skipped by the cap is delivered without its uncommitted work and with no warning | Allow `deliver` on `closed` threads whose branch exists. `deliver.preview` warns "snapshot skipped: N uncommitted files not included" |
| HB26 | Minor | 03 §2 (factory awaits `welcome`), §2.1 step 4 | S2(a).1: if projectd dies while the package awaits `welcome`, the factory throws before the EOF-kill handler is installed. pi keeps running without the package until stdin EOF | Install the fd-3 EOF/err handler (exit within 5 s) before awaiting `welcome`. Add it to S22 |
| HB27 | Minor | 03 §2.1, S7/S8 | S7.1: `nohup server &` with no redirect holds the shell's stdout pipe, so the bash tool may block until the 10 min clamp (and the per-tool rung near it) | Spike: does pi's bash resolve on shell exit or on pipe close? If on pipe close, the override resolves on `shell_exit` + 2 s and destroys the pipes. Thread prompt: redirect output of background jobs |

**Counts:** 1 Blocker, 19 Major, 7 Minor (27).

**Top 3:** HB1 (operator events go `dead` through infra retries, so G4 fails in an outage or crash loop), HB4 + HB5 (a
provider outage is counted as coordinator failure, and threads have no defined state or slot while they wait), HB11 (the
deliverable snapshot is not atomic with `done` and races the live child).

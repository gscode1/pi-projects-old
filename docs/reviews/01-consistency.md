# Review 01: internal consistency and errors (prd.md rev 2)

Lens: contradictions between sections, scope drift, numeric conflicts, glossary and naming, prompts against
enforced rules, broken references, and traceability. Security depth and pi API feasibility are out of scope.
Line numbers refer to `prd.md` as of 2026-11-29 (624 lines).

**Counts:** 6 Blocker, 19 Major, 17 Minor (42 findings).

---

## Blockers

### C1. The report-state to thread-state mapping is undefined, and the vocabularies do not match
- **Where:** §3.3 L88–98, §3.2 L75, §6.3 L288, §9.3 L495
- **Snippet:** §9.3 "state: working, waiting, done or failed"; §6.3 "`report(state=unknown)`"; §3.3 states `queued … cancelled`
- **Problem:** `report(state)` takes `working | waiting | done | failed`, and the code also synthesises `unknown`.
  Thread states are a different set. Nothing defines:
  - what `report(working)` does. Does the child stay alive and hold its slot? Does `projectd` prompt it again? Which state is it in?
  - how `report(waiting)` becomes `waiting_timer` (a `wake_me` is pending), `waiting_coordinator` (an `ask_coordinator`
    ticket is open), or something else when neither is pending;
  - what state `unknown` puts the thread in. "then treat as idle" names no state.
  Since `projectd` "sets [states] from reports", the core state machine cannot be implemented as written.
- **Fix:** Add a transition table: (current state, event or report state, pending ticket/timer) → next state, process
  action, slot action. Either define `working` as "continue: `projectd` sends a continue prompt and the thread stays
  `running`", or remove it. Map `unknown` to `stalled`, or to `waiting_coordinator` with the cause "no report".
  Reject `report(waiting)` when no ticket or timer is pending.

### C2. The irreversible gate has no consumer in v1, yet the prompts and the example call it enforced
- **Where:** §3.3 L86, §8.4 L423–427, §7.3 L382, §9.1 L440, §9.3 L508–509, §4 S5/F7, §12 L540
- **Snippet:** §9.1 "prod only through the deploy tool with my approval card. (enforced: named tool + card)"; §9.3
  "Irreversible steps exist only as named tools … Do not attempt them through bash."
- **Problem:**
  - The named tools (`pr_merge`, `deploy`, `send_email`) and the `prod` type are v1.1 (§3.3, §12).
  - The v1 thread tool set (§7.3) contains no named irreversible tool.
  - v1 `code` threads have full `bash`, so `gh pr merge` or `git push` are possible.
  - S5 and F7 are v1 "Must [code]" requirements for machinery that nothing in v1 calls.
  - The §9 prompts state as fact something that is false in v1, and §9.1 labels it *(enforced)*. That repeats the
    exact issue §16 L620 claims to have fixed ("Prompts did not match the enforced rules").
- **Fix:** Either ship at least one named irreversible tool in v1 (for example `pr_merge`) and add it to §7.3 and §12,
  or move S5 and the irreversible half of F7 to v1.1. In both cases, reword §9.3 for v1 ("there are no approved
  irreversible tools in v1; do not merge, deploy or send externally; ask the coordinator") and drop the *(enforced)*
  label from the prod line in §9.1, or mark it v1.1.

### C3. The thread launch argv contradicts the launch contract and the review-log fix
- **Where:** §7.2 L365–367, §3.5 L130–131, §16 L606
- **Snippet:** §7.2 code row "`--mode rpc -ne -e <pi-projects> -na --tools <built-ins>,<role tools> …`"; §16 "Launch contract
  §7.2 (`-ne`, `--no-mcp`, `-nc`, `-na`); repo context files as fenced data"
- **Problem:**
  - The `code` thread argv has no `--no-mcp` and no `-nc`. The `readonly` argv has no `-nc` (or `-ns`).
  - So pi will load user MCP servers and repo `AGENTS.md`/`CLAUDE.md` natively, as trusted system context, in threads.
    That contradicts §3.5 precedence ("treated as fenced data") and the §16 claim.
  - "user MCP servers … only through an explicit opt-in list" cannot hold without `--no-mcp` plus a re-add mechanism.
- **Fix:** Give every role `--no-mcp -nc`, plus `-ns` if that is the intent. Add opt-in MCP as explicit extra args.
  State how context files are read and fenced (for example, the extension injects them as a fenced section). Add an
  invariant test: "no repo context file appears unfenced in a thread system prompt".

### C4. `readonly` threads get `job_start(cmd)`, which is arbitrary command execution
- **Where:** §3.3 L85, §7.2 L366, §7.3 L382, §3.9 L179
- **Snippet:** §3.3 "`readonly` (… no `bash`)"; §7.3 Thread: "Built-ins per type; … `job_start/status` …"
- **Problem:** The thread tool row applies to all types, so a `readonly` thread can run any shell command through
  `job_start`. That breaks the type's defining property and the invariant in §7.2. `wake_me`/`job_status` "with a
  target such as a PR URL" also assumes command execution that readonly threads do not have.
- **Fix:** Split the §7.3 row per type: `readonly` gets no `job_start`. Add the per-type tool list to the S3 invariant test.

### C5. A memory reserved prefix needs a "nonce-decided card", but nonce cards exist only for irreversible decisions
- **Where:** §3.4 L116–117, §3.7 L149–153, §8.4 L423–426
- **Snippet:** "Reserved prefixes … need a nonce-decided card before `projectd` commits them"; "`projectd` sets `irreversible` … when the decision gates a named irreversible tool"
- **Problem:** Nonce-only resolution applies only to cards marked `irreversible`. That flag comes only from the
  named-tool registry, and `memory_set` is not in it. As written, a `policy/` write gets a reversible card that
  `decision_close` can close from an operator message, which is the bypass the rule exists to prevent. The nonce
  binding is also defined over `(tool, args digest)`, and how `memory_set(key, value, expectedRevision)` is digested
  is unspecified.
- **Fix:** Add `memory_set` on reserved prefixes to the irreversible registry (or a "nonce-required" class), and
  define the args digest as `(key, value)`. State this in §3.4, §3.7 and §8.4.

### C6. The memory save nudge conflicts with `terminate: true` and the one-shot nudge counter
- **Where:** §3.4 L122–123, §6.4 L306–311
- **Snippet:** "the run ends with a nudge (one continuation) asking 'durable fact? save it or say none'"; "These tools return `terminate: true`, so the run ends on them"; "The counter is per run, so the nudge fires once."
- **Problem:**
  - Two different nudges (missing visible action, and memory save) share one `agent_before_settle` hook and one
    per-run counter "that fires once".
  - The save nudge has to fire after `reply` has already ended the run with `terminate: true`. That either starts
    another turn after the terminal action, or needs a new run, and a new run then needs a visible action with event
    ids that are already acked.
  - "say none" has no tool.
  As written, either the save reminder never fires or it breaks the run-end contract.
- **Fix:** Pick one mechanism:
  - (a) require a `memory_note: none | <keys>` field on `reply`/`no_reply_needed`, checked by `projectd`; or
  - (b) run the save prompt as a separate, projectd-initiated coordinator run whose visible action is
    `memory_set` or a new `memory_none` tool.
  Then remove the conflicting sentence from §3.4.

---

## Major

### C7. Two different triggers for the coordinator's degraded mode
- **Where:** §6.4 L314–315, §6.5 L326–328
- **Snippet:** §6.4 "A second miss puts the coordinator in degraded mode."; §6.5 "if the coordinator fails twice in 10 min"
- **Problem:** "Second miss" (no time bound, possibly per event) and "fails twice in 10 min" are different rules. Nothing
  defines what counts as a "fail" (a miss, a crash, a ladder rung, a rotation). The way out of degraded mode is also
  undefined: when the capped backoff retry succeeds, which events are redelivered? The backoff values are not given.
- **Fix:** Define one counter: coordinator failures = run-end misses + crashes + ladder aborts, with 2 within 10 min →
  degraded. Give the backoff (for example 1, 2, 5, 10 min, capped at 10) and the exit condition ("one run that passes
  the contract → normal; redeliver unacked events from the outbox").

### C8. The thread ladder is applied to the coordinator, but several rungs make no sense for it
- **Where:** §4 L7 L222, §6.5 L322, §6.2 L273, §6.3 L288/292
- **Snippet:** "The coordinator gets the same ladder"; "Turn cap or token cap → … `waiting_coordinator`"; "settled without a valid `report`"
- **Problem:** The coordinator has no `report` tool, no `waiting_coordinator` state and no deadline-extend offer. Its
  "Restarts" entry is "Rotate", not a number. Its 10 min "Deadline per run" is listed, but nothing says what happens
  when it is hit (§6.2 L276 only covers threads). Applied literally, "the same ladder" is ambiguous.
- **Fix:** Add a coordinator column or table to §6.3: no event or no progress → abort → rotate; turn, deadline or
  token cap → abort → rotate + redeliver; pgid dead → respawn; N failures → degraded (see C7).

### C9. The deadline offer "extend" cannot be done with any tool
- **Where:** §6.2 L276–277, §6.3 L298–299, §7.3 L381, §9.2 L478
- **Snippet:** "goes to `waiting_coordinator` with the offer 'extend, re-brief or cancel'"; "The coordinator cannot reset counters."
- **Problem:** No `thread_extend` tool exists. Extending a deadline is a form of resetting a counter, which is
  forbidden. "Re-brief" is not a tool either (perhaps `thread_send` or `thread_restart`). The same applies to turn and
  token caps that land in `waiting_coordinator`.
- **Fix:** Add `thread_extend(thread_id, factor)` with code limits (for example at most 2 extensions, each up to 1×
  the base deadline, each audited), or route "extend" through an operator decision card. Map "re-brief" to a named tool.

### C10. Reply suppression can suppress the answer to an operator message (G4 violated)
- **Where:** §2 G4 L44, §3.6 L142–144
- **Snippet:** "After two operator-facing replies in a row with no ask and no outcome, the next one is downgraded to a checklist update."
- **Problem:** A run that answers an `origin=operator` event with `kind=info` (for example a status question) can be
  downgraded to a checklist update. The operator then gets no visible response, which contradicts G4 and §6.4.
  "Checklist update" is also undefined for the coordinator: whose checklist, and is it shown to the operator?
- **Fix:** Exempt replies whose `event_ids` include an `origin=operator` event. Apply suppression only to replies
  triggered by digests, thread hints or timers. Define where a "checklist update" is shown.

### C11. The presence states leave a gap between 10 and 30 minutes
- **Where:** §3.8 L166–167, §3.6 L138–139
- **Snippet:** "**Present** (seen in the last 10 min) … **Away** (no activity for 30 min)"
- **Problem:** Between 10 and 30 min the operator is neither present nor away. The batch window, the reply length and
  the push policy are all undefined there. §3.6 uses only the two states.
- **Fix:** Use a single threshold (away = 10 min), or name the middle state ("idle") and give its window and push policy.

### C12. Digest buffering eats into the 30 min `waiting_coordinator` expiry; the digest audience is unclear
- **Where:** §3.6 L137–140, §3.3 L95, §3.8 L168, §6.3 L282
- **Snippet:** "flushes on `done`, `failed`, `waiting_operator` or a waiting-state expiry. Otherwise … 15 min when away"
- **Problem:**
  - An `ask_coordinator` (→ `waiting_coordinator`) is not a flush trigger. While the operator is away it can sit up to
    15 min in the buffer, half of its 30 min expiry, before the coordinator even sees it.
  - Ladder hints ("every rung … sends a hint to the coordinator") are not said to bypass the digest either.
  - Flushing on `waiting_operator` is odd: that state is caused by the coordinator's own `decision_request`.
  - "Digest" is used for two things: a coordinator-facing batch event (§3.6) and the operator-facing "catch-up
    digest" (§3.7 L159, §3.8 L168).
- **Fix:** Flush immediately on `ask_coordinator`, ladder hints and deadline or cap offers. Start the 30 min expiry at
  delivery to the coordinator, not at the ask. Drop `waiting_operator` as a flush trigger (or explain it). Rename the
  operator-facing one to "catch-up summary".

### C13. "The coordinator keeps working on the recommended option", but the thread is parked
- **Where:** §3.7 L158–161, §3.3 L96, §9.2 L474
- **Snippet:** "The thread stays in `waiting_operator`." / "The coordinator keeps working on the recommended option when it is reversible."
- **Problem:** The coordinator does no long work (§3.1 L58), and the thread is in `waiting_operator`, with no process
  and no slot. So nobody can "keep working". Either the thread must keep running (and the state is not
  `waiting_operator`), or the sentence is wrong.
- **Fix:** Define: for a reversible card with a recommendation, the thread stays `running` on the recommended option
  and the card is advisory (a new flag such as `proceeding_on_recommended`). Only blocking cards put the thread in
  `waiting_operator`. Update §3.3, §3.7 and §9.2.

### C14. A `decision_request` against a running thread is undefined
- **Where:** §3.3 L96, §3.7 L148
- **Snippet:** "`waiting_operator` | The coordinator raised a decision for this thread | No / no"
- **Problem:** `decision_request(…, thread_id?)` can target a thread in any state. If the thread is `running`, the
  doc does not say whether `projectd` aborts it, waits for its run to end, or leaves it running. Nor does it say what
  happens to `waiting_coordinator` and its 30 min expiry when the coordinator escalates by raising a card.
- **Fix:** Allow `thread_id` only when the thread is in `waiting_coordinator` (the normal path). Otherwise the card
  takes effect at the thread's next `report`. Spell this out in the transition table (C1).

### C15. The effect of a waiting-state expiry is undefined (`queued` 24 h, `waiting_timer` grace, `waiting_coordinator` 30 min)
- **Where:** §3.3 L92–95
- **Snippet:** "24 h → operator notice"; "Timer + 10 min grace"; "30 min → escalate to operator directly"
- **Problem:** No resulting state is given for any expiry. What happens when the grace for `waiting_timer` passes, if
  the timer delivery failed? After escalating to the operator, is the thread `waiting_operator`? Does a queued thread
  stay queued after the notice? Leaving a waiting state "needs a free slot", and the resulting state when no slot is
  free (back to `queued`?) is also undefined. `queued` is only "Set by `thread_start` past `max_running`".
- **Fix:** Add the post-expiry state and action to each row. Add "re-queued (resume)" as a way into `queued`, with
  priority over new starts.

### C16. `done` is terminal, but the operator can "ask for changes"; "close" is not a state
- **Where:** §3.2 L80–81, §3.3 L98
- **Snippet:** "The coordinator tells the operator, who closes the thread or asks for changes."
- **Problem:** There is no `closed` state and no transition out of `done`, and no tool reopens a thread
  (`thread_send` to a `done` thread is unspecified). `done` already kills the process group.
- **Fix:** Either add `done → running` via `thread_send` (resume from the session file, consumes a slot, deadline
  reset audited), or say "changes = new thread linked to the old one". Define what "close" does (archive, delete the
  worktree?).

### C17. The token-cap periods contradict each other inside C1
- **Where:** §4 C1 L231, §2 G6 L45, §12 L540, §6.5 L324
- **Snippet:** "Token caps per thread type and per project per day … Per-day caps are v1.1."
- **Problem:** The same row requires per-day caps and defers them. With per-day caps removed, the v1 period of the
  per-project cap is undefined (lifetime? per run?). §6.5 rotates the coordinator at 80 % "of its budget", and no
  coordinator budget is defined. The behaviour at 100 % differs between per-thread (ladder abort, §6.3) and
  per-project ("stop new starts"), and that is not reconciled.
- **Fix:** v1: per-thread cap (abort → `waiting_coordinator`) and a per-project lifetime or rolling cap (warn at 80 %,
  stop new starts at 100 %). v1.1: per-day. Define a coordinator per-rotation budget.

### C18. The `wake_me` backoff is keyed on a target "state change" that `projectd` cannot observe
- **Where:** §3.9 L173–176
- **Snippet:** "After 4 checks with no state change of the target, `projectd` itself tells the operator"
- **Problem:** `projectd` runs no LLM and has no PR or CI integration, so it cannot see whether a PR URL's state
  changed. It is also unclear whether code backoff overrides the agent's `in | at`, and what happens after the fourth
  check (keep going at 40 min? park?). With deadlines paused during waits, a thread can wait forever.
- **Fix:** Define "no state change" as "the thread called `wake_me` again with the same `target` and reported
  `waiting`". State that code clamps `in` to at least the backoff step. After the 4th check, move the thread to
  `waiting_coordinator` (or `waiting_operator`) with a cause.

### C19. `wake_me` for the coordinator requires `report(waiting)`, which the coordinator does not have
- **Where:** §3.9 L173–174, §7.3 L381
- **Snippet:** "An agent … calls `wake_me(in | at, target)` … and then ends the run with `report(waiting)`."
- **Problem:** The coordinator has `wake_me` but no `report`. Its runs end on visible actions, and it has no waiting
  state.
- **Fix:** Define coordinator `wake_me` as "schedule a `origin=timer` event to the coordinator; end the run with
  `no_reply_needed`". Add `timer` (and `projectd`/`watchdog`) to the origin list (C27).

### C20. "Checkpoint" is used in recovery but never defined
- **Where:** §5 L242, §6.3 L295–296, §13 L550
- **Snippet:** "It contains the checkpoint … and the tool calls already completed after the checkpoint"
- **Problem:** No tool, table, writer or format exists for a checkpoint. Possible meanings are the last `report`, the
  last git commit (§9.3 L498) or a session-file offset. Resume correctness depends on it.
- **Fix:** Define it, for example "checkpoint = the last accepted `report` (summary, next) + HEAD sha + the session-file
  entry id at that point". Store it in `thread_runs` and list it in §7.4.

### C21. What counts as a "restart" is unclear; a restart of `projectd` can exhaust restart caps
- **Where:** §6.2 L271–272, §6.3 L286–290, §6.3 L300–302
- **Snippet:** "`pgid` dead | … Counts as a restart"; other rungs say "→ resume" without saying so
- **Problem:** Only the pgid-dead rung says it counts. The abort → resume rungs and the startup reap → resume (§6.3
  L301, §14 step 3) are silent. `readonly` has a cap of 1, so one `projectd` restart plus one real crash would fail
  every readonly thread.
- **Fix:** State per rung whether it counts. Exclude resumes caused by `projectd` itself (startup reap, suspend recovery).

### C22. The §6.2 "Start window" limit has no ladder rung
- **Where:** §6.2 L269–272, §6.3
- **Snippet:** "Start window | 5 min | 10 min"
- **Problem:** No condition in §6.3 handles "child spawned but no `agent_start` or first event within the start window".
- **Fix:** Add a rung: start window passed with no first event → kill group → respawn (counts as a restart).

### C23. G3 "no silent stalls" is contradicted by the documented silent-outage gap and by hint-only rungs
- **Where:** §2 G3 L42, §6.3 L282, §6.5 L330–331
- **Snippet:** G3 "Every failure path ends in an operator-visible message sent by `projectd` itself."; §6.5 "Without one, a total outage of `projectd` is silent"; §6.3 "Every rung … sends a hint to the coordinator"
- **Problem:** Most rungs notify only the coordinator. If the coordinator does not relay the hint (degraded, or
  suppressed per C10), the operator sees nothing. The `projectd` outage gap is acknowledged in §6.5 but not in G3.
- **Fix:** Reword G3 to "every *terminal* failure path (failed, cancelled by watchdog, expiry, degraded)" and add "a
  total outage of `projectd` is detected only with the optional external ping". Make terminal rungs post to the
  operator directly.

### C24. The spike includes Rex, which is v1.1
- **Where:** §14 L572, §1 L30–31, §12 L540
- **Snippet:** "5. A smoke check with the Rex plugin and without it."
- **Problem:** Rex moved to v1.1 in rev 2 (§16 L611), and no plugin exists at spike time. This is leftover scope.
- **Fix:** Replace it with "F9 check: the core passes the spike scenario with no plugin loaded", or drop the step.

### C25. Quiet hours (v1.1) are relied on in the v1 body
- **Where:** §3.3 L100, §3.8 L169, §3.10 L195, §12 L540
- **Snippet:** "The deadline clock **pauses** in `waiting_*` states and during quiet hours."
- **Problem:** L4 and the §3.3 rules are v1, but quiet hours are v1.1. Either v1 implements the quiet-hours pause or
  the sentence is wrong for v1.
- **Fix:** Add "(v1.1)" to the quiet-hours clause in §3.3.

### C26. The referenced source documents are absent; the PRD depends on them
- **Where:** L9–12, §8.3 L415
- **Snippet:** "[decisions/orchestrator-stack.md](../decisions/orchestrator-stack.md) rev 2"; "the rules from orchestrator-stack.md apply"
- **Problem:** `../decisions/orchestrator-stack.md`, `../decisions/mcp-events.md` and
  `pi-projects-orchestrator-design.md` do not exist in this folder or its parent (checked). Content the PRD depends on:
  - **orchestrator-stack.md:** the Telegram rules (partly inlined in §8.3, but "apply" defers to the source), the
    outbox and typed-envelope schema (origin enum, envelope fields), approval and cap semantics, the original watchdog
    ladder.
  - **mcp-events.md:** trigger dedup. Note the naming drift: `sourceEventId` (L11) vs `source_event_id` (L181).
  - **pi-projects-orchestrator-design.md:** the rationale for the pi runtime choice, the Rex integration design, and
    prior-art details (§10, §11).
  - The operator's requirements thread ("Choose orchestrator tools and frameworks") is not linkable at all.
  The only in-document anchor, `#16-review-log`, resolves correctly.
- **Fix:** Copy the needed normative content into the PRD (envelope schema, origin enum, Telegram rules) or add the
  files. Mark the rest "background, non-normative". Use one spelling, `source_event_id`.

### C27. The origin enum is never defined, but S1 makes authority depend on it
- **Where:** §3.2 L69, §3.3 L107, §3.9 L181, §4 S1 L225, §9.2 L453
- **Snippet:** values used: `operator`, `operator_attached`, `trigger`
- **Problem:** There is no origin for thread reports, watchdog or ladder hints, timers, digests or `projectd` system
  messages. The coordinator prompt says only `operator` has authority, but it cannot tell a `projectd` ladder notice
  (which it must act on with restricted tools) from thread text.
- **Fix:** Define the enum in one place: `operator | operator_attached | thread | projectd | timer | trigger`. Give
  each one's authority and fencing rule, and reference it from S1 and §9.2.

### C28. No acceptance criteria for most requirements; goals only partly traced
- **Where:** §4 (whole table), §2, §14
- **Problem:** §4 has no acceptance or verification column. The §14 spike covers F1–F3, L1–L5, S3, part of F7 and
  part of L8, but nothing verifies F4 (memory caps, 409, reserved prefix), F5 (hash pin), F6, the F7 nonce path, F8
  suppression, F10 backoff and jobs, L6 idempotency, L9 suspend, S4, S6, C1, O1 or O2. F9 says "passes every test",
  and no test set is named.
  Goal tracing:
  - G1 ("works on any model pi supports") has no requirement or test beyond the faux provider.
  - G5 ("Windows via WSL", "no terminal multiplexer") has no requirement or test.
  - G2 (coordinator responsive) has no measurable target (for example "operator message answered within N s while
    threads run") and no priority rule for operator events over digests in the one-event queue.
- **Fix:** Add a "Verified by" column (spike step / unit / integration / manual). Add a G→requirement trace row under
  §2. Add an operator-event priority rule to F3.

### C29. `stalled` is listed as a state, but only one rung sets it; Rex maps it
- **Where:** §3.3 L97, §6.3 L286, §10 L520
- **Snippet:** "`stalled` | Watchdog only | — | — | Ladder (§6.3)"
- **Problem:** Only "`pgid` dead" sets `stalled`, and it immediately resumes. Hung-provider, no-progress and
  open-tool rungs leave the thread `running`. So `stalled` is transient and unobservable, and its "holds slot" and
  "idle" cells are "—".
- **Fix:** Either set `stalled` for the whole span from the first ladder rung until the resume (holds a slot, and the
  deadline keeps running?), or remove it and use an `open_rung` attribute.

---

## Minor

### C30. Coordinator visible-action tool signatures are incomplete
- **Where:** §3.7 L148, §6.4 L306–307, §7.3 L381
- **Problem:** §6.4 says every visible action takes `event_ids`, but `decision_request(...)` in §3.7 and the bare
  `react`/`no_reply_needed` in §7.3 have none. `react` is never defined (react to what, on which channel?).
  `time_sensitive` has no parameter, and nothing says who sets it.
- **Fix:** Give full signatures in §7.3, including `event_ids`, `time_sensitive` (bounded, for example a 1–24 h
  expiry) and the `react` semantics.

### C31. Ladder-response tools are not visible actions
- **Where:** §6.3 L298, §6.4 L306, §9.2 L478
- **Problem:** A coordinator that answers a ladder hint with `thread_restart` will fail the run-end contract unless it
  also calls `no_reply_needed`. The prompt does not say so.
- **Fix:** Add to §9.2: "then end with `no_reply_needed(event_ids, reason)`".

### C32. The nonce binding tuple differs between sections
- **Where:** §3.7 L153 vs §8.4 L425
- **Snippet:** "`(decision_id, tool, args digest)`" vs "`(tool, args digest)`"
- **Fix:** Use one tuple, `(decision_id, tool, args digest)`, in both places.

### C33. Report summary limits disagree
- **Where:** §3.2 L77, §9.3 L496
- **Snippet:** "a summary of at most 1 KiB" vs "The summary is at most five lines"
- **Fix:** State the code limit (1 KiB, truncated with a marker) once, and keep the five lines as prompt guidance.

### C34. Tables and fields used in the text are missing from §7.4
- **Where:** §7.4 L386–388
- **Problem:** There is no store for thread fact proposals (`propose_fact`, a proposal id is a valid memory `source`),
  `ask_coordinator` tickets, checklists, the digest buffer, `operator_last_seen`/presence, the wake backoff state per
  `(thread_id, target)`, checkpoints (C20), or instructions hash. `acks` (table) duplicates L6's per-event
  `delivered_at/acked_at` (columns). `thread_runs(lock)` conflicts with §6.3 "a lock file per thread run".
- **Fix:** Add `proposals`, `tickets`, `checklists` (or columns), and put backoff state in `timers`. Pick acks-as-table
  or acks-as-columns. Say whether the lock is a file or a row.

### C35. `ask_coordinator` returns a ticket id that is never used
- **Where:** §3.3 L104, §3.2 L79, §7.3
- **Problem:** `thread_send` takes no ticket, so `projectd` cannot tell an answer (which clears `waiting_coordinator`)
  from a plain message.
- **Fix:** `thread_send(thread_id, text, ticket_id?)`. An answer with a matching ticket moves the thread out of
  `waiting_coordinator`.

### C36. Reminders stop after 24 h with no further rule
- **Where:** §3.7 L158
- **Snippet:** "Reminders back off (at 1 h, 4 h and 24 h)"
- **Fix:** Say "then daily" (or "then only in the catch-up summary"), and check it against the away push policy (§3.8).

### C37. Fields in the §6.2 limits table are undefined or ambiguous
- **Where:** §6.2, §3.3 L93, §6.6 L335
- **Problem:** The "Counts as idle?" column reads "Yes" for `running`, which is meant as "idle watchdog applies" (and
  is confusing). "Tick gap well over 30 s" has no threshold. A one-grace-window length is not given. There is no job
  `timeout` maximum.
- **Fix:** Rename the column to "Idle watchdog applies". Set the gap to more than 90 s, the grace to one idle window,
  and a job timeout maximum per type.

### C38. Several CLI commands are used but not in scope or effort
- **Where:** §3.5 L128 `pp instructions edit`, §6.5 L330 `pp watchdog`, §7.1 L356 "`pp` finds it from the cwd", §12 L536
- **Problem:** §12 lists only `pp chat/attach/status/doctor/init`. How `pp` maps a cwd (or a worktree) to a state-dir
  id is undefined, because the state dir is outside the tree. One `projectd` per project with systemd/launchd implies
  one unit per project, and that is not said.
- **Fix:** List all `pp` subcommands in §12. Define the cwd→project lookup (for example a registry in
  `$XDG_DATA_HOME/pi-projects/index`). State the unit-per-project model.

### C39. The effort total does not add up and omits items
- **Where:** §12 L533–539
- **Problem:** The rows sum to 6.5–7 weeks, or about 7.5–8.4 weeks with the 5–7 day spike. Whether "about 7–8 weeks"
  includes the spike is unclear. There is no line for the decision and nonce engine, degraded mode and rotation,
  reply suppression, the catch-up summary, checklists, `pp instructions edit`, or the jobs subsystem (only listed
  inside `projectd`).
- **Fix:** State "excluding spike" or "including spike", and add or assign the missing items.

### C40. "Compaction" means two things
- **Where:** §3.4 L124 (weekly memory compaction), §6.1/§6.5 (pi context compaction), §12 L540 "compaction" v1.1
- **Fix:** Say "memory compaction" in §3.4 and §12, and "context compaction" in §6.

### C41. `pp attach` input to a thread with no process is undefined
- **Where:** §3.3 L106–107, §3.10 L190
- **Problem:** Threads in `waiting_*` or `queued` have no child process. Does attach input spawn one (using a slot) or
  queue it? Separately, the threat model says the operator-socket ancestry check rejects descendants of children, and
  how `projectd`-owned `job_start` processes are classified, and whether cancel kills them (they are not in the
  thread's pgid), is unspecified (§3.9, §6.3 L300, §8.2 L404).
- **Fix:** Attach input to a non-running thread is stored as an event and delivered on the next resume. Jobs run in
  their own pgid, are recorded against the thread, are killed on cancel/done/failed, and are treated as descendants
  for socket checks.

### C42. Other small inconsistencies
- §3.4 L118 "a stale write gets `409`": HTTP vocabulary on a socket protocol. Name the error code.
- §4 S4 L228 "readable only by `projectd`'s files (mode 0600…)" is garbled. Write "stored in files readable only by
  the `projectd` user (mode 0600)".
- §3.8 heading "v1: basic, v1.1: full": only quiet hours is listed as the v1.1 part. Say so.
- §8.1 L399 calls isolation a "v1.1 option", and §12 L541 commits it to v1.1 with an estimate. Pick one.
- §5 L245 "`ThreadBackend` exists as the test seam" while §7 names only `RpcBackend` for both coordinator and
  threads. Say whether the coordinator also goes through `ThreadBackend`, or rename it `ChildBackend`.
- §7.3 the coordinator has `read/grep/find` but not `ls`, and its cwd is undefined. Say whether it reads the project
  folder.
- §9.1 L442 marks the type→model map *(enforced)*, but `thread_start(..., model?)` lets the coordinator override it.
  Say "default enforced; override audited".
- §6.5 L327 degraded mode "starts no new threads". Say whether queued threads (and resumes from waits) still start.
- §2 G1 "Install with `npm i -g pi-projects`" while O3 bundles `pi-coding-agent`. Fine, but G5 and §7.2 name
  `SO_PEERCRED` and sd_notify (Linux-only names) for a macOS target. Name the macOS mechanism, or say "peer
  credentials (platform-specific)".

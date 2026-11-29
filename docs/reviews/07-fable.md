# Review 07: independent senior review of rev 3 (Fable, 2026-11-29)

Read: `prd.md` rev 3, `plan.md`, `design/00-decisions.md` (D1-D53), `design/01`, `03`, `06` in full, `02` §1-§6,
`04` §1-§8, `05` §2, `reviews/00-consolidated.md` §4.3, `reviews/08-astra-2.md`. Not read line by line: the DDL
(02 §7) and reviews 01-06. One external check: `npm view` confirms `@earendil-works/pi-coding-agent@1.7.0` exists;
`@mariozechner/pi-coding-agent` is at 0.73.1.

## Verdict

**The architecture is right. Start M0 and M1 now. Do not start M3 until FB1-FB14 are folded in (about one day of doc
edits). The 12-week commitment is not credible for the scope as written.**

- **Right design:** a deterministic supervisor, one pi RPC process per child, a single-writer SQLite store with
  operation rows before effects, `run_gen` fencing with one actor per child, the fd-3 channel, never re-adopting
  children, and no auto-push. I would make the same calls. Rev 3 resolved the rev-2 blockers honestly, including the
  threat model.
- **Not ready as written:** one G4 hole in the run-end contract (FB1), and four behaviours that will hurt in daily use
  with real models and real providers (FB2, FB3, FB4, FB6).
- **Still over-built:** MCP opt-in, `time_sensitive` and advisory cards, budget reservations, the TTY gate with its
  test bypass, `systemd-notify`, `react`, `thread_retitle` and the thread turn cap serve none of G1-G6. Cutting them
  removes three spike probes, about ten config keys and several state branches.
- **Estimate:** my forecast for the scope as written is 15-16 weeks at P50 and 19 at P80. With the cuts below it is
  about 14 weeks at P50. This is judgement, not measurement; the M3 gate (FB10) is where it gets measured.
- **Evals:** T1/T2 answer "is the machine correct" well. The v1.0 slice of T3/T4 does not yet answer "did this prompt
  change make it better" (FB12, FB13).

Counts: 1 Blocker, 13 Major, 14 Minor.

## Findings

### Design risks and wrong decisions

**FB1. Blocker. 01 §4, §5.2; 04 §1.1; PRD §6.4. An operator message can be acked with no visible reply.**
- 01 §4 defines the ack set A to include `event_ids` of `thread_start/send/restart/cancel`, and passes the run when
  D ⊆ A "and every terminal tool's acks are valid for G4". The `thread_*` tools are not terminal, and `E_NEEDS_REPLY`
  is specified only for `react` and `no_reply_needed`. So `thread_start(event_ids=[operator message])` followed by a
  plain stop passes the check with nothing posted to the operator. This contradicts 01 §5.2 and D17.
- Related: the package nudge fires "when no terminal tool was accepted" (03 §2.2). For the coordinator the right
  condition is "a delivered id is still unacked"; otherwise a run that acked everything through `thread_send` is
  nudged for nothing, and a run that called `reply` for one of two events is not nudged.
- **Fix:** an `origin=operator` id is acked only by `reply` or `decision_request`. Any other tool that lists it gets
  `E_NEEDS_REPLY`. The `welcome` frame or tool results give the package the delivered ids and their ack state, and
  the nudge condition becomes "unacked delivered ids exist". Add a T2 test: `thread_start` with an operator id, then
  stop → `E_NEEDS_REPLY`, nudge, reply.

**FB2. Major. 01 §2.1 K6, §2.2; D16. A coordinator contract miss rotates the session and counts toward degraded mode.**
- Threads get a nudge plus one re-prompt (O7). The coordinator gets the nudge only; a miss is K6: kill, rotate, lose
  everything but the last 20 messages, and count one failure. Two failures in 10 minutes enter degraded mode with
  template answers.
- The most common real-model failure is a healthy session that ends with plain text instead of `reply`. With a
  weaker model (G1 says any model) a three-message burst will put the project into degraded mode.
- **Fix:** split K6. A run-end miss on a settled, live process gets one in-place re-prompt listing the unacked ids,
  not counted. A second consecutive miss, and every process or watchdog failure, rotates as today.

**FB3. Major. 01 §2.3, §3.6; D20. A provider outage fails a lone thread in about ten minutes.**
- `provider_down` needs two distinct children failing within 10 minutes. The common case is one thread running and an
  idle coordinator. That thread burns three free resumes (30 s, 2 min, 5 min) and two counted ones, then goes
  `failed`, which only the operator can revive. A 20-minute outage at night fails every single-thread project.
- **Fix:** also set the fault when one child has two consecutive provider or transport error stops with no progress
  between them. The existing probe backoff then handles recovery and no restart budget is burned.

**FB4. Major. 01 §7; D7; PRD G6. The cost cap is in dollars only and is over-built in the wrong place.**
- D7 says "token+$ cap"; 01 §7 guards on dollars only. A model with no price in pi's table (local models, custom
  `models.json`) reports $0 and never trips the cap. The default auth mode is `auth.json`, often a subscription
  login, where the dollar figure is notional. G6 is unenforced in both cases.
- The reservation machinery (`budget_reservations`, top-ups in steps, release on reap, R7 on a failed top-up) buys
  nothing over a plain check: the stated overshoot is "one turn per running child" either way, and projectd is a
  single synchronous writer with `max_running` 2.
- **Fix:** drop reservations and top-ups. Check `used_24h < cap` at admission and at every `turn_end`. Add
  `cost.project_token_cap` and `cost.thread_token_cap`; `pp init` requires them when any mapped model has no price,
  and `pp doctor` warns that dollars are notional under a subscription login. Keep the operator reserve.

**FB5. Major. 03 §3.1, §4.2; 04 §7.4; PRD G3 gaps. Children after projectd dies are underspecified.**
- On EOF at the child end, the package only fails in-flight role tools. pi exits on stdin EOF, but its orderly
  shutdown awaits `session.abort()`, which a tool can block (Astra 8). With no service manager nothing restarts
  projectd, so a child can keep running, editing the worktree and spending tokens with no cap and no watchdog.
- **Fix:** on agent-channel EOF the package SIGKILLs its shell groups and calls `process.exit` within 5 s, without
  waiting for pi's shutdown. Add an FS case: `kill -9` projectd with two live children and no restart → every pi
  process and shell group is gone within 30 s.

**FB6. Major. 04 §6 `threads.starts_initial`; D52. The thread-start budget is a lifetime counter.**
- 50 starts, then `thread_start` returns `E_OVER_LIMIT` until the operator runs `pp config set`. An active project
  reaches 50 in a few weeks. Exhaustion is not in the 01 §5.1 G3 table, so the operator learns of it only through the
  coordinator.
- **Fix:** make it a rolling window, `threads.starts_per_24h = 50`, and add a projectd post on first refusal.

**FB7. Major. 03 §6.1; 01 T19, T21; D10. `time_sensitive` expiry and advisory mode add states for no goal.**
- `time_sensitive` lets the coordinator set a 1-24 h timer after which projectd records the recommended option as
  the resolution. That is an LLM-chosen auto-answer, in a version whose only authority rule is "only the operator".
  It also makes card resolution a three-way race.
- Advisory mode is expressible without a mode: a card with no `thread_id` blocks nothing, and the coordinator
  relays the answer with `thread_send`.
- **Fix:** cut both from v1. Cards are blocking when they name a thread and non-blocking when they do not. Remove
  `tm.decision_expiry`, T21's advisory branch, `waits.time_sensitive_*` and the `mode` argument.

**FB8. Major. 03 §1.2, §1.4, §1.5, §2.1; D45. MCP opt-in for `code` threads does not belong in v1.**
- It is not in the §3.9 feature checklist. It costs a per-run `mcp.json`, a second argv shape, `tools_changed`
  re-checks, pgid registration by ppid scan on every tick, the env-leak rule and its flag, `pp thread mcp`, and
  probes S10c, S10d and S10e. The plan already lists it second on the descope ladder.
- **Fix:** cut it now. Every child gets `--no-mcp`. Remove D45, `listChildGroups`, `tools_changed`, `thread.mcp`
  and the three probes.

**FB14. Major. 03 §1.2; 04 §6 `packages.readonly_web`; PRD §3.3.1. Web tools for `readonly` threads are undefined.**
- The default is `[]`, so a "research" thread can only read the local repo. Which package provides web access, what
  its tool names are and how its output is fenced are not stated. A third-party extension is trusted code that can
  hold fd 3. The eval scenario "fetched page with a fake operator message" (06 §4.2) depends on such a tool.
- **Fix:** decide one of two. Either ship a minimal `web_fetch` in the `pi-projects` package (fenced, size-capped),
  or state that v1 `readonly` threads are repo-only and move the scenario to v1.1. I rule for the first only if it
  fits in one day; otherwise the second.

### Plan, sequencing and estimate

**FB9. Major. plan §2. The spike is 33 probes on two OSes in six days, and it blocks M1 for no reason.**
- Day 3 alone has nine probes, including cgroup scopes, an MCP server and pid reuse in a low-`pid_max` container.
  The harness, the faux provider and a probe package with the bash gate must exist first.
- M1 (scaffold, store, config, clock, codec) depends on no probe result.
- **Fix:** two stages. Stage A, the gate, is the probes that can change the architecture: S1, S2, S3, S5, S8, S8c,
  S8d, S9, S10, S12, S13, S15, S15b, S22. Stage B probes become the first test of their owning issue (S4, S6, S7,
  S8b, S10b, S11, S14, S15c, S15d, S16, S17, S18, S19, S20, S21). S10c-e and S16b disappear with FB8 and FB18. M1
  runs in parallel with stage A. Resolve the pi package name on day 0 (see FB27).

**FB10. Major. plan §1.4, K3. 12 weeks is not credible, and the M2 gate measures the wrong milestones.**
- 64 issues in 54 build days is 0.84 days per issue including review, CI on two OSes and T2 tests with real
  processes. M5 gives six days to the actor, eight rungs, `stop_run`, the restart budget, the resume prompt,
  startup recovery with five reconcilers, safe mode, clock gaps and ten fault cases at 10/10. M3 gives ten days to
  about a third of the system.
- The 0.5 factor assumes agents halve the work. They halve typing. The bottleneck here is integration and flaky
  process tests, which they do not halve.
- M1 and M2 are the most mechanical milestones. Passing the gate there says little about M3 and M5.
- **Fix:** keep the M2 check, but make the binding re-forecast the M3 exit: the first end-to-end loop, at 27 plan
  days. If M1-M3 actual exceeds 1.2 × plan (32 days), re-plan and apply the ladder before M4. Commit to 14 weeks
  with the cuts in this review, and report 12 as the stretch.

**FB11. Major. plan §3. No real model touches the system between S19 (week 2) and the M6 smoke (week 9).**
- M3 is called the protocol and schema freeze, yet the 24-tool surface and both role prompts are validated only
  against faux scripts until M6. Tool-surface problems found in week 9 are expensive.
- The operator cannot use the product until M6 either, so there is no dogfooding during M4 and M5.
- **Fix:** M3 already builds the operator socket and `pp/client`; add minimal `pp send`, `pp inbox` and `pp status`
  there. Add an M4 exit gate: `e2e-01` plus three T3 scenarios run by hand on the default model, recorded in the
  milestone issue. Move the tool-schema freeze from M3 to that gate.

### Evaluation

**FB12. Major. plan §1.3, M8, M9; 06 §4.2; PRD G1. The v1.0 eval slice cannot support the G1 claim.**
- The v1.0 T4 scenarios are stall recovery and limits. None of the five code-delivery scenarios is in v1.0, so no
  real-model test shows that a `code` thread delivers a working branch. The PRD's G1 acceptance is "the T4 scenario
  suite passes".
- The judge, its calibration, the holdout split and the second model family are deferred to v1.0.1. Brief and reply
  quality (M-BR, M-RQ) therefore have no gate, and "any model pi supports" is untested.
- The counts disagree: M8 says five T4 scenarios, M9 and §1.3 say four, and 06 §6 runs a nightly "T4 subset (6)".
- **Fix:** the v1.0 T4 set is two code-delivery scenarios (add a function with tests; follow-up after `done`), two
  stall-recovery and one limit scenario. Reword G1 to "on the pinned default model; a second family in v1.0.1".
  Until the judge is calibrated, M-BR and M-RQ are reported and never gate. Fix the counts.

**FB13. Major. 06 §3.1, §5. The Must gates measure projectd, not prompts.**
- M-G4a, M-G3a and M-INV are enforced by code. A sloppier prompt still reaches 100 % through the nudge, the
  re-prompt and rotation, so these gates cannot show that a prompt change made things worse.
- A single failed real-model trial blocks a change, but only persona runs have a void rule. A provider 5xx in one of
  160 trials will block unrelated PRs.
- The PR smoke compares 16 unpaired trials with a stored nightly baseline. That is enough for Must gates only.
- **Fix:** add first-attempt metrics as the prompt-sensitive primaries: M-G4a1 (operator message answered with no
  nudge, re-prompt or rotation), M-RC1 split by role, and dead events per 100 runs. Add an infra void rule (provider
  or harness error with no model fault → void and rerun, capped at 10 % of trials, reported). State in the PR table
  that smoke results other than Must metrics are not evidence. Print the minimum detectable effect for the
  16-scenario suite, which is nearer 15 points than 10.

### Over-engineering and smaller design points

**FB15. Minor. 01 §1.6, §3.3 R7, T15-T16. Three liveness leftovers.**
- The thread turn cap (150) duplicates the deadline and the cost cap. A sizeable coding task reaches it routinely
  and is then bounced through a coordinator that can only say "continue". Cut it for threads; keep 30 for the
  coordinator.
- `report(checkpoint)` followed by "continue" can ping-pong until the deadline. Add a counter: three consecutive
  checkpoint runs with no built-in tool call → `waiting_coordinator(no_progress)`. This is a count, not a heuristic.
- Wake backoff is keyed by `(thread, target)`, but the target is free text the model can vary. Key it by thread.

**FB16. Minor. 01 §3.6. The free-versus-counted restart budget is hard to reason about.** One budget of four resumes
between valid reports, with the 30 s / 2 min / 5 min waits, and nothing counted during a project fault or a
projectd-caused restart, gives the same bound with one counter. Adopt it if M5 runs late; otherwise leave it.

**FB17. Minor. 03 §3.3; 04 §3, §8.4; D32. The TTY gate is a client-side claim with a test-only bypass in the auth path.**
The ancestry check already stops a confused agent's `bash`. The gate adds `E_NEEDS_TTY`, the `test_token` file, a
release-proof step and PTY tests, and it breaks `ssh host pp decide …` without `-t`. Cut it; keep ancestry and an
interactive confirmation for `pp run forget`. The headless operator API is then the same in release and test builds.

**FB18. Minor. 04 §7.4; D50. Two watchdog mechanisms.** macOS needs the heartbeat file and `pp watchdog check` anyway.
Use the same on Linux through a systemd user timer with `Type=simple` and `Restart=on-failure`. Drop the
`systemd-notify` path and probe S16b. One code path is tested on both OSes.

**FB19. Minor. 02 §5; D27. `E_DIRTY_BASE` is a speed bump the model controls.** `allow_dirty_base` is an argument of
`thread_start`, so the coordinator will learn to set it. A dirty tree is the normal state of a developer's repo, and
a worktree from `HEAD` never touches it. Always start; return `base_dirty: true` and the modified count; the prompt
tells the coordinator to mention it. Remove the error code and the argument.

**FB20. Minor. 03 §6.3; D37. The secret filter rejects git shas.** "Any ≥ 32-char base64 or hex token" matches a
40-char commit id, which is a typical durable fact. Keep the prefix list and PEM check; apply the generic rule only
to mixed-case base64 of 40 characters or more.

**FB21. Minor. 04 §1.2. Two tools to cut.** `react` cannot answer an operator message and equals `no_reply_needed` for
internal events. `thread_retitle` serves no goal. 22 tools; one fewer terminal tool in the batch rule.

**FB22. Minor. 03 §2.1; 04 §2. The 2 s shell-gate ack is fixed in code.** Each bash command waits for a
`synchronous=FULL` commit. A projectd stall of over 2 s (a migration backup, a slow disk, a busy loop) fails the
command with "supervisor unavailable". The shell is blocked on the gate and harmless while it waits, so a longer
wait costs nothing. Make it 10 s and a config key.

**FB23. Minor. 04 §2 ping/pong, §3 D41, §4; D24. Remote-host remnants.** Keep `ChildHost` and `WorkspaceProvider`:
the fakes need them. Cut the log-only ping/pong, the `host` field and the D41 "unknown pid → allow" branch until a
remote host exists. Plan §6.2 says D24 is pending; `00-decisions.md` lists it as accepted. Mark it accepted.

### Gaps that will surface during implementation

**FB24. Minor. 01 §2.1; 02 §6.1. Process lifetimes are unspecified.** An on-demand projectd with no service manager
never exits, and the coordinator child stays `idle` for ever: one daemon and one pi process (up to 300 MB) per
project. State the rule. My choice: stop the coordinator child after 30 minutes idle and respawn it with
`--session` (this is not a failure, so D16 does not apply); projectd itself stays up.

**FB25. Minor. 02 §5; 01 T27. Workspace gaps.**
- 02 removes the worktree 7 days after a terminal state; 01 removes it only at `close`. Say whether the thread
  auto-closes.
- A fresh worktree has no installed dependencies. Add an optional `workspace.setup_cmd`, or state in the thread
  prompt that setup is the thread's job within the 19-minute bash limit.
- The snapshot commits every untracked, non-ignored file with `--no-verify`, and `pp deliver` pushes it. Cap the
  snapshot (file count and size), and have `pp deliver` print the diff stat and ask before pushing.
- "A failed push is retried at the next projectd start" contradicts D39's explicit-only push. Retry only on
  `pp deliver`.

**FB26. Minor. 03 §7.3; D34. The thread prompt says "Do not push; you have no SSH agent".** `HOME` is passed, so
HTTPS credential helpers and `gh` still work from `bash`. Say "Do not push; delivery is the operator's step" and
keep the limit in the README threat model.

**FB27. Minor. Contradictions between documents.**
- AGENT.md pins `@mariozechner/pi-coding-agent`; npm has 1.7.0 only as `@earendil-works/pi-coding-agent`. Fix
  AGENT.md now; plan §6.2 item 2 need not wait for M1-1.
- 01's header binds D1-D38; the PRD binds D1-D53.
- Plan M6 says the T3 smoke budget is "enforced by projectd's own cap", which lands in M8. Until then the harness
  sum is the only limit.
- 06 §2.2 gates `PP_FAULT` on `PP_TEST=1`; 04 §8.6 says nothing is gated on an env var and names no `PP_TEST`.
- 03 §2.3's matrix lacks `thread_close`; 04 adds it.

**FB28. Minor. Missing acceptance tests.**
- Two `pp` invocations start projectd at once: one daemon, and both clients connect (M6).
- Cost overshoot bound with two concurrent children at the cap (M8).
- An operator message sent while startup recovery is running is stored and answered (M5).
- Resume of a session written by the previous pi pin, as a CI job, not only a release rule (M9).
- Disk full outside SQLite: session dir, worktree and `files_put` (M5).
- One real suspend and resume on macOS, not only the injected clock gap (M9, manual).
- A project fault set by a single child (FB3) and the in-place coordinator re-prompt (FB2).

## Rulings

Binding for the orchestrator. "Uphold" means I reviewed it and would decide the same.

| D | Ruling | Decision |
|---|---|---|
| D1 | Uphold, extend | The cuts stand. Also cut the thread turn cap; add the checkpoint-loop counter; key wake backoff by thread (FB15) |
| D2 | Amend | Scope stands minus the cuts here. The estimate becomes 14 weeks committed, 12 stretch, re-forecast at the M3 exit (FB10) |
| D3 | Uphold | No gate in v1; prompts claim none |
| D5 | Uphold | fd-3 socketpair, no token |
| D6, D35, D38 | Uphold, amend | Bash override, gate and registry stay. Gate ack wait 10 s, configurable (FB22). On channel EOF the package kills its shells and exits (FB5) |
| D7 | Amend | No reservations or top-ups: check at admission and at each `turn_end`. Add token caps for unpriced or subscription models (FB4) |
| D8 | Uphold | One projectd per project. Add the idle rule for the coordinator child (FB24) |
| D9 | Uphold | One +50 % extension, then a card |
| D10 | Amend | No `mode`. A card with a `thread_id` blocks that thread; one without blocks nothing. No `time_sensitive` expiry in v1 (FB7) |
| D14 | Uphold | Per-child agent dir, symlinked `auth.json`, coordinator cancels compaction |
| D16 | Amend | Rotate on process and watchdog failures. A run-end miss gets one in-place re-prompt first; the second miss rotates (FB2) |
| D17 | Uphold, extend | An operator id is acked only by `reply` or `decision_request`; every other tool that lists it gets `E_NEEDS_REPLY` (FB1) |
| D18 | Uphold | $5 per thread life, plus the token cap of D7 |
| D20 | Amend | Fault also when one child has two consecutive provider-error stops without progress (FB3) |
| D21 | Uphold | Terminal tool alone in its batch |
| D24 | Uphold as accepted | Seams stay as test seams. Cut ping/pong, the `host` field and the D41 branch until a remote host exists (FB23) |
| D25, D26, D28, D29 | Uphold | SQLite lock, DB-only CLI replies, per-tool identity, never re-adopt |
| D27 | Amend | A dirty base warns and never refuses; remove `allow_dirty_base` and `E_DIRTY_BASE` (FB19) |
| D32 | Reverse | No TTY gate and no `test_token` in v1. Ancestry check only; interactive confirm for `pp run forget` (FB17) |
| D34, D39 | Uphold | No SSH agent, no auto-push. Fix the prompt wording (FB26); no push retry at startup (FB25) |
| D37 | Amend | Narrow the generic rule so shas pass (FB20) |
| D40, D43, D44 | Uphold | Unkillable keeps its slot; dead after 5; 19-minute bash cap |
| D41 | Defer | Not built until D23 is accepted |
| D45 | Withdrawn | MCP opt-in moves to v1.1; every child runs `--no-mcp` (FB8) |
| D47 | Uphold | `thread_close` stays; `react` and `thread_retitle` are cut (FB21) |
| D50 | Reverse | One heartbeat checker on both OSes; no `systemd-notify`, no S16b (FB18) |
| D52 | Amend | Thread starts are a rolling `starts_per_24h = 50`, with a post on first refusal (FB6) |
| D53 | Uphold | Compile-time test hooks and the tarball proof |

New rulings without a D number (record as D54-D58):

| # | Decision |
|---|---|
| D54 | The spike is staged: stage A gates M2, stage B probes are the first test of their owning issue; M1 runs in parallel with stage A (FB9) |
| D55 | Minimal `pp send/inbox/status` land in M3. M4 exits on a recorded real-model run of `e2e-01` plus three T3 scenarios. The tool-schema freeze moves to that gate (FB11) |
| D56 | v1.0 T4 set: two code-delivery, two stall-recovery, one limit scenario. G1 is claimed for the pinned default model only (FB12) |
| D57 | Eval: first-attempt metrics are the prompt primaries; infra void rule; judged metrics do not gate until calibrated (FB13) |
| D58 | `readonly` web access: a minimal fenced `web_fetch` in the package if it fits one day, else repo-only in v1 (FB14) |

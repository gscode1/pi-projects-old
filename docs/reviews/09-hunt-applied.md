# Review 09 applied: issue hunts A, B, C → doc changes (rev 3.2, 2026-11-29)

Sources: [09-hunt-a-implementability.md](09-hunt-a-implementability.md) (HA1-HA29),
[09-hunt-b-scenarios.md](09-hunt-b-scenarios.md) (HB1-HB27) and
[09-hunt-c-pi-testability.md](09-hunt-c-pi-testability.md) (HC1-HC21; claims re-checked against pi-mono `v1.7.0`,
`fb0fe82`). New design choices are recorded as D60-D81 in [../design/00-decisions.md](../design/00-decisions.md),
each marked "(hunt HX-n)"; **CRITICAL** marks the ones that change a guarantee, the threat model or the store's
durability model (D61, D64, D70, D72, D74), for Fable review. Nothing is committed.

**Result:** 77 findings, **77 applied** (6 of them partly: a sub-proposal was not taken, reason in the row),
**0 rejected outright**. New counts: **72 issues** (was 69: M4-10, M4-11, M5-8 added), **29 spike probes**
(unchanged; S1, S3, S21, S22 pass criteria or fallbacks changed), 23 role tools (unchanged), fault suite FS-1..18
(FS-1..10 now normative in 06 §2.2).

Abbreviations: 00-06 = `design/0n-*.md`; plan = `plan.md`; prd = `prd.md`.

## Hunt A: implementability

| Id | Change | D |
|---|---|---|
| HA1 | Three-frame handshake `hello` (versions) → `welcome` → `ready` (tools, from `session_start`): 04 §2 (canonical), 03 §1.6, §2, §3.2, §9 S22, §10; 01 §0, §1.2, T3, T4, K2, §11; 05 §4 S22; plan S22 row, M3, M3-1; prd §7.2, §7.5 | D60 |
| HA2 | An accepted thread `report` acks every event of its dispatch: 01 §0 ack, §1.4, §4, §8; 02 §1.1, §7.1 T-run-end; O7 miss 1 redelivers in `nudge` mode, miss 2 returns the events to `queued`. Partly: HA2's "keep them `delivered` after miss 2" is replaced by "back to `queued`, coalesced into the next dispatch", which reuses the existing T-run-end rule | D61 |
| HA3 | Inbox event kind table (target, origin, trust, priority, creator) in new 01 §5.4; origin `coordinator` added to 02 DDL; hint = `events` row (`kind='hint'`), 01 §0, §5.3, 04 §0; 02 §9 item 2 | D75 |
| HA4 | `workspace_path` unique only for `kind='worktree'`; `none` row at `thread_start`; `shared` → `kept` at terminal: 02 §5 Kinds, §7 DDL | D76 |
| HA5 | M5 gate = FS-1..7, FS-9..11, FS-15, FS-16; FS-8 joins the M8 gate (FS-5 is whole in M4, see HA6); FS-1..10 moved into 06 §2.2 with gates; plan §1.4, M5, M5-6, M8, M8-4, §7; prd §12; 05 §4 | D77 |
| HA6 | Basic `wake_me` timers (row, `tm.wake_due`, T15, O6, re-arm) move into M4-4; M8-1 keeps backoff, T16 and gap coalescing: plan M4, M4-4, M8, M8-1 | D77 |
| HA7 | Option (a): every handler exists by the M4 gate. New M4-10 (decision-card core) and M4-11 (memory and proposal handlers, from M7-1); M6-5 keeps reminders and `pp decide`; M7-1 becomes `pp memory`. Option (b) (per-milestone freezes) not taken: it splits D55's single freeze | D77 |
| HA8 | New M5-8 (`PP_FAULT` points and actions, `PP_BOOT_ID`), lane B; M5-5 → M5-8; M5-6 is the suite gate → M5-1..M5-5, M5-7, M5-8 | D77 |
| HA9 | `PP_FAULT` actions `kill`, `sqlite_full`, `enospc`, `eio`; test-only `PP_BOOT_ID`: 04 §8.2, §8.6; 06 §2.2, R-E7; plan M5, M5-5, M2-2 | D78 |
| HA10 | One syntax `PP_FAULT=<op>:<boundary>[@n][:<action>]` in 04 §8.2; 02 §10 P58, 06 §2.2 and R-E7 cite it | D78 |
| HA11 | M3 order: M3-1 first; M3-2, M3-4, M3-6, M3-8, M3-10 in parallel with named files; M3-3 → M3-2; M3-9 → M3-10; M3-5 → M3-2, M3-4, M3-9; M3-7 → M3-3, M3-6, M3-8; M3-11 → M3-7; factory file owned by M3-1 | D77 |
| HA12 | M2-4 → M2-1, M2-6 (M2-5 takes lane B) | D77 |
| HA13 | M4-3 → M4-1, M4-2; M4-4 → M4-1, M4-2, M4-6, M4-10; M4-7 → M4-3..M4-6 | D77 |
| HA14 | `projectd` CLI (`--project`, `--print-defaults`, `--build-info`) in 04 §5; M1-4 owns `projectd/src/main.ts` and startup steps 1-3; M1-5, M1-6, M1-7 → M1-4 | D77 |
| HA15 | Minimal `pp init` in M3-11 (registry, state dir, `config.toml` with model map, `pi auth check`); test-build `createTestProject` in M2-6 (04 §8.5); M6-2 extends `pp init` | D77 |
| HA16 | Script placement rule: `PP_TEST_FAUX_DIR` per owner, copied with a per-owner cursor into each agent dir before spawn (04 §8.2, 02 §6.3, 03 §1.3, 06 §2.1, R-E6); lands in M2-5 | D78 |
| HA17 | View schemas (`ThreadView`, `ReportView`, `ObligationView`, `WorkspaceView`, `MessageView` with `acks` and `in_reply_to_message_ids`, `DecisionView`, `StatusView`) in 04 §1.3; §3 results use them; `pp send --wait` defined on `MessageView.acks` (04 §5); M3-2 ships them | — |
| HA18 | M8-5 adds the two core code-delivery scenarios and `branch_tests_pass`, → M8-1..M8-4; plan §1.4, M8 acceptance sentence; 06 §8 | D77 |
| HA19 | M5-7 → M5-2; M6-2..M6-5 → M6-1; `pp memory set` headless moved to M7 acceptance; `pp init` prints "watchdog: not installed" until M9-2; M7-3 → M7-2 (memory handlers now M4-11) | D77 |
| HA20 | `messages.kind` CHECK (04 §0 list + `card`) and `decision_id` in 02 DDL; 06 M-G4a uses `author='operator'`; 06 §4.4 uses `meta` tags and `run_stamp`, not `eval_runs` | D75 |
| HA21 | Every role tool exempt from the per-tool rung: 01 §3.1 follows 04 §1.1; `web_fetch` package timeout = fetch timeout + 10 s (03 §2.3, 04 §2) | D81 |
| HA22 | `welcome` payload canonical in 04 §2 with the `limits` keys listed; 03 §3.2 now lists frames only | D60 |
| HA23 | Byte limits checked in the handler (`E_TOO_LARGE`); `SQLITE_CONSTRAINT` is `E_INTERNAL`, never `safe` mode: 02 §1.4, §4; 04 §1.1, §1.3 `report`, §7.1 | D81 |
| HA24 | New columns `threads.steer_sent_period`, `report_miss_streak`, `wait_expires_at` (replaces `tickets.expires_at`): 02 DDL; 01 O7, §1.6, R8c, T18, §5.3, §8 | D76 |
| HA25 | `wake_me` with an open timer's target re-arms it (`replaced: true`): 01 §1.5, 02 §2, 04 §1.2-§1.3 | D76 |
| HA26 | Hook reason `"E_TERMINAL_BATCH: …"` + `run_label{terminal_reject}`; the terminal call runs; D21 clarified: 01 §4, 03 §2.2, 04 §7.1 | D81 |
| HA27 | Clock lint scoped to `packages/projectd/**`; package and CLI use real time with durations from `welcome.limits`/config: 04 §8.1, plan M1, M1-3, §5 | D60 |
| HA28 | Price cross-check in `projectd/src/config` with a stub table (plan M1, M1-6); config keys `files.quota_bytes` (100 MiB), `memory.proposal_ttl` (7d), `log.failed_agent_dir_days` (7): 04 §6, 03 §1.3, §6.4 | — |
| HA29 | M3-7 owns K1 with a minimal handoff, K2-K4b, K6 (and K8); M8-3 owns the full handoff, K5 and K7: plan M3, M3-7, M8, M8-3 | D77 |

## Hunt B: scenarios

| Id | Change | D |
|---|---|---|
| HB1 | `attempts` counts only model misses (not provider errors, aborts, restarts, backoff or probe retries); a dead operator event's D43 notice is a template reply naming it, so G4 holds: 01 §4, §5.1, §5.2; 02 §1.1, §4 step 5, §7.1; 04 §0; prd §7.4. Partly: "never `dead` an operator event" not taken; D43 stays binding and its notice becomes the visible G4 response, which bounds poison-message retries | D61 **CRITICAL** |
| HB2 | K3 coalesces every queued operator event into one dispatch; `backoff` retries deliver one event each, so a poison message dies alone: 01 K3, §2.2; prd §3.2 | D62 |
| HB3 | Degraded entry template-answers every pending operator event; K6 retry post once per event (`events.retry_notice_at`): 01 K6, §2.2, §5.2; 02 DDL | D63 |
| HB4 | Provider/transport error stops classified first for both roles: never a K4b/K6 failure, never counted; new K8; `fault_clear` resets backoff and dispatches: 01 §1.4, §2.1, §2.3, §3.6; 02 `project.coord_provider_error_streak`; 00 D16, D20 notes | D64 **CRITICAL** |
| HB5 | A wait longer than a tick stops the child and sets `ready` with a future `ready_at` (slot freed); threads ending a run under a fault do the same; T2 gates on `ready_at`: 01 T2, §2.3, §3.6; 02 `threads.ready_at` | D64 |
| HB6 | Probe success = `turn_end` with usage or a clean `message_end`; after the ladder, probes every 10 min (lag ≤ 10 min): 01 §2.3, 04 §6 | D64 |
| HB7 | `decision_request{ticket_id?}`; a linked open card suppresses T18: 01 T18, T22, §1.5; 02 `tickets.decision_id`; 03 §7.2 prompt; 04 §1.2-§1.3. Partly: a `reply(kind=question)` naming the ticket does not suppress T18 (it would leave the thread waiting with no expiry and no reminder); the prompt routes such questions to a card | D65 |
| HB8 | T19 marks linked tickets `satisfied` with the answer and adds a digest hint "card answered": 01 T19, §1.5, §5.3; 02 §7.1 | D65 |
| HB9 | Card creation and reminders are operator posts `messages(kind='card', decision_id)` + push: 02 DDL, §7.1 "Card created"; 04 §0; 01 §5.2 | D65 |
| HB10 | projectd card option → action table (extend, raise via `threads.cap_raises`, re-brief via `decision.answer{text}` / `pp decide --text`, resume, cancel → T24, restart → T26): 01 T19, §1.6, §7; 02 DDL, cost guard; 04 §3, §5 | D66 |
| HB11 | `worktree_snapshot` op inserted `pending` in the terminal transaction; `collect` after `int.reaped`; reconciler finishes it: 01 O1, O2, T24, §8; 02 §5, §7.1 | D67 |
| HB12 | `thread_start` is a DB op that returns at once; `git worktree add` is projectd's `sys:worktree_create:<tid>`; T2 admits only an `active` worktree; failed add → T30 (`failed` + post): 01 T1, T2, T30, T31, §0, §5.1; 02 §1.4, §5, §7.1; 04 §1.2-§1.3. Partly: the "own 5 min package timeout" alternative not taken (it would trip the coordinator's idle rung) | D68 |
| HB13 | `worktree_create` proven done only with path on branch, clean status, no `locked` marker; otherwise remove, prune, re-add: 02 §4 step 6 | D68 |
| HB14 | Startup never pushes: proven done → `pushed_sha` + post; otherwise op `failed` + post "run `pp deliver`": 02 §4 step 6; 01 §5.1 | D69 |
| HB15 | Shell rows of this boot polled each tick; a continuously observed leaderless group may be signalled by `killTree`; historical ones never: 03 §4.1, §4.4; 02 §3; 01 §3.1, §3.5 | D70 **CRITICAL** |
| HB16 | `shell_start` refused while `pending_action` is set (package kills the group); step 4c re-reads `alive` rows: 03 §2.1; 02 §3; 04 §2; 01 §3.5 | D70 |
| HB17 | A cancel CAS-replaces any pending successor; `int.action_done` drops a successor for a terminal thread: 01 §3.5, T24 | D71 |
| HB18 | Undelivered events at `done`/`failed` → `superseded` + hint (+ operator post for `operator_attached`); new T21b for `thread_send` to `queued`/`ready`/`running`/`stalled`: 01 T21b, O1, §5.1; 02 §1.1, §7.1 | D71 |
| HB19 | projectd always posts "t<n> failed: summary" at O2: 01 O2, §5.1 | D73 |
| HB20 | The automatic extension raises `deadline_ms` in place (no `stop_run`) and opens a new steer period: 01 §1.6, R8, §3.6; 00 D9 note | D66 |
| HB21 | Coordinator at a cap hit: a run with a delivered operator event continues on the reserve pool under `reserve_used_24h < cost.operator_reserve`; any other run stops after the current turn (new K9): 01 R7, K9, §7; 02 cost guard | D72 **CRITICAL** |
| HB22 | While `capped` or under a project fault, `waiting_coordinator` entries become projectd cards at once: 01 §2.3, §5.3, §7; 00 D22 note | D72 |
| HB23 | Coordinator run deadline on gap-adjusted monotonic time; "push failing" by ≥ 5 failed attempts, not wall age; `tm.coord_idle`/`tm.retention` after a gap declared harmless: 01 §3.2, §5, §6 | D73 |
| HB24 | Threat model restated: repo-context injection in `code` threads is guidance-only; best-effort pipe-to-shell check with audit and post; coordinator prompt quotes copied text as data: 03 §2.2, §5, §7.2, §7.3; 04 §2 `run_label`; prd §8.1 | D74 **CRITICAL** |
| HB25 | `pp deliver` allowed on `closed` threads whose branch exists; preview warns when the snapshot was skipped: 02 §5; 04 §3, §5, `WorkspaceView.snapshot_skipped` | — |
| HB26 | The fd-3 EOF handler is installed before the factory awaits `welcome`; S22 variant: 03 §2, §2.1 step 4, §9; plan S22 | D60 |
| HB27 | Answered from pi source instead of a spike: `waitForChildProcess` (child-process.ts) resolves after shell exit once the pipes end or stay quiet 100 ms, re-armed on data; the override keeps that rule; thread prompt says to redirect background output: 03 §2.1, §7.3. Partly: the proposed spike and the "`shell_exit` + 2 s, destroy pipes" rule not taken (pi already resolves without waiting for pipe close, and destroying pipes early would truncate output) | D81 |

## Hunt C: pi integration and testability

| Id | Change | D |
|---|---|---|
| HC1 | pp-faux owns its `streamSimple` and writes scripted usage and cost onto the final message; S1 checks usage in `turn_end` and `get_session_stats`: 04 §8.2, 06 §2.1, 05 §4, plan S1 | D78 |
| HC2 | Per-owner script + cursor copied into each agent dir before spawn (`PP_TEST_FAUX_DIR`), so respawns continue; test-only exception to D24; `expect` is a declarative JSON DSL: 04 §8.2, 06 §2.1, 00 D24 note, plan M2, M2-5 | D78 |
| HC3 | `PP_CLOCK=file:` lockstep ticks (one line = one tick ≤ 30 s, equal deltas); long jumps are harness loops; T1 test for a 4 h advance: 04 §8.1, 01 §6, 06 §2.2, plan M2-6 | D78 |
| HC4 | Override wraps `execute` per call to get `toolCallId`; custom `exec` throws `timeout:<s>`/`aborted`, signal deaths 128+n: 03 §2.1, plan M3-4 | D81 |
| HC5 | Same fix as HA1 (`ready` from `session_start`; `getActiveTools` throws during the factory) | D60 |
| HC6 | `fauxProvider` + `pi.registerProvider` (regression-test 8964 pattern), not `registerFauxProvider`: 04 §8.2, 06 §2.1, §8, plan §2 harness, S1 | D78 |
| HC7 | DSL steps defined on pi-ai's event stream (`hang` rejects on abort; `hang_after`; `malformed`; `error(status)` matched to `isRetryableAssistantError`); S1 records each step's pi-side effect: 04 §8.2, 06 §2.1, plan S1 | D78 |
| HC8 | `typebox` pinned to pi's 1.3.27 (not `@sinclair/typebox`); `check:pins` asserts equality; projectd keeps strict validation: 04 §1.3, §7.5; plan §5, M3, M3-2; AGENT.md | D79 |
| HC9 | Package bundle keeps `@earendil-works/*` and `typebox` external, ships `dist/package/package.json`; CI checks no pi sources in the bundle: 04 §7.5, plan §5 `check:bundle`, M3-2 | D79 |
| HC10 | Agent dir `bin` → `~/.pi/agent/bin`; `pp doctor` checks `rg`/`fd`: 02 §6.3, 03 §1.3, 04 §5 doctor, plan M2-1 | D80 |
| HC11 | `--offline` for every child, release included (the model map pins models; also stops `rg`/`fd` downloads): 03 §1.2, plan §1.2, M2 | D80 |
| HC12 | Record → replay from the session file plus RPC-log timing: 06 §4.4, plan M2, M2-6 | D78 |
| HC13 | S21 fallback: the package forwards raw args from its cached `message_end` (`req.raw_args`): 03 §2.4, §9; 04 §2; 05 §4; plan S21 | D81 |
| HC14 | S3 variants `[report, read{bad args}]`, `[report, nosuchtool]`: 01 §4, §11; 03 §2.2, §9; 05 §4; plan S3, M3-3 | — |
| HC15 | Package timers come from `welcome.limits` (except the fixed 5 s `welcome` wait and 5 s EOF exit); test builds write short `retry.*` into `settings.json`: 03 §1.3, §2; 04 §2, §6, §8.1; 06 §2.2 | D60, D78 |
| HC16 | Env rule reworded to "never in projectd's spawn env or any `bash` env"; pi sets `PI_CODING_AGENT_DIR` itself: 03 §1.4 | — |
| HC17 | `<pi_root>` via `import.meta.resolve` + walk up (the `exports` block `package.json`); `rpc-entry` noted: 03 §1.1, plan M2-1 | — |
| HC18 | `commandTransport: "stdin"` refused with a tool error: 03 §2.1, plan M3-4 | D81 |
| HC19 | pi event → `rpc.*` signal mapping table in 01 §3.1; line cites corrected in 03 §2.1 (`bash.ts:247-258`, `:219-245`) and §2.2 (`rpc-mode.ts:259-285`) | — |
| HC20 | Every faux tool call carries an explicit id: 04 §8.2, 06 §2.1, plan M2-5 | D78 |
| HC21 | §1.6.3 compares with the package plus declared test extensions; nightly S10 on a release build with a mock HTTP provider: 03 §1.2, §1.6; plan M3, M3-5 | — |

## Leftovers checked

Greps over `AGENT.md`, `docs/*.md` and `docs/design/*.md` for `@sinclair`, `registerFauxProvider`,
`hello.active_tools`, `tickets.expires_at`, `FS-1..10` (as a gate), `<point>:<tool>`, `eval_runs`,
`after_effect_before_commit`, `origin=operator)` (as a column), `bash.ts:207-225`, `rpc-mode.ts:239-256` and
`D1-D59` find only: statements that `registerFauxProvider` is not used (04 §8.2, 06 §2.1), the FS-1..10 definition
list in 06 §2.2, and 05's historical header (D1-D38 / D1-D59, describing rev 3.0 and 3.1). The time-read lint rule is
scoped to `packages/projectd/**` everywhere it is named (plan M1, M1-3, §5; 04 §8.1). Markdown links in the edited files resolve (checked by
script). `docs/ORCHESTRATOR.md` and the hunt files were not edited.

## Open points

- The five CRITICAL choices (D61, D64, D70, D72, D74) await Fable's review.
- D23 stays pending; D41 stays deferred.

## Fable critical rulings applied

[10-fable-critical.md](10-fable-critical.md) amends D61, D64, D70, D72 and D74 (rev 3.2, 2026-11-29). Each D row in
`design/00-decisions.md` is updated and marked *(Fable critical)*; D22 and D43 notes and the D62 row follow. New names:
config key `cost.operator_reserve_tokens`, column `child_pgids.last_seen_at`, `waiting_operator` cause
`provider_error`, audit `pgid_reused`, audit and `run_label` `fetch_to_shell` (was `pipe_to_shell`), error
`E_FETCH_TO_SHELL`, fault case FS-19 (fault suite is now FS-1..19; FS-19 gates M5).

| D | Files and sections changed |
|---|---|
| D61 | 00 D43, D61, D62 rows; 01 §1.4 O7, §2.1 K3, §2.2, §4 (failed dispatches), §5.1 (dead event), `op.message` row, rev note; 02 §1.1 lifecycle, §7.1 T-run-end; 04 §0 event row; plan M3-6, M3-7 area (`attempts`), G4 trace; prd §7.4 events, rev table |
| D64 | 00 D64 row; 01 §1.1 `waiting_operator` row, §1.4 intro, §1.6 option table (`provider_error`), §2.3 (repeat rule, frozen streak), §3.6, §5.1 card row, fault mapping (FS-19); 06 §2.2 FS-19, gates, M5 row; 05 header (FS-1..19); plan M5 exit, M5-3, M5-6, §7 G3 row, M5 acceptance |
| D70 | 00 D70 row; 03 §4.1 (four proofs, `pgid_reused`), §9 S17; 02 §3 reap rule, `child_pgids.last_seen_at` DDL; 01 §3.1 tick poll, §3.5 step 4; plan S17, M5-3 |
| D72 | 00 D22 and D72 rows; 01 §1.1 `waiting_coordinator` row, §2.2, §2.3, §5.1 expiry row, §5.3, §7 per-turn check and `capped` bullet; 02 cost guard, `threads.wait_expires_at` comment; 04 §6 config table (`cost.operator_reserve_tokens`) and cross-field rule; 06 FS-18 token variant; plan M8-2, M8-4, M8 text; prd C1, §5 reserve text, rev table |
| D74 | 00 D74 row; 03 §2.2 fetch-to-shell check (exact regexes, T1 table), §5 text and table, §7 prompt line; 04 §2 `run_label`; plan M3-3; prd §8.1 covered and best-effort lists, rev table |

Links in the edited files were re-checked by script after the edits.

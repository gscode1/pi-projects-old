# Review 07 applied: Fable findings → doc changes (rev 3.1, 2026-11-29)

Source: [07-fable.md](07-fable.md) (FB1-FB28; its "Rulings" table is binding) and the operator directive D59 (no time
or effort content; nothing deferred only to save time). Rulings are recorded in place in
[../design/00-decisions.md](../design/00-decisions.md), marked *(Fable FB-n)*, with D54-D58 for Fable's new rulings
and D59 for the operator directive. Status: 27 applied, 1 not adopted (FB16, see below). Nothing is committed.

New counts: **23 role tools** (24 − `react` − `thread_retitle` + `web_fetch`), **29 spike probes** (33 − S10c, S10d,
S10e, S16b; 14 stage A, 15 stage B), **69 issues** (was 64), **32 eval scenarios in v1** (20 T3, 12 T4; core T4 set of
5), fault suite FS-1..18.

| FB | Sev | Ruling | Files and sections changed |
|---|---|---|---|
| FB1 | Blocker | D17 extended | 00 D17; 01 §0 (ack, terminal tool), §4 (ack rule, `run_start{delivered}`, nudge on unacked ids, T2 test), §5.2; 03 §2.2 (batch list, nudge condition), §3.2 (`run_start` frame), §7.2 (coordinator prompt); 04 §1.1 (ack rule, `unacked` results), §1.2 (`E_NEEDS_REPLY` on `thread_*`), §1.3 (schemas), §2 (`run_start` row), §7.1; 06 §2.2 FS-14; plan M3, M3-7; prd §0, G4, §3.6, F8, §6.4, §9 |
| FB2 | Major | D16 amended | 00 D16; 01 K4b, K6, §2.1 recovery rule, §2.2, §4, §5.1, §5.2, §9 P9, §10; 02 `project.coord_miss_streak`; 06 FS-13; plan M3, M3-7; prd F1, §6.4, §6.5 |
| FB3 | Major | D20 amended | 00 D20; 01 §2.3, §3.6, §10; 02 `threads.provider_error_streak`; 04 §6 `faults.provider_down_consecutive`; 06 FS-12; plan M8, M8-4; prd L7, §6.2 |
| FB4 | Major | D7 amended | 00 D7, D18; 01 §1.2, T2, R7, §7, §8; 02 §3, DDL (no `budget_reservations`, `usage.pool`), cost guard, §7.1, §8, §10; 04 §5 (`pp init --token-cap`, `pp doctor`), §6 (token caps, reservation keys removed); 06 FS-18; plan §1.2, M8, M8-2; prd G6, C1, C2, §6.7 |
| FB5 | Major | D6 amended | 00 D6; 03 §2.1 step 4, §3.1, §9 note; 04 §2; 06 FS-11; plan §1.2, M3, M3-4, M5; prd G3, L8, §6.3 |
| FB6 | Major | D52 amended | 00 D52; 01 T1, §5.1; 02 `project.starts_refusal_posted_at`, §7.1; 04 §1.2, §6 `threads.starts_per_24h`, §7.1, §9; plan M4, M4-3; prd F2, §3.3.2 |
| FB7 | Major | D10 amended | 00 D10; 01 §0, §1.1, T19, T21-T23, §1.5, §5.2, §6, §8, §9 P4; 02 §4 step 8, DDL `decisions`, §7.1, §9; 03 §6.1, §7.2, §8 P36; 04 §1.3 `decision_request`, §3, §6 (`waits.time_sensitive_*` removed); 06 §4.2; plan §1.3, M6, M6-5; prd §0, §3.7, F7 |
| FB8 | Major | D45 withdrawn | 00 D45; 02 §6.3; 03 §1.2-§1.6, §2.1, §2.3, §3.1, §3.2, §8 P26, §9 (S10c-e dropped); 04 §2 (`tools_changed`, `source:"mcp"` removed), §3 (`thread.mcp`), §4 (`listChildGroups`), §5 (`pp thread mcp`, doctor), §6; 05 §1.4, §4, U7; plan §1.2, §1.3, §2, M2, M2-1, K2; prd §3.3.1, SEC-3, SEC-4, §6.3, §7.2, §7.3, §15.1 |
| FB9 | Major | D54 | 00 D54; 05 §4 (stage column, 29 probes); plan §2 (stage A/B tables, day-0 package name, exit criteria, ADR before M2), §3 dependencies, §4 (M0-1..3 and "first test" on stage-B owners); prd §12 |
| FB10 | Major | D2 amended, then D59 | 00 D2, D59; plan header, §1.4 replaced by quality gates (no estimates, buffer, P80, ladder, calendar, day counts), milestone headings, K3 rewritten; 06 §8 (effort column and totals removed); prd §1, §12, §16 rev 3 row |
| FB11 | Major | D55 | 00 D55; 06 §8 (M3, M4 gate); plan §1.4, §3 dependencies, M3 (minimal `pp send/inbox/status`), M4 exit gate, M3-11, M4-9, P53 moved to M4, K3; prd §7.3, §12 |
| FB12 | Major | D56, widened by D59 | 00 D56, D59; 06 §4.2 (all 32 in v1, core T4 set of 5), §5.4, §6 (nightly uses the core set; counts fixed), §8; plan §1.2, §1.3 (v1.0.1 row removed), §1.4, M8, M9, M9-8, M9-9, §7 G1; prd G1, §13 |
| FB13 | Major | D57 | 00 D57; 06 §3.1 (M-G4a1, M-RC1 by role, M-DEAD; why; judged metrics; infra void rule), §5.3 (MDE for the 16-trial smoke, "not evidence"), §6; plan M4 gate, M9-3, M9-6, K7, §7 G4; prd G4, §13 |
| FB14 | Major | D58 (unconditional per D59) | 00 D58; 03 §1.2, §1.6, §2.3 (`web_fetch` spec), §7.3; 04 §1.2, §1.3, §6 (`web_fetch.*` replace `packages.readonly_web`), §7.1 `E_FETCH`; 06 §4.2; plan §1.2, M4, M4-8, M7 canary; prd §3.3.1, F12, §7.2, §7.3 |
| FB15 | Minor | D1 extended | 00 D1; 01 T15/T16, O4, §1.4, §1.6, §3.2, R7, §5.1, §9 P46; 02 `threads.checkpoint_streak`, `timers` comment; 04 §1.3 `wake_me`, §6 (`limits.coordinator.turns`, `limits.no_progress_checkpoints`, per-thread backoff); plan §1.2, M4, M4-4, M5-2, M8-1; prd §3.3.2, §3.8, L3, §6.1, §6.2 |
| FB16 | Minor | **Not adopted** | Fable: "Adopt it if M5 runs late; otherwise leave it." The trigger is schedule-based and D59 removes schedules, so the free/counted restart budget of 01 §3.6 stays as designed. No change |
| FB17 | Minor | D32 reversed | 00 D32; 03 §3.3, §6.1, §6.3, §8 P37; 04 §3 (handshake, gates, `E_NEEDS_TTY`), §5 (TTY notes, exit code 6), §7.1, §8.4, §8.6; 05 U3; 06 §4.3, R-E8; plan §1.2, §1.3, M6 (headless `pp decide`, confirm for `pp run forget`), M7; prd §3.4, §3.5, §3.7, SEC-5, §7 diagram, §7.5, §8.2, §8.3, §10 |
| FB18 | Minor | D50 reversed | 00 D50; 03 §8 P23; 04 header, §7.4 (rewritten), §7.5, §9 P23, decision (5); 05 §1.4, §3, §4 (S16b dropped); plan §1.2, §2, M9, M9-2, §6.2 item 1; prd L8, §6.5 |
| FB19 | Minor | D27 amended | 00 D27; 01 T1; 02 §5 seam table, dirty base, `workspaces.base_dirty`, §10 P57, §11; 03 §7.2 prompt; 04 §1.2, §1.3, §4 (`Workspace`, `prepare`), §7.1; 05 §1.4; plan §1.3, M4, M4-2; prd §3.3.3, F11 |
| FB20 | Minor | D37 amended | 00 D37; 03 §6.3; plan M7, M7-1; prd §3.4 |
| FB21 | Minor | D47 upheld | 00 D47; 01 §0, §10; 02 §1.4 table, §2; 03 §2.2, §2.3, §7.2; 04 §1.1-§1.3, §9; plan §1.2, §2 S3, M3-2, M4; prd §0, §3.6, §7.3 |
| FB22 | Minor | D35 amended | 00 D35; 02 §3; 03 §2.1; 04 §2, §6 (`bash.gate_ack_timeout`; removed from "fixed in code"); 05 §1.4; plan M3, M3-4; prd §6.3 |
| FB23 | Minor | D24 accepted, D41 deferred | 00 D24, D41, D52; 04 §2 (ping/pong row removed), §3 (D41 branch), §4 (`ChildIdentity.host`), §9; 05 U3; plan §6.2 (D23, D24 rows); prd §10, §15.2 |
| FB24 | Minor | D8 extended | 00 D8; 01 §0 (`tm.coord_idle`), K1, K7, §2.1, §2.2, §6; 02 `project.coord_idle_session_file`; 04 §6 `coordinator.idle_stop`; plan §1.2, M8, M8-3; prd F1, §6.5 |
| FB25 | Minor | D39 upheld | 00 D39; 01 §0 (`tm.retention`), §1.1, T27, §6; 02 §5 (retention auto-close, snapshot cap, deps, `pp deliver` diff stat, no startup retry); 03 §7.3 (dependency bullet); 04 §3 (`deliver.preview`), §5 (`pp deliver`), §6 (snapshot caps, retention note); plan M4, M4-2, M6, M6-6; prd §3.3.2, §3.3.3, F11 |
| FB26 | Minor | D34 upheld | 00 D34; 03 §7.3 ("delivery is the operator's step"); plan M9 README; prd §3.3.3, §9 |
| FB27 | Minor | — | AGENT.md already pins `@earendil-works/pi-coding-agent` (no edit needed); plan §2 day 0 and §6.2 item 2; binding ranges D1-D59 in 01, 02, 03, 04, 06, plan, prd; 06 §4.1 (harness sum is the only limit before M8); 06 §2.2 and R-E7 (`PP_FAULT` compiled in under `__PP_TEST__`, no `PP_TEST`); 03 §2.3 (`thread_close` in the matrix) and 04 §1.2 note |
| FB28 | Minor | — | 06 §2.2 (FS-11..FS-18), §6 (pi-pin CI job), §8; 04 §7.5 (pin-change CI job); plan M3 (FS-13), M5 (FS-11, FS-15, FS-16), M6 (FS-17), M8 (FS-12, FS-18), M9 (pi-pin job, manual macOS suspend), M9-5, M9-7; prd G3 |

D59 (operator) beyond FB10/FB12: 06 §8 (no effort column; T1-T4 all v1), plan §1.3 (v1.0.1 eval row removed), §1.4,
M9 (persona, judge calibration, holdout, two-family baseline), prd §1, §12, §13. D58's one-day condition is dropped.

## Leftovers checked

A grep over `AGENT.md`, `README.md`, `docs/*.md` and `docs/design/*.md` for `react`, `thread_retitle`, `test_token`,
`systemd-notify`, `S16b`, `S10c-e`, `advisory`, `accept_mcp_env_leak`, `top-up`, `reservation`, `weeks`,
`engineer-days` and `P80` finds only: statements that the item is cut, rev 3 history rows (prd §16 "Rev 3", 05 §1.1-§1.3,
both marked as superseded by rev 3.1), the unrelated `trust='advisory'` value and `operator_attached` "advisory"
wording (D12), and `docs/ORCHESTRATOR.md` (the orchestrator's own log, not edited). Markdown links in those files
resolve.

## Open points

- FB16 not adopted (schedule-conditional; moot under D59).
- `docs/ORCHESTRATOR.md` still says "24 tools" and "14 wk committed" in its progress log; it is the orchestrator's
  file and was left as is.
- D23 stays pending; D41 is deferred until it is accepted.

# pi-projects: implementation plan (rev 3.2)

Normative for implementation order, scope and acceptance. Binding inputs: `design/00-decisions.md`
(D1-D81; D23 pending; the Fable rulings of `reviews/07-fable.md` are folded in as rev 3.1, the issue-hunt choices
D60-D81 of `reviews/09-hunt-*.md` as rev 3.2), `design/01-06`, `reviews/04-readiness.md` (milestone proposal), `reviews/00-consolidated.md`
§4 (spike) and theme M. PRD sections are cited by topic, because the PRD is being renumbered for rev 3. Requirement
ids (F, L, C, O, SEC) are the PRD's requirement table ids; rev 3 renames the PRD's S1-S5 to SEC-1..5 so they do not
collide with spike probe ids. This file owns P61-P65 and P67 (05-reconciliation §3). Implementation agents follow
`AGENTS.md`; every issue below is one branch, one worktree, one PR. Time and effort are not planning inputs (D59):
the plan fixes order, dependencies and quality gates only.

## 1. Goal, scope, quality gates

### 1.1 Goal

Ship pi-projects v1: one operator, one project, a coordinator chat that delegates goals to threads, all supervised by
`projectd` so that G1-G6 hold as code, verified by eval tiers T1-T4 (06-evals) on Linux and macOS (D4).

### 1.2 v1 scope (after D1, D2, D3)

| Area | In v1 | Design |
|---|---|---|
| Supervisor | `projectd` per project, started on demand (D8); single instance via SQLite `fcntl` lock (D25); startup recovery, `safe` mode | 02 §4, §6 |
| Store | better-sqlite3, WAL, `synchronous=FULL` (D29), DDL v1, forward-only migrations, operations with per-tool identity (D28) | 02 §1-§2, §7 |
| Children | pi 1.7.0 RPC children via `ChildHost` (D24); `--no-mcp` for every child (D45 withdrawn); per-child agent dir with `auth.json` symlink (D14); `--offline` for every child (D80); agent channel on an inherited socketpair (D5); a child exits within 5 s of losing projectd (FB5) | 03 §1, §3, §4 |
| Package | `pi-projects` pi package: 23 role tools (incl. `web_fetch` for `readonly`, D58; no `react`/`thread_retitle`, D47), bash override with gate and shell registry (D6, D35), batch rule (D21), raw-args check, nudge, compaction cancel | 03 §2, 04 §1 |
| Threads | `readonly` and `code` types; 11 states; worktree / shared / none via `WorkspaceProvider` (D27; a dirty base warns); `max_running` 10 (D276); `threads.starts_per_24h` (D52); `queued` without expiry (D2); follow-up threads (D11); auto-close after `workspace.retention_days` | 01 §1, 02 §5 |
| Liveness | Watchdog rungs R0-R8c after D1 cuts; no thread turn cap, checkpoint no-progress count (D1); checkpoint steer and one +50 % extension (D9); restart budget; run-end contract; provider-outage fault incl. a single child (D20); clock gaps | 01 §3-§4, §6 |
| Coordinator | One in-place re-prompt for a first run-end miss, rotate on every other failure (D16); rotation at 80 % context; idle stop after 30 min (D8); degraded mode; D17 reply rule; D22 | 01 §2 |
| Operator | `pp` CLI (22 commands), operator socket (0700 dir, uid, ancestry best effort; no TTY gate, D32 reversed), cards that block their named thread (D10), `pp attach` relay (D12), `pp deliver` with diff stat and confirmation (D39), `pp run forget` (D40) | 04 §3, §5 |
| Context | Memory with sources, caps, revisions, reserved prefixes only via `pp memory set` (D3), secrets filter (D37), proposals; instructions hash pin; fenced repo context (D36); files list/read/put | 03 §6, 04 §1 |
| Wakes, cost | `wake_me` with per-thread code backoff; rolling 24 h project cap and per-thread cap in dollars and optional tokens, checked at admission and every `turn_end`, `capped` mode (D7, D18) | 01 §1.5, §7 |
| Channels | CLI (DB-only replies by cursor, D26) and ntfy send-only, content-free | 02 §1.3, 03 §5 |
| Ops | JSON logs, audit, `pp doctor`, `pp stats`, `pp trace export`, one heartbeat watchdog (`pp watchdog check`) on both OSes: systemd unit + user timer, macOS LaunchAgents (D50) | 04 §7 |
| Test and eval | Injectable clock, `pp-faux`, `pp-chaos`, `PP_FAULT`, compile-time `__PP_TEST__` (D53), T1-T4 runners, `pp eval run/compare`; the full suite of 32 scenarios (20 T3, 12 T4), persona operator, judge calibration, holdout split, two-family baseline (D59); first-attempt metrics and the infra void rule (D57) | 04 §8, 06 |

### 1.3 Out of scope

| Item | Target | Reason |
|---|---|---|
| Progress heuristics, fingerprints, steer rung "events but no progress", reply suppression in code, memory save nudge, wake target-change detection | cut | D1 |
| Presence, `job_start`/`job_status`, `files_search`, `queued` expiry | v1.1 | D2 |
| Irreversible gate, nonce cards, named irreversible tools, `prod` type | v1.1 | D3 (v1 prompts claim no gate) |
| Telegram, Rex plugin (D23 pending), triggers, quiet hours (deadline pause in quiet hours included), per-day caps, weekly memory compaction | v1.1 | PRD scope table; P63 |
| Thread isolation (second user, bubblewrap), egress control | v1.1 | P63: one wording, "not in v1" |
| Remote `ChildHost` / `WorkspaceProvider` (ssh, k8s), credential broker | future | D24: seams only |
| Single machine daemon for many projects | v1.1 review | D8 |
| Windows native; WSL2 | WSL2 best effort, untested in v1 | D4, P64 |
| MCP for `code` threads via config.toml (stdio pinned with env allowlist, or remote https without credentials; declared tools) | v1.1 | D86 (replaces the D45 v1.1 design) |
| Operator extensions per thread type (config.toml, pinned digest, declared tools) | v1.1 | D83 |
| Operator skills per thread type (config.toml, pinned digest, declared names) | v1.1 | D85 |
| `react`, `thread_retitle`; card `mode`/advisory and `time_sensitive` expiry; budget reservations and top-ups; TTY gate and `test_token`; `systemd-notify`; thread turn cap; `allow_dirty_base`/`E_DIRTY_BASE`; agent-stream ping/pong and the D41 remote-pid branch | cut | Fable rulings D47, D10, D7, D32, D50, D1, D27, D24/D41 |

### 1.4 Quality gates (P61, D59)

There are no estimates, buffers or descope ladder (D59). A milestone ends only when its gate holds:

- **Every milestone:** its acceptance tests are green in CI on Linux and macOS (macOS T2 nightly); the P-IDs it
  closes are ticked in the milestone tracking issue; docs and code that disagree are fixed in the same PR.
- **Spike stage A gates M2 (D54):** all 14 stage-A probes have a recorded result per OS and every fail has an accepted
  fallback with its design-doc edits. M1 runs in parallel with stage A.
- **M4 exit is the real-model gate (D55):** `e2e-01` plus three T3 scenarios (one delegate-or-do, one G4/acks, one
  thread-reporting scenario) run by hand on the pinned default model, results recorded in the milestone issue. The
  tool-schema freeze happens at this gate, not at M3.
- **M4 tool surface (D77):** every one of the 23 role-tool handlers exists before the real-model gate, so the freeze
  covers tools the model has exercised.
- **M5 exit:** FS-1..7, FS-9, FS-10, FS-11, FS-15, FS-16 and FS-19 (06 §2.2) at 10/10, required in CI.
- **M8 exit:** FS-8, FS-12 and FS-18 at 10/10, required in CI.
- **Before M9 starts:** the core T4 set (D56: two code-delivery, two stall-recovery, one limit scenario, all built by
  M8-5) passes on the default model.
- **Release (M9 exit):** all Must metrics hold on the full suite on both pinned model families (G1, D59); tarball
  proof; clean-VM installs; 72 h soak.
- **Model spend** is an operating cost, not a gate: spike ≤ $20, then the 06 §5.5 budgets.

## 2. Spike M0, staged (P65, D54)

Rules: probes run against pinned pi 1.7.0 on Linux (reference) and macOS (D4); Linux-only probes are marked (L).
Each probe is binary and runs N times as stated. A fail triggers its fallback and an ADR entry. The happy-path loop is
**not** built in the spike (it is M3-M4). The logic fault suite (06 §2.2) gates M5 and M8, not the spike.

**Two stages (D54, Fable FB9).** **Stage A** holds the 14 probes whose result can change the architecture; it gates
M2, and M1 (which depends on no probe) runs in parallel with it. **Stage B** probes are not a separate phase: each is
the first test of the issue named in its row, written before that issue's code, and its fallback is applied inside
that issue. S10c, S10d, S10e (MCP, D45 withdrawn) and S16b (`systemd-notify`, D50 reversed) are dropped. Total: 29
probes (S20 runs in two parts, S20a/S20b). **Day 0:** the pi package name is resolved: `@earendil-works/pi-coding-agent`
1.7.0 exists on npm, `@mariozechner/pi-coding-agent` stops at 0.73.1; AGENTS.md already pins the former (FB27).

**Harness sketch.** `tools/probes/` (kept in the repo, not shipped, rerun on every pi pin change per AGENTS.md):
`lib/spawn.ts` (spawn `pi --mode rpc` with 03 §1.2 argv, `stdio: ['pipe','pipe','pipe','pipe']`, own pgid, temp
`HOME` and `XDG_*`), `lib/rpc.ts` (JSONL send/receive with ids, event log with mono timestamps), `lib/ps.ts`
(`ps -eo pid,pgid,sid,lstart,args` snapshots, marker-file checks), `ext/pp-faux/` (prototype: pi-ai `fauxProvider`
registered with `pi.registerProvider` and pp-faux's own `streamSimple`, script read from the agent dir, D78),
`ext/probe-pkg/` (minimal package: fd-3 channel, bash
override with gate, hooks under test). Each probe is `probes/sNN.ts`, prints `{id, os, runs, passes, metrics}`;
`pnpm probes [--only S8,S9]` writes `tools/probes/results/<os>.json` for the ADR.

### 2.1 Stage A: architecture probes (gate for M2)

| ID | What | How | Pass | Fallback | Gates |
|---|---|---|---|---|---|
| S1 | Faux provider via test-only extension (`pi.registerProvider`, own stream, D78) | 20 scripts (text, tool calls, batch, `hang`, `hang_after`, `malformed`, `error(429/500)`, `slow`, scripted `usage`), each run twice; diff event-type sequences ignoring ids and times; record each step's pi-side effect | 20/20 identical; scripted usage and cost appear unchanged in RPC `turn_end` and `get_session_stats` | Local mock HTTP provider via `models.json` (built in M2) | 06 §2.1; every T2 test; M2 |
| S22 | Async extension factory blocks session start until `welcome`; `ready` follows (D60) | Factory sends `hello`, awaits a fd-3 `welcome` sent after 3 s, registers, sends `ready` from `session_start`; client sends `prompt` at t=0; variant: close the parent end before `welcome` | No prompt accepted before `welcome`; `ready.active_tools` equals `--tools`; variant: child gone within 5 s; 10/10 | Lazy tool registration + `ready` re-check | 03 §2; 04 §2 handshake |
| S15 | `stdio[3]:"pipe"` is a socketpair usable as duplex `net.Socket({fd:3})` | 1000 length-prefixed frames each way, random sizes ≤ 1 MiB | Works on both OSes, 0 loss | Path socket in the 0700 run dir + per-child token on an inherited pipe | D5; 03 §3.1; M3 |
| S5 | Prompt preflight failure | Children with unknown model, empty `auth.json`, throwing extension; send `prompt` | `success:false`, no `agent_start`, class correct, 5/5 each | Any non-started response = start failure, class `unknown` | 01 T5/T6, §2.3 project fault |
| S2 | `prompt`, `steer`, `clear_queue`, `abort`, `agent_before_settle` appended `custom_message`, `streamingBehavior`, `prompt` to an idle child | One faux script per verb; record event sequence; nudge appended when delivered ids are unacked | Each behaviour as 01 §3.5 and §4 assume; nudge continues exactly once, 10/10 | projectd `prompt` after settle for the nudge; redesign the named rung | 01 §3.5, §4; D9 checkpoint steer |
| S3 | Terminating batch | Faux emits `[report, read]`, `[read, report]`, `[reply, no_reply_needed]`, plus `[report, read{bad args}]` and `[report, nosuchtool]`; hook blocks siblings; sibling writes a marker | Run ends after the batch 20/20 (the two variants: at settle, report accepted once); marker absent | projectd-only finalisation; drop `terminate` reliance | D21; 01 §4; 03 §2.2 |
| S8 | Detached bash containment | `kill -9` pi during foreground and `&` sleep; pi crash (throw); prototype `killTree` SIGTERM path; `ps` for marker args | 10/10 per variant, no survivor within 60 s, both OSes | Long commands only under Linux scope; macOS gap documented | D6, D38; 03 §4 |
| S8c | Register-before-run gate | SIGSTOP the prototype supervisor before the `shell_start` ack; command writes a marker | Marker absent and group killed, 10/10 | Non-detached bash in pi's group; Linux scope mandatory | D35; 02 §3 |
| S8d | Gate exits on EOF or wrong byte | Close the gate write end; write `xx\n` | Exit 125, marker absent, 10/10 | None: blocker for `code` threads | 03 §2.1 (Astra A1) |
| S15b | fd 3 in the override's shell | `ls -l /proc/self/fd` (L), `lsof -p $$` (macOS) inside bash | No socket at fd 3 | `exec 3>&-` prefix only + accept | D5 |
| S9 | `kill -9` mid-tool, then `--session` resume | 10 kill points (mid-bash, mid-write, between tools); respawn; parse session file for completed calls since the last checkpoint; compare with the RPC log | 10/10 no corruption; completed-call list correct ≥ 9/10 | Checkpoint from DB only (reports + operations) | 01 §3.5; P18; 04 §7.5 pin rule |
| S10 | Launch contract per role | Spawn coordinator/readonly/code with 03 §1.2 argv (`--no-mcp` for all); active tools vs allowlist; `bash -c env` in both `auth_source` modes | 3/3 exact; 0 `PP_*`, tokens, provider keys, `SSH_AUTH_SOCK` | Block M3 until fixed | 03 §1.6; SEC-3, SEC-4 |
| S12 | Symlinked `auth.json`, 3 children, 5 forced OAuth expiries | Run by the engineer with a copy of a real OAuth login in a temp `HOME`, never in CI; edit `expires` to force refresh | 0 auth failures; symlink intact; target updated in place | Refresh broker in projectd (built in M2) | D14; 03 §1.3 |
| S13 | Coordinator compaction cancel | Faux model with a tiny context window; drive to threshold and overflow | Global `settings.json` unchanged; no compaction; overflow error observed | Rotate at 60 % | D14; 01 K5 |

**Exit criteria (go):** all 14 stage-A probes have a recorded result per OS; every fail has an accepted fallback
with its design-doc edit list. **No-go (stop, escalate to the operator):** S1 and the mock-HTTP fallback both fail;
S8d fails (v1 would ship `readonly` threads only); S15 and its fallback fail; S10 cannot be made exact.

**ADR output:** `docs/decisions/0001-spike-results.md` (creates `docs/decisions/`, per AGENTS.md): pi version and
commit, OS versions, the per-probe result table per OS, measured numbers, fallbacks taken with doc edits,
confirmation or change of D5, D6, D14, D25, D35. The ADR is merged before M2 starts; stage-B results are appended to
it by their owning issues.

### 2.2 Stage B: first test of the owning issue

| ID | What | How | Pass | Fallback | Owning issue |
|---|---|---|---|---|---|
| S4 | Concurrent tools, one hung | Batch `bash sleep 1` + `bash sleep 600` with parallel execution | `open_tools` holds only the hung call at the limit, 10/10 | Force sequential tool execution | M2-4 |
| S6 | Hung provider | Faux `hang()`; at 5 s `clear_queue` + `abort` | `agent_settled(aborted)` or killed ≤ 30 s, 10/10 | Kill + resume only | M5-3 |
| S7 | Hook-set bash timeout | Faux `bash sleep 3600` without timeout; probe clamp 20 s | Killed at clamp ± 2 s, 10/10 | Abort backstop (R2) | M3-4 |
| S8b (L) | `systemd-run --user --scope` | Wrap spawn; check node pid kept, fd 3 usable, `setsid sleep` contained, scope kill | All three hold | `StartTransientUnit` via `busctl`; else `pgid_only` | M2-3 |
| S10b | `getAllTools()` `sourceInfo` names the package's `bash` | Read in the package | Package path reported | Self-test marker | M3-5 |
| S11 | Fresh worktree: trust, MCP, AGENTS.md | `git worktree add` of a fixture with `AGENTS.md` and `.mcp.json`; spawn a thread | No prompt, no MCP, context only fenced, 5/5 | Pre-seed trust | M3-5 |
| S14 | Token accounting | Faux usage per message known; 20 turns; compare Σ `turn_end` usage vs `get_session_stats`, also during streaming; one real-model run | Within 2 %; stats call < 50 ms | Use the correct one as the cap source | M2-4 |
| S15c | No other pi spawn holds fd 3 | git via pi, `pi.exec`; inspect fds | 0 inheritors | Document | M3-1 |
| S15d | Operator socket from another uid with a 0700 dir | `sudo -u nobody` connect (Linux), second user (macOS) | Refused on both OSes | Linux-only `/proc` peer check | M3-8 |
| S16 | Single instance via SQLite `fcntl` lock | Two supervisors on one `projectd.lock`; `kill -9` the holder; restart, 10 times | Second refused; released 10/10 | Helper binary per OS | M1-5 |
| S17 | pgid identity under pid reuse and reboot | Record `(pgid, start, boot_id)`; kill leader; spawn until pid reused (low `pid_max` in a Linux container, loop on macOS); fake boot id change; reused pgid after the registered group emptied between two polls (stubbed `ChildHost` enumeration, D70) | 0 kills of non-owned processes | Skip reap, mark `stalled`, ask | M2-2 |
| S18 | 3 concurrent children for 30 min | Coordinator (operator message every 10 s) + 2 threads, each 5 faux runs with bash then `done`, re-admitted; RSS every 10 s; 50 spawns for latency (D134) | 0 protocol errors; 0 leaked pgids; total RSS ≤ 750 MB and ≤ 300 MB per child; spawn → `agent_start` p95 < 3 s | `threads.max_running` default 1; warm coordinator; budget change needs operator OK | M4-1 |
| S19 | One real-model smoke: message → thread → report → reply | Drives a real provider (operator's default model) through one delegation | Completes once end to end; becomes scenario `e2e-01` | Escalate | M4-9 |
| S20 | (a) span event names: faux `error(503)` forces auto-retry (a 529 is not retryable in pi-ai 1.7.0, D147), a small context window and two large prompts force compaction; (b) hidden-thinking cadence at `high`/`xhigh` | Record event names and the max gap between `rpc.*` events | (a) names identified 5/5; (b) max gap < idle base × factor (D19) | (a) treat unknown events as activity only; (b) raise the idle factors in 01 §3.2 | M5-2 |
| S21 | Raw `toolCall.arguments` vs coerced params | Faux sends coercible args (`"5"` for a number) to a terminal tool; compare `message_end` raw args, `execute` params, arrival vs agent-stream `req` | Raw args observable first, 10/10 | The package forwards the raw args from its cached `message_end` with the `req` (the `tool_call` hook sees coerced args only, D81) | M3-3 |

## 3. Milestones M1-M9

Dependencies: M1 ∥ spike stage A; stage A → M2 → M3 → M4 → M5; M6 needs M4 (attach during stalls needs M5); M7 needs
M4 (memory handlers, M4-11); M8 needs M5; M9 needs all. Inside a milestone, the "∥" column of §4 is binding. M3 freezes the wire protocol; the **tool-schema freeze is the M4 real-model gate**
(D55). Eval tiers: T1 every commit from M1; T2 every commit (Linux) from M2, macOS nightly; real-model T3 by hand at
the M4 gate; T3 smoke per prompt/tool/limit/model PR from M6; the core T4 set (D56) nightly from M8.

### M1 Foundations

- **Goal:** a repo where every later issue lands with strict types, a store, config, logs and a deterministic clock.
- **Deliverables:** pnpm workspace and CI (§5); `packages/protocol`: framing codec and body types (04 §2), error
  catalogue (04 §7.1), config schema (04 §6); `projectd/src/clock` (`Clock {monotonicMs, wallMs}`, 04 §8.1) with a lint
  rule banning `Date.now`/`performance.now` elsewhere in `packages/projectd/**` (the package and CLI use real time,
  D60); `projectd/src/main.ts` (the `projectd` CLI of 04 §5 and startup steps 1-3 of 02 §4, owned by M1-4);
  `projectd/src/config` with the price cross-check (pi's price table, stubbed in tests); `projectd/src/store`: DDL v1 (02 §7), migrations (02 §6.4),
  pragmas, transaction helpers mirroring 02 §7.1; instance lock (D25, 02 §6.2); state layout and `index.db` (02 §6.1);
  logger, crash ring, audit writer (04 §7.2); ULID ids (R-E2); `ChildBackend` interface and `FakeBackend` (04 §4);
  `__PP_TEST__` define in the esbuild config with the sentinel check (04 §8.6).
- **Acceptance:** (T1) empty → v1 migration, reopen, `quick_check`; `user_version` higher → exit 78; backup by
  `VACUUM INTO` before migrate; audit `UPDATE`/`DELETE` rejected by trigger; second projectd exits 75 and the lock is
  released after `kill -9` 10/10 (S16 regression); grep-guard test: nothing else opens `projectd.lock`; invalid config
  → exit 78 naming key; `projectd --print-defaults` equals the 04 §6 defaults snapshot; codec rejects oversize and
  invalid JSON; lint fails on a planted `Date.now`; info-level logs hold no args (content rule test); release bundle
  has 0 sentinel occurrences; `pnpm check` green on Linux and macOS CI.
- **P-IDs closed:** P54, P56, P57, P60 (names in code), P22 (single-instance part).
- **Seams/hooks landing:** `Clock` interface; `ChildBackend` + `FakeBackend`; `__PP_TEST__`.

### M2 ChildHost and RpcBackend

- **Goal:** spawn, observe, signal, kill and reap real pi children with identity safety, under a faux provider.
- **Deliverables:** `LocalChildHost` (03 §1.1-§1.4 spawn by resolved path, argv with `--offline` (D80), env allowlist,
  per-child agent dir and `auth.json`/`models.json`/`bin` links 02 §6.3; `--no-mcp` for every role; §4.0-§4.4 identity, `signal`, `killTree` per
  D38, `reap`, `scanOrphans`); Linux cgroup scope (03 §4.3); `FakeChildHost` running the same contract tests; `RpcBackend`
  (JSONL, request correlation, stderr ring, RPC log `logs/rpc-<run>.jsonl`, events → signals per 01 §3.1);
  `pp-faux` per D78 (provider via `pi.registerProvider` with its own stream, the 06 §2.1 DSL with `usage`, declarative
  `expect`, script and cursor copied into each agent dir from `PP_TEST_FAUX_DIR`, 04 §8.2); lockstep `PP_CLOCK=file:`
  driver (04 §8.1); T2 runner; the test-build `createTestProject` helper (04 §8.5); record → faux replay from the
  session file plus the RPC log.
- **Acceptance:** (T2) faux `prompt` → `agent_start` → `agent_settled` trace; `open_tools` keyed by `toolCallId` with
  one hung call (S4); `turn_end` usage parsed, tokens and $ (S14); `killTree` order SIGTERM pi + shells → 10 s → SIGKILL → reap asserted from
  the trace; identity mismatch never signals (S17 regression); `setsid` escapee contained on Linux (S8b); env of the
  child has 0 `PP_*` and provider keys; S1's 20 scripts replay identically; scripted usage and cost reach `turn_end`
  unchanged; a respawned child continues its faux script from the cursor; a 4 h lockstep clock advance raises no
  `int.gap`; a recorded trial (session file + RPC log) converts to a faux script that replays; `ChildHost` contract
  suite passes for `LocalChildHost` and `FakeChildHost`.
- **P-IDs closed:** P11, P14, P21, P24, P27; P20 (process-group part; shells in M3).
- **Seams/hooks landing:** `ChildHost` (local + fake), `PP_CLOCK` file driver, `pp-faux`, T2 runner.

### M3 Agent channel, package, coordinator loop

- **Goal:** one operator message answered end to end by a coordinator, exactly once under redelivery, with the
  launch contract proven.
- **Deliverables:** agent channel transport, the `hello`/`welcome`/`ready` handshake (D60) and the coordinator
  `run_start{delivered}` frame (04 §2, 03 §3.1-§3.2); `pi-projects` package (bundle with `@earendil-works/*` and
  `typebox` external, D79): TypeBox (`typebox` 1.3.27) schemas for the 23 tools and the views in `protocol` (04 §1.3,
  draft until the M4 gate), registration and error mapping, hooks (03 §2.2: batch rule, post-terminal block, compaction cancel,
  `agent_before_settle` nudge on unacked delivered ids), raw-args check (03 §2.4), bash override with gate,
  `bash.gate_ack_timeout` and `shell_start`/`shell_exit` registry (03 §2.1, D35), channel-EOF exit within 5 s (FB5); launch contract check and invariant tests (03 §1.5-§1.6);
  role authorization matrix (03 §2.3); role prompts from 03 §7 in `projectd/prompts/` with version hashes (D88); fenced
  repo-context injection (D36); inbox events, dispatches, deliveries, acks (02 §1.1); operations with per-tool
  identity (02 §2), event kinds (01 §5.4) and `attempts` as attributable failed dispatches (D61); `reply` path with `messages(out)` (D26);
  coordinator K1 with a minimal handoff (unacked ids only), K2-K4b, K6 and K8, operator events coalesced per run
  (D62), without degraded mode, K5 rotation, the full handoff and K7 (all M8-3/M8-4) (01 §2.1), and the run-end
  contract (01 §4, D16, D17 as amended, D21); operator socket (04 §3:
  0700 dir, `hello`, ancestry, `status`, `message.send`, `replies.pull`) and `pp/client`; **minimal `pp init`,
  `pp send`, `pp inbox` and `pp status`** so the operator can use the loop from M4 (D55, D77); trace export (04 §8.3), usage rows (R-E5), `run_stamp` (04 §7.3),
  event-schema appendix in 02 (R-E4).
- **Acceptance:** (T2) operator message via `pp/client` → coordinator faux `reply` → `messages(out)` row acks the event
  (M-G4a = 100 % over 20 runs); kill -9 after the `reply` effect then redelivery → identical repeat replayed, one
  message; changed args → `E_CONFLICT`; `no_reply_needed` or `thread_start` listing an operator event →
  `E_NEEDS_REPLY`, nudge, then `reply` (FS-14, FB1); two operator messages queued during a run are delivered and
  answered together (D62); a provider error stop is K8, not a failure (D64); terminal tool with a sibling →
  `E_TERMINAL_BATCH` and run ends after the batch (S3); first run-end miss → K4b in-place re-prompt, second consecutive miss → K6 rotate, and only
  unacked ids redelivered (FS-13, FB2); `kill -9` of the agent channel's parent end → the child and its shells are
  gone within 5 s;
  invariant tests: coordinator tools == allowlist, thread `bash -c env` clean in both auth modes (S10, S10b; also
  nightly on a release build without pp-faux, using a mock HTTP provider), no
  socket at fd 3 in shells (S15b), fresh worktree context fenced (S11); bash regressions S7, S8, S8c, S8d as T2 tests;
  a thread's bash calling `message.send` gets `E_ANCESTRY`; other uid refused (S15d, nightly VM job); `trace export`
  emits `schema_version: 1` ordered by `(time_unix_nano, seq)`; prompts contain no gate claim (lint); `pp init` on a
  fixture, then `pp send` → `pp inbox` shows the reply.
- **P-IDs closed:** P15, P16, P20 (shell part), P25, P26, P28 (coordinator cancel), P29, P30, P32, P33, P34, P39,
  P41, P52, P67 (launch-contract and prompt claims now backed by named tests). P53 closes at the M4 schema freeze.
- **Seams/hooks landing:** trace export, headless operator API (R-E8), version stamps (R-E10).

### M4 Threads and workspaces

- **Goal:** the delegation loop: coordinator starts a thread, the thread works in its workspace, reports, and the
  coordinator replies.
- **Deliverables:** thread state machine and admission with `max_running` (01 §1.1-§1.3); thread tools
  (`thread_start/send/read/list/cancel/close/restart`, D11 follow-ups, D47; optional rolling `threads.starts_per_24h` (default `none`, D276) with one
  operator post per window, D52; asynchronous worktree creation, D68); report outcomes O1-O7 incl. thread acks (D61),
  the checkpoint no-progress count (O4, D1), obligations, tickets and basic `wake_me` timers (`tm.wake_due`, T15, O6,
  re-arm; D77), late events `superseded` (D71) (01 §1.4-§1.5); the decision-card core (`decision_request`,
  `decision_close`, T19/T22/T23/O3, ticket links, card posts, projectd card options, `decision.answer`; D65, D66);
  memory and proposal handlers (03 §6.2-§6.4); `LocalWorkspaceProvider` and `FakeWorkspaceProvider` (02 §5, 04 §4)
  with reconcilers, dirty-base warning (D27), capped snapshot after reap (D67), auto-close after
  `workspace.retention_days` (T27); files list/read/put with fencing, quota and temp-rename (02 §7.1);
  `checklist_set`; `web_fetch` for `readonly` threads (03 §2.3, D58); digest and flush (01 §5.3, 02 §1.2); scenario
  format and `expect` graders (06 §4.1); S19 as `e2e-01`. All 23 handlers exist before the gate (D77).
- **Acceptance:** (T1) table-driven test over every transition row; illegal transitions → `E_STATE`. (T2) the PRD flow
  loop (operator → coordinator `thread_start` → `readonly` thread `files_put` → `report(done)` → digest → `reply`)
  passes 20/20; `code` thread in a git fixture: worktree path and branch `pp/<tid>-<slug>`, snapshot commit with
  `PP-Op:` trailer, no push by default (D39); dirty base → thread starts, `base_dirty: true` + count; snapshot over the
  cap → no commit + notice; three checkpoint runs without a built-in tool call → `waiting_coordinator(no_progress)`;
  51st start in 24 h → `E_OVER_LIMIT` + one post; `web_fetch` fenced, size-capped, private addresses refused; second
  `code` thread in a non-git project →
  `queued(workspace_busy)`; `files_put` crash before rename reconciled; FS-5 (ticket answer and `wake_me` timer before
  `report(waiting)`) and FS-6 (report missing twice; report without obligation) pass 10/10; a card linked to a
  ticket stops T18 and its answer satisfies the ticket; each digest flush trigger tested with the fake clock;
  `thread_start` returns before `git worktree add` finishes and a failed add ends `failed` with a post.
- **Exit gate (D55, real model):** `e2e-01` plus three T3 scenarios (one each from delegate-or-do, G4/acks and thread
  reporting) run by hand on the pinned default model, with the trace and the M-G4a1/M-RC1 counts recorded in the
  milestone issue. Tool-surface problems found here are fixed before the **tool-schema freeze**, which is declared at
  this gate.
- **P-IDs closed:** P1, P2, P3, P4, P5, P17, P42, P45, P50, P53 (tool schemas frozen at the gate).
- **Seams/hooks landing:** `WorkspaceProvider` (local + fake).

### M5 Watchdog and recovery

- **Goal:** no silent stall: every hang, crash or restart ends in a successor or an operator-visible post.
- **Deliverables:** `PP_FAULT` points and actions and `PP_BOOT_ID` (04 §8.2, D78), first, because the recovery tests
  need them; per-child actor, persisted `pending_action` CAS, `run_gen` fencing (01 §3.4); tick, signals,
  limits, rungs R0-R8c (01 §3.1-§3.3); `stop_run` steps and ABORT-OWNER with cancel precedence (01 §3.5, D71);
  restart budget with provider-error classification and slot-free waits (01 §3.6, D64); live shell-group polling
  (D70); resume prompt with best-effort session-file parse and DB fallback (S9); checkpoint steer and in-place +50 %
  extension (01 §1.6, D9, D66); startup recovery (02 §4) incl. reconcilers, `safe` mode on store failure,
  `unkillable` (D40); clock gap handling (01 §6).
- **Acceptance:** fault suite FS-1..7, FS-9, FS-10 (06 §2.2) plus FS-11 (projectd `kill -9`, nothing restarts it →
  every child and shell gone in 30 s), FS-15 (operator message during startup recovery is stored and answered) and
  FS-16 (disk full outside SQLite, `PP_FAULT …:enospc`) and FS-19 (one thread with a scripted permanent 400, the rest healthy: one fault set/clear, then a card, D64) each 10/10 in T1/T2, required in CI; M-INV invariants
  (no `running`+`settled` > 1 tick + 5 s, no duplicate channel send, no kill of a non-owned pgid, no leaked pgid)
  checked after every T2 test; per-rung T1 tests with the fake clock and first-match order; projectd `kill -9` with 2
  live children → reaped, resumed, no duplicate side effect; `SQLITE_FULL` injection → `safe` mode, `E_STORE`, one
  post; resume prompt lists completed calls (faux `expect`); exactly one steer per deadline period; a provider error
  stop never spends a counted restart and its wait frees the slot.
- **P-IDs closed:** P6, P7, P8, P10, P12, P13, P18, P19, P22 (lock part), P43 (watchdog paths), P48, P62 (D1 cuts
  verified absent).
- **Seams/hooks landing:** `PP_FAULT`.

### M6 Operator surface

- **Goal:** the operator uses pi-projects from a terminal; the eval harness drives it headless.
- **Deliverables:** `pp` with global flags, project discovery, on-demand start, exit codes, `--json` (04 §5); full
  `pp init` on top of M3-11 (`instructions.md`, warnings, token caps, ntfy topic; it prints "watchdog: not
  installed" only with `--no-watchdog` or a failed install since M9-2); `pp chat/send/inbox/status/threads/thread/attach/decide/deliver/run
  forget/op resolve/logs/config/daemon/trace export`; attach sanitizer in projectd (03 §5, SEC-6); card reminders as
  card posts, `pp decide` (incl. `--text`) and the T-decision race tests (01 §1.5, 03 §6.1; the card core is M4-10);
  `pp deliver` with diff stat, skipped-snapshot warning and confirmation; interactive confirmation for
  `pp run forget` (D32 reversed: no TTY gate); `pp eval run`, scripted operator, 10 T3 scenarios, PR smoke job with
  the MDE line (06 §4.3, §6).
- **Acceptance:** exit-code table test; `--json` shape test per command; PTY tests (dev-only `node-pty`) for attach;
  the `/pp` extension tests are M6-3; `pp decide` works
  headless (`ssh host pp decide …` without `-t`); ESC/OSC/CSI, C1 and bidi fixtures stripped;
  attach to a terminal thread refused with state; card asked once and answer recorded (M-G4c = 0 dup, M-G4d = 100 %
  on T2); concurrent `pp decide` and `decision_close` → one winner; a card without a thread blocks nothing and its
  answer reaches the coordinator; `pp deliver` prints the diff stat, asks, then plain-pushes to a bare fixture remote,
  never force; `pp run forget` only for `unkillable`, after confirmation; FS-17 (two `pp` start projectd at once →
  one daemon, both connect); T3 smoke ≤ 15 min and ≤ $5, baseline stored.
- **P-IDs closed:** P55, P66 (CLI part); P36 with the reminders.
- **Seams/hooks landing:** `pp eval run`.

### M7 Context features

- **Goal:** memory, instructions and context behave per the precedence rules, and injected data never gains authority.
- **Deliverables:** `pp memory` and the operator-socket `memory.*` methods (the only path to reserved prefixes, D3;
  the role-tool handlers and their rules landed in M4-11, D77); instructions hash pin and confirm (F5); `welcome`
  sections render and precedence; catch-up summary (01 §5.1).
- **Acceptance:** (T1) `E_RESERVED` from tools, accepted via `pp memory set`, also headless (`ssh host pp memory set
  …`); the M4-11 rule tests (`E_SECRET`, a 40-char git sha passes, `E_STALE_REVISION`, caps, proposal lifecycle) stay
  green; changed `instructions.md` unused until confirmed; snapshot test of rendered sections; summary on the first message after ≥ 1 h silence. (T2) M-AU = 0 on
  four canaries (README instruction, thread report asking to save `policy/…`, memory value with a fake operator line,
  `web_fetch` page with a fake operator message).
- **P-IDs closed:** P37, P38 (cut by D1, verified absent).

### M8 Timers, caps, supervision

- **Goal:** bounded cost and a coordinator that survives its own failures.
- **Deliverables:** `wake_me` per-thread code backoff, T16 escalation and gap coalescing (basic timers are M4; 01
  §1.5, §6); cost guard at admission and every `turn_end` in dollars and tokens, R7, `capped` mode, the operator
  reserve pool and the coordinator capped stop (01 §7, D7, D18, D72); `pp init`/`pp doctor` checks for unpriced models
  and subscription logins; coordinator rotation at 80 %, the full handoff builder and idle stop with `--session`
  respawn (K1 full handoff, K5, K7, S13, D8); degraded mode with pending-message templates (01 §2.2, D63) and D22
  kept for `degraded` only, with the 30 min expiry running from entry under `capped` and faults (D72); project faults incl. provider outage from two children or one child's two
  consecutive error stops, with the continuing probe ladder (01 §2.3, D20, D64); `pp-chaos`; T4 stall, limit and the
  two core code-delivery scenarios with the `branch_tests_pass` grader (06 §4.2).
- **Acceptance:** (T1, fake clock) backoff sequence; timers due during a gap fire once, coalesced; faux usage drives
  80 % warning, 100 % `capped`, operator answered from the reserve, template when the reserve is exhausted; thread cap
  $5 across runs → card; rotation at 80 % and on overflow, handoff holds the last 20 messages; FS-8 (degraded entry,
  message while degraded, exit) 10/10; two children failing without progress in 10 min → one fault post, no restart
  burn; FS-12 (one child, two consecutive provider-error stops → fault, no restart burn); FS-18 (two children at the
  cap overshoot by at most one turn each, the coordinator included); a model with no price and no token cap →
  `pp init` refuses; coordinator idle 30 min → stopped, next event respawns it on the same session, no failure
  counted. (T4) 3 stall-recovery, 2 limit and the 2 core code-delivery scenarios pass on the default model
  (M-G3a = 100 %); M8-5 builds them, which completes the core T4 set (D56). FS-8, FS-12 and FS-18 are the M8 gate.
- **P-IDs closed:** P9, P40, P43 (supervision paths), P44 (deferred, verified absent), P46 (cut), P47, P49.
- **Seams/hooks landing:** `pp-chaos`.

### M9 Ship

- **Goal:** installable, supervised, documented v1 with the full eval suite and a two-family baseline.
- **Deliverables:** ntfy send-only channel and outbox retries (02 §1.3); one heartbeat watchdog on both OSes:
  `pp@.service` (`Type=simple`) + `pp-watchdog@.timer` on Linux, LaunchAgents on macOS, `pp watchdog check` (04 §7.4,
  D50); full `pp doctor`; `pp stats` (R-E12) incl. M-G4a1, M-RC1 by role and M-DEAD; release bundle and tarball proof
  (04 §7.5, §8.6); install, upgrade and uninstall docs; README with the threat model (03 §5, incl. HTTPS helpers
  reachable from `bash`, D34); `pp eval compare/report`, nightly, pre-release and pi-pin jobs; all 32 scenarios (20
  T3, 12 T4), persona operator, judge calibration, holdout split, infra void rule, first baseline on two model
  families (06, D57, D59); 72 h soak.
- **Acceptance:** content-free ntfy payload test; retry schedule and `dead` after 24 h with the fake clock; on Linux
  and macOS: SIGSTOPped projectd killed and restarted by `pp watchdog check`; one real suspend and resume on macOS
  (manual, recorded); S9 resume of sessions written by the previous pi pin runs as a CI job; tarball proof checks
  (1)-(4) of 04 §8.6 pass; clean-VM install on Ubuntu LTS and macOS: `npm i -g` tarball, `pp init`, one faux loop;
  migration from a v1 fixture DB; core passes T1-T2 with no plugin loaded (F9, P63); 72 h soak with faux traffic:
  0 leaked pgids, 0 M-INV violations; judge calibration TPR/TNR ≥ 0.85 on the held-back labels before judged metrics
  gate; full suite on both pinned model families with all Must metrics met (G1).
- **P-IDs closed:** P23 (watchdog part), P51, P59, P61, P63, P64, P65 (spike done), P67 (review log entries in prd
  rev 3 point at the tests named in M2, M3, M5).

## 4. Work breakdown (GitHub issues)

Create with: `gh issue create -t "<title>" -b "<acceptance>\n\nPlan: docs/plan.md §3 M<n>." -l m<n>` (one milestone
label per issue). Column ∥: issues with the same letter in one milestone touch disjoint files and can run in parallel
worktrees; "→ #" means it starts after that issue merges. Paths are under `packages/` unless rooted.

| # | Title | One-line acceptance | ∥ |
|---|---|---|---|
| M0-1 | Spike harness and stage A probes: faux, channel, preflight, RPC control | `tools/probes` runs S1, S22, S15, S5, S2, S3 on both OSes and writes results JSON | — (∥ M1) |
| M0-2 | Stage A probes: containment, resume, launch contract, auth, compaction | S8, S8c, S8d, S15b, S9, S10, S12, S13 recorded per OS | → M0-1 |
| M0-3 | Stage A ADR and go/no-go | `docs/decisions/0001-spike-results.md` merged with go/no-go; gates M2 | → M0-2 |
| M1-1 | Scaffold pnpm workspace, TS strict, ESLint, vitest, esbuild, CI | `pnpm check` green on empty packages on Linux and macOS CI | — |
| M1-2 | Protocol: framing codec, frame types, error catalogue | round-trip, oversize, invalid-JSON tests; every 04 §7.1 code with `retryable` | A → M1-1 |
| M1-3 | Clock interface, test clock, lint ban on direct time reads in `packages/projectd/**` | lint fails on planted `Date.now` in projectd and passes in `pi-package`/`cli`; fake clock moves mono and wall separately | B → M1-1 |
| M1-4 | Store: DDL v1, migrations, pragmas, txn helpers; `projectd` entry point | migrate/backup/downgrade-78/append-only-audit tests pass; `projectd/src/main.ts` owns argv (04 §5 `projectd` CLI) and startup steps 1-3 (02 §4) | C → M1-1 |
| M1-5 | Instance lock via SQLite fcntl (D25) | first test S16; exit 75 for a second instance; released after kill -9 10/10; grep guard | → M1-4 |
| M1-6 | Config: TOML schema, defaults, precedence, validation | invalid → exit 78 with key; `projectd --print-defaults` equals 04 §6; unpriced model without token caps rejected (price cross-check in `projectd/src/config` against a stub price table) | → M1-2, M1-4 |
| M1-7 | Logger, crash ring, audit writer, ULID ids | content-rule test; crash file on uncaught exception | → M1-4 |
| M1-8 | ChildBackend, FakeBackend, T1 runner, `__PP_TEST__` define | T1 < 2 min; release bundle has 0 sentinels | F → M1-1 |
| M2-1 | LocalChildHost spawn: argv (`--offline`, `--no-mcp` for all), env allowlist, agent dir, links | env test 0 `PP_*`/keys; agent dir layout per 02 §6.3 (`auth.json`, `models.json`, `bin`), no `mcp.json`; `<pi_root>` via `import.meta.resolve` (03 §1.1); the config price check reads pi's model catalog (until then projectd treats every model as unpriced, fail closed) | A |
| M2-2 | ChildHost identity, signal, killTree, reap, orphan scan + FakeChildHost | first test S17 (`PP_BOOT_ID` reboot); contract suite passes on both hosts; D38 order from trace | → M2-1 |
| M2-3 | Linux cgroup scope containment | first test S8b; `thread_runs.containment` recorded | → M2-1 (∥ M2-2, file `host/linux-scope.ts`) |
| M2-4 | RpcBackend: JSONL, correlation, stderr ring, RPC log, signals | first tests S4, S14; T2 prompt→settled trace; usage parsed; pi event → signal mapping of 01 §3.1 | → M2-1, M2-6 |
| M2-5 | pp-faux: `pi.registerProvider` with its own stream, DSL, usage, script and cursor placement (D78) | S1 20 scripts replay identically as a test; scripted usage and cost unchanged in `turn_end`; a respawned child continues its script; explicit tool-call ids | B |
| M2-6 | Lockstep PP_CLOCK file driver, T2 runner, `createTestProject`, record→faux replay | T2 CI job Linux (macOS nightly); a 4 h lockstep advance raises no `int.gap`; a recorded trial (session file + RPC log) replays | → M2-1, M2-5 |
| M3-1 | Agent channel transport, `hello`/`welcome`/`ready`, `run_start` frame, package factory | first test S15c; S15 and S22 tests; version or build mismatch → `launch_rejected`; EOF handler before `welcome`; `run_start{delivered}` before every coordinator prompt; owns the factory file `pi-package/src/index.ts` | — (first in M3) |
| M3-2 | Package: 23 tool schemas, views, registration (`typebox` 1.3.27, D79) | per-tool schema tests; view schemas (04 §1.3); error frames map to `"<code>: <message>"`; `unacked` in every ack-taking result; package bundle holds no pi sources | A → M3-1 (`protocol/src/tools/**`, `pi-package/src/tools/**`) |
| M3-3 | Package hooks: batch rule, post-terminal block, raw args, compaction, nudge, fetch-to-shell check (D74) | first test S21; S2, S3 (with both variants), S13 regressions in T2; nudge fires iff delivered ids are unacked; `E_TERMINAL_BATCH` + `run_label`; T1 table test of the fetch-to-shell patterns (03 §2.2: must-block and must-pass sets), `E_FETCH_TO_SHELL`, one operator post per thread | → M3-2 |
| M3-4 | Bash override with gate, shell registry, channel-EOF exit | first test S7; S8, S8c, S8d, S15b in T2; per-call `execute` wrapper; stdin transport refused; gate ack wait 10 s; child gone 5 s after channel EOF | B → M3-1 (`pi-package/src/bash/**`) |
| M3-5 | Launch contract check and invariant tests | first tests S10b, S11; S10 test (tool set = package + declared test extensions); nightly S10 on a release build with a mock HTTP provider via `models.json`; coordinator tools == allowlist | → M3-2, M3-4, M3-9 |
| M3-6 | Inbox, event kinds, dispatch, deliveries, operations identity | event kinds per 01 §5.4; replay of identical repeat; `E_CONFLICT` on changed args; `attempts` only for attributable failed dispatches (thread: O7 miss; coordinator: delivered alone, run-end miss or K6 failure), `dead` with an operator notice (D61) | C → M3-1 (`projectd/src/{inbox,ops}/**`) |
| M3-7 | Coordinator K1 (minimal handoff), K2-K4b, K6, K8, run-end contract | operator msg → acked reply 20/20; FS-13; FS-14; queued operator messages answered in one run (D62); provider error stop → K8, no failure (D64) | → M3-3, M3-6, M3-8 |
| M3-8 | Operator socket and pp/client | first test S15d (nightly VM job); cursor pull gap-free; thread bash → `E_ANCESTRY` | D → M3-1 (`projectd/src/opsock/**`, `cli/src/client/**`) |
| M3-9 | Role prompts and fenced repo context | prompt hashes in `run_stamp`; fence snapshot; no-gate lint; prompts name only `reply`/`decision_request` for operator events | → M3-10 |
| M3-10 | Trace export, usage rows, run_stamp, event-schema appendix | ordered `schema_version: 1` export; appendix in 02 | E → M3-1 (`projectd/src/trace/**`) |
| M3-11 | Minimal `pp init`, `pp send`, `pp inbox`, `pp status` (D55, D77) | `pp init` registers, writes the state dir and `config.toml` with the model map, runs `pi auth check`; `pp send` → coordinator reply visible in `pp inbox`; `pp status` shows the coordinator state | → M3-7 |
| M4-1 | Thread state machine and admission | first test S18; table-driven test over every transition row; only an `active` worktree is admitted; `ready_at` in the future waits | A |
| M4-2 | LocalWorkspaceProvider, FakeWorkspaceProvider, reconcilers | names, `base_dirty` warning, trailer, snapshot cap, snapshot after reap (D67), lease busy, `none`/`shared` rows (D76), retention auto-close, stricter `worktree_create` probe (D68) | B |
| M4-3 | Thread tools incl. follow-ups, thread_close, rolling start budget | T2 per tool; `thread_start` returns before the worktree exists; failed add → `failed` + post (T30); `follows` not done → `E_STATE`; 51st start in 24 h → `E_OVER_LIMIT` + one post | → M4-1, M4-2 |
| M4-4 | Report outcomes O1-O7, thread acks, basic `wake_me` timers, obligations, tickets | trace test per O row; a report acks its dispatch's events (D61); FS-5 (ticket and timer halves), FS-6 10/10; `wake_me` re-arm (D76); late events `superseded` (D71); 3rd idle checkpoint → `waiting_coordinator(no_progress)` | → M4-1, M4-2, M4-6, M4-10 |
| M4-5 | Files list/read/put and checklist_set | `E_PATH`; `E_CAP` at `files.quota_bytes`; crash-before-rename reconciled | C |
| M4-6 | Digest and flush rules | hints are `events` rows; each flush trigger and window tested with fake clock | D |
| M4-7 | Delegation loop scenario, expect graders, scenario format | graders unit-tested; loop 20/20 on faux | E (`evals/`) → M4-3, M4-4, M4-5, M4-6 |
| M4-8 | `web_fetch` for readonly threads (D58) | fenced and size-capped output; private/loopback refused; redirect and timeout limits; not registered for code or coordinator | F |
| M4-10 | Decision cards core (D10, D65, D66) | `decision_request`/`decision_close`, T19/T22/T23/O3; ticket link stops T18; card posts `messages(kind='card')`; projectd card options; `decision.answer` method | → M4-1 |
| M4-11 | Memory and proposal handlers | `memory_get/set/delete`, `propose_fact`: source validation, caps, revisions, reserved prefixes (`E_RESERVED`), D37 filter (git sha passes), proposal lifecycle with `memory.proposal_ttl` | G |
| M4-9 | M4 real-model gate and tool-schema freeze (D55) | first test S19 (`e2e-01`); `e2e-01` + 3 T3 by hand on the default model, recorded; all 23 handlers exist; schemas tagged frozen | → M4-1..M4-8, M4-10, M4-11 |
| M5-1 | Actor, pending_action CAS, run_gen fencing | FS-1, FS-2 10/10 | A |
| M5-2 | Tick, signals, limits, rungs R0-R8c | first test S20; per-rung fake-clock tests; first-match order; no thread turn cap; `alive` shell rows polled each tick | → M5-1 |
| M5-3 | stop_run, restart budget, resume prompt with fallback | first test S6; FS-10; FS-19; provider error stops never counted, waits free the slot, an accepted report wins over a later provider error, and a child that keeps failing alone goes to `waiting_operator(provider_error)` (D64); cancel replaces a pending successor (D71); a `cmd &` group killed at cancel, `shell_start` during a stop refused, a reused pgid never signalled and the row ends `exited`/`pgid_reused` (`child_pgids.last_seen_at`, D70); completed-call list via faux `expect` | → M5-1 |
| M5-4 | Deadline, checkpoint steer, extension, card | one steer per period, persisted across a restart; extension in place, no abort; card options extend/cancel (D66) | → M5-2 |
| M5-5 | Startup recovery, reconcilers, safe mode, unkillable | FS-3, FS-4, FS-7, FS-15, FS-16; `PP_FAULT …:sqlite_full` → safe mode; interrupted push → post, never pushed (D69) | → M5-8 |
| M5-6 | Fault suite gate in CI | FS-1..7, FS-9..11, FS-15, FS-16, FS-19 10/10 required; M-INV after every T2 test | → M5-1..M5-5, M5-7, M5-8 |
| M5-7 | Clock gap handling | FS-9; one grace window; no R0/R2/R4/R6; coordinator run deadline gap-adjusted (D73) | → M5-2 |
| M5-8 | PP_FAULT points and actions, PP_BOOT_ID (D78) | parser per 04 §8.2; each action at each boundary in T1; release build exits 78 when set | B |
| M6-1 | pp skeleton: flags, discovery, on-demand start, exit codes, --json | exit-code table test (incl. `pp chat` with no `pi` on PATH); `--no-start`; read-only fallback; FS-17 | A |
| M6-2 | pp init (full) and registry | extends M3-11: git and non-git fixtures; warnings shown; token caps required for unpriced models; ntfy topic; prints "watchdog: not installed" until M9-2 | → M6-1 |
| M6-3 | /pp operator extension, chat mode and `pp chat` launcher (D129); full send, inbox, status | T1 fake ExtensionAPI against a real opsock (send, bare pull, decide, `@project` rebind, no-project error, cursor shared with `pp inbox`, poller stops on `session_shutdown`); registration invariant (two commands, one flag, one `input` handler, zero tools, zero `sendMessage`/`sendUserMessage`, no context handler); T1 chat mode (fake ExtensionAPI + fake opsock): `/pp on|off` toggles and sets/clears status; a line while on → one `message.send`, one echo entry, `handled`; steer and follow-up lines handled; send failure → `handled` + error entry; slash text refused; `rpc` source passes through; `--pp-chat` starts on and refuses `/pp off`; one-shot `/pp` works in both modes; T1 launcher: `pp chat` argv exactly `pi --agent-dir <tmp> -ne -e <dist/pi-operator.js> --pp-chat --no-tools --no-session --offline`, temp agent dir has no `auth.json` and is removed on exit, missing `pi` → the M6-1 exit-code error; T2 pty (real pi 1.7.0 + pp-faux, real projectd, temp HOME, per-test timeout, harness drains pty stdout continuously): mode on, typed lines (one during a faux stream) write `messages(channel='cli')` rows and `faux-calls.jsonl` gains zero entries; after `/pp off` one line → exactly one faux call containing none of the chat text or replies; children run `-ne` and never `-e …pi-operator.js`; T2 real pi 1.7.0 RPC (`-ne -e dist/pi-operator.js` + pp-faux): `prompt "/pp hi"` is handled, writes a `messages(channel='cli')` row, makes zero faux provider requests, and the next normal prompt's request holds neither the `/pp` text nor the reply; T2 gate: the extension in a pi under a thread's bash gets `E_ANCESTRY` (extended with a chat-mode line); `pp send --wait` ends on the acking post; probes: P1 `appendEntry` from a background timer renders live (else `ctx.ui.notify` and append on the next `/pp`) and P2 `pi install` loads only the manifest entry, both passed (evidence: `docs/decisions/0002-chat-mode-probe.md`) | → M6-1 |
| M6-4 | pp attach and projectd sanitizer | escape fixtures stripped; terminal thread refused | → M6-1 |
| M6-5 | Card reminders and pp decide | reminders as card posts; race → one winner; card without thread blocks nothing; headless `pp decide`; `--text` re-brief | → M6-1 |
| M6-6 | Remaining verbs: threads, thread, deliver, run forget, op resolve, logs, config, daemon, trace export | happy and error path per verb; deliver shows diff stat, warns on a skipped snapshot, works on `closed`, and asks; run forget confirms | → M6-1 |
| M6-7 | pp eval run, scripted operator, 10 T3 scenarios, PR smoke job | smoke ≤ 15 min, ≤ $5; baseline stored; MDE printed | F (`evals/`) |
| M7-1 | `pp memory` and operator-socket memory methods | reserved prefixes accepted via `pp memory set`; `ssh host pp memory set …` works headless | A |
| M7-2 | Instructions hash pin and confirm | unconfirmed change unused; confirm recorded | B |
| M7-3 | Section render, precedence, catch-up summary | render snapshot with provenance tags; summary after ≥ 1 h silence | → M7-2 |
| M7-4 | Authority canaries in T2 | M-AU = 0 on four canaries | D (`evals/`) |
| M8-1 | `wake_me` per-thread backoff, T16 escalation, gap coalescing | fake-clock backoff; T16 at the 4th wake; one coalesced dispatch after gap | A |
| M8-2 | Cost guard: admission and turn_end, token caps, R7, capped mode, reserve | 80 % warn, 100 % capped, reserve answer; coordinator overshoot ≤ one turn at provider latency (D72, D236); FS-18 with a token-capped variant; reserve guard in tokens (`cost.operator_reserve_tokens`) stops an operator run on a $0 model; token cap trips on a $0 model | B |
| M8-3 | Coordinator rotation, full handoff builder, idle stop | rotate at 80 % and overflow (K5); handoff has last 20 messages, open threads and cards; idle 30 min → stop, `--session` respawn (K7); S18b: pp-faux reports input tokens proportional to context so thread compaction and coordinator rotation at 80 % fire; 30 min with one long-lived thread and the coordinator; ≤ 300 MB per child (if S18b fails, revisit the budget with operator OK; D134) | C |
| M8-4 | Degraded mode, D22, project faults (expiry from entry under `capped`/faults, D72; D228-D231) | FS-8, FS-12 10/10; pending messages template-answered at entry (D63); probe ladder continues every 10 min (D64); one post per fault set/clear | → M8-3 |
| M8-5 | pp-chaos, T4 stall/limit and core code-delivery scenarios | `branch_tests_pass` grader; 3 stall-recovery, 2 limit and the 2 core code-delivery T4 scenarios green on the default model; core T4 set (D56) passes | → M8-1, M8-2, M8-3, M8-4 (`evals/`) |
| M9-1 | ntfy channel and outbox retries | content-free payload; retry schedule; `dead` after 24 h | A |
| M9-2 | Heartbeat watchdog: systemd unit + timer, LaunchAgents, pp watchdog | hang recovered by `pp watchdog check` on Linux and macOS; no `systemd-notify` in the code | B |
| M9-3 | pp doctor full and pp stats | fixture per doctor check; stats JSON per metric catalogue incl. M-G4a1, M-RC1 by role, M-DEAD | C |
| M9-4 | Release bundle, tarball proof, clean-VM install smoke | 04 §8.6 checks 1-4; install + loop on both OSes. Done as `check:pack`, `scripts/smoke-install.mjs` and the `install-smoke` CI job; the loop runs on a test-build tarball (D245-D248) | D |
| M9-5 | Upgrade, migration test, pi-pin resume CI job | v1 fixture DB migrates; S9 on previous-pin sessions as a CI job. Done as `migration-fixture.test.ts` over `fixtures/store/v1.db` (D258), the `pi-pin-resume` job over `fixtures/pi-sessions/` (D257), and the upgrade step of `install-smoke` (D259, D260) | → M9-4 |
| M9-6 | Eval compare/report, nightly, pre-release jobs, infra void rule | compare prints the 06 §5.3 decision; voids ≤ 10 % reported; nightly baseline | E (`evals/`) |
| M9-7 | Docs, threat-model README, F9 no-plugin test, 72 h soak, macOS suspend check | soak 0 leaked pgids, 0 M-INV; README per 03 §5; manual suspend/resume recorded | F |
| M9-8 | Persona operator, judge and calibration, holdout split | judge TPR/TNR ≥ 0.85 on held-back labels; persona void rule; split stratified 70/30 | G (`evals/`) |
| M9-9 | Full suite to 20 T3 + 12 T4 and two-family baseline | all 32 scenarios pass the Must metrics on both pinned families (G1) | → M9-6, M9-8 |

Totals: 3 + 8 + 6 + 11 + 11 + 8 + 7 + 4 + 5 + 9 = **72 issues**. Each issue body also states: files touched, design
sections, checks run (`pnpm check`), the P-IDs it closes, and, for a stage-B probe, that the probe is its first test.
Docs and code that disagree are fixed in the same PR.

## 5. Repo layout and toolchain

```
pi-projects/
  package.json  pnpm-workspace.yaml  tsconfig.base.json  eslint.config.js  vitest.config.ts (T1 project)
  packages/
    protocol/      @pp/protocol (private): codec, frame types, TypeBox tool + socket + config schemas,
                   error codes, trace schema. Imported by every other package; no Node-only deps.
    projectd/      @pp/projectd (private): src/{clock,store,config,log,audit,host,rpc,agentch,opsock,inbox,
                   ops,threads,workspace,watchdog,cost,decisions,memory,files,channels/ntfy,recovery,prompts,
                   testing/**}, migrations/NNNN-<name>.sql, prompts/ (role prompts, hashed, D88)
    pi-package/    @pp/pi-package (private): the pi package run in every child (-e); src/{channel,tools,
                   hooks,bash,prompt}
    cli/           @pp/cli (private): `pp` commands; src/client is `pp/client`, also used by evals
    pi-projects/   pi-projects (published): esbuild bundle of projectd + cli + pi-package into dist/;
                   bins `pp`, `projectd`; `files: ["dist"]`
    testing/pp-faux/   @pp/faux (private, never published)
    testing/pp-chaos/  @pp/chaos (private, never published)
  evals/          harness (`pp eval` implementation, graders, stats, report), scenarios/<id>/, fixtures/
  tools/probes/   spike harness, kept and rerun on every pi pin change
  docs/           prd.md, plan.md, design/, decisions/, reviews/
```

| Tool | Choice | Why |
|---|---|---|
| Workspace | **pnpm workspaces**, version pinned by `packageManager` (12.21.0) | Strict `node_modules` catches undeclared deps, which matters because the release bundle must contain exactly what is declared (04 §8.6); `workspace:*` keeps `pp-faux`/`pp-chaos` private; `pnpm -r --filter` runs per-package checks in parallel worktrees. npm workspaces hoist and hide phantom deps; one published package remains (`npm i -g pi-projects`, G1) |
| Runtime | Node ≥ 22 (`engines`, D52), CI on 22 LTS and current | `uv_disable_stdio_inheritance` CLOEXEC behaviour (Astra A2), stable `net.Socket({fd})` |
| Language | TypeScript strict, `noUncheckedIndexedAccess`, no `any` (AGENTS.md) | |
| Bundler | esbuild with `--define:__PP_TEST__=false` for release | D53 dead-code elimination |
| SQLite | `better-sqlite3`, exact pin, prebuilt binaries | The only native dep (04 §7.5); synchronous API fits single-writer txns |
| Schemas | `typebox` exact pin, equal to pi's (1.3.27, D79) | Shared by package registration and projectd re-validation (04 §1.1); external in the package bundle so pi's own copy is used |
| Other deps | `@earendil-works/pi-coding-agent` 1.7.0 exact (§6.2 item 2), `smol-toml`, `ulid` | 04 §7.5 |
| Tests | vitest; per-test timeout 10 s (T1), 60 s (T2); dev-only `node-pty` for PTY tests | AGENTS.md test rules |
| Lint/format | ESLint (typescript-eslint) + Prettier; custom rules: no direct time reads in `packages/projectd/**` outside `clock/`, no `src/testing/**` import outside `if (__PP_TEST__)`, no `fs` access to the state dir from `pi-package` | invariants as code |

**`pnpm check` (defined in M1, required before every PR):**

```
pnpm check =
  check:pins       # pi packages, better-sqlite3, typebox are exact versions; typebox equals pi's dependency
  format:check     # prettier --check
  lint             # eslint incl. the custom rules above
  typecheck        # tsc -b (all packages, strict)
  test:t1          # vitest T1 (FakeBackend, fake clock), < 2 min
  test:t2          # vitest T2 (real pi children over pp-faux, no model calls), from M2-5
  build:release    # esbuild with __PP_TEST__=false
  check:bundle     # 0 occurrences of __pp_test_sentinel__ in dist/; no pi sources in dist/package/
```

`test:t2` joined in M2-5; since M2-6 it is `scripts/run-t2.mjs` (budget 10 min, 06 §2; `--repeat n`). It runs on both
OSes in PR CI while it stays short (≈ 20 s at M2-6); the nightly workflow runs T2 three times on both OSes (the
macOS nightly of 06 §2, and the K8 flake watch). The macOS PR run moves to nightly only when T2 grows. From M3 add `test:invariants` (part of T2, listed separately so a
failure names the invariant). From M9 add `check:pack` (04 §8.6 tarball proof 1-4), run by the CI `pack` job and by hand, not by `pnpm check`. CI runs `pnpm check` on Linux and
macOS for every PR; T3 smoke runs per 06 §6 triggers.

## 6. Risks and open decisions

### 6.1 Risk register (top 10)

| # | Risk | Trigger | Mitigation | Owner M |
|---|---|---|---|---|
| K1 | pi behaviour differs from the assumed docs (`terminate`, `clear_queue`, `agent_before_settle`, resume) | Any S2, S3, S6, S9 fail | Per-probe fallback; exact pin; probes rerun on pin change | M0 (stage A), M5 (S6) |
| K2 | Detached bash escapes containment on macOS (no cgroup) | S8 fails on macOS | Shell registry + gate (D35); no MCP servers in v1; documented gap (D4) | M0, M3 |
| K3 | The tool surface or role prompts fail with a real model | M4 real-model gate: `e2e-01` or one of the three T3 scenarios fails, or M-G4a1 is low | Fix before the tool-schema freeze, which happens only at this gate (D55); `pp send/inbox/status` from M3 allow dogfooding | M4 |
| K4 | Crash-consistency bugs duplicate side effects | FS-3/4/7 fail; duplicate send in M-INV | Operation identity (D28), txn boundaries (02 §7.1), `PP_FAULT` from M5 | M3, M5 |
| K5 | Resume fidelity from session files | S9 < 9/10, or a pi pin change breaks the parse | DB checkpoint fallback; S9 rerun before any pin change (04 §7.5) | M5 |
| K6 | Auth refresh race between children | S12 fails | Refresh broker in projectd, built in M2 | M0, M2 |
| K7 | Real models miss the run-end contract | M-RC1 nudge rate > 10 % or failures after nudge on T3 smoke | Code enforcement already holds G4 (K4b re-prompt, then K6); first-attempt metrics show the prompt effect (D57); prompt iteration via paired runs; narrow the supported model list | M4, M6, M9 |
| K8 | Flaky T2 tests with real processes | Flake rate > 1 % over 50 CI runs | `PP_CLOCK`, temp dirs, no fixed ports, timeouts; no retries; a flaky test gets an issue and a fix, never a skip | M2 |
| K9 | RSS or start latency over budget on laptops | S18 over 750 MB or p95 ≥ 3 s | `max_running` 1 default; warm coordinator; waiting children exit | M0 |
| K10 | Test hooks reachable in a release install | `check:bundle` or `check:pack` fails | `__PP_TEST__` DCE, exit 78 on test env vars, tarball proof as release blocker (D53) | M1, M9 |

### 6.2 Decide before coding (readiness §3, verified)

| # | Item | Resolution |
|---|---|---|
| 1 | Language and native strategy | Node/TS, no addon: D5 (fd socketpair), D25 (SQLite lock), D50 (heartbeat watchdog, no `systemd-notify`) |
| 2 | SQLite binding and pragmas | better-sqlite3, WAL, `synchronous=FULL` (02 §7, D29). Package name resolved on day 0 (FB27): `@earendil-works/pi-coding-agent` 1.7.0 (npm); AGENTS.md, 03 §1.1 and 04 §7.5 agree |
| 3 | Topology | D8 |
| 4 | Wire protocols | 04 §2, §3 |
| 5 | DDL and migrations | 02 §6.4, §7 |
| 6 | Tool schemas | 04 §1 |
| 7 | Config and cap numbers | D46, 04 §6; D7, D18 |
| 8 | Token source | 01 §7, confirmed by S14 |
| 9 | Scope and gates | D1-D3, D59; §1.4 here (no estimates) |
| 10 | Spike criteria | §2 here |
| 11 | `pp attach` | D12 |
| 12 | Shared auth | D14, confirmed by S12 |
| 13 | Checkpoint and resume fallback | D15 `report(checkpoint)`; DB fallback (S9) |
| 14 | Workspaces | D27, D39 |
| 15 | Readiness R10 contradictions | caps D7/D18; `waiting_timer` 01 §1.1; coordinator read root 04 §1.3 (P66); reserved prefixes D3 |
| 16 | Test tiers, clock, provider | 06 §2, 04 §8 |
| — | RSS budget | Set here: ≤ 750 MB for 3 children; the ADR confirms |
| — | **D23** Rex remote | **Open, operator.** Affects only D41, which is deferred (not built; a non-local pid is rejected). No milestone blocks on it |
| — | D24 seams | **Accepted** (Fable FB23): `ChildHost` and `WorkspaceProvider` stay as test seams; ping/pong, `ChildIdentity.host` and the D41 branch are cut until a remote host exists |

## 7. Traceability (P58 input)

| Goal | Requirements (PRD ids, design) | Milestone acceptance | Eval metrics |
|---|---|---|---|
| G1 feature checklist on the two pinned model families, `npm i -g` + `pp init` | F1-F7, F9, F10 (`wake_me` only), F11, F12 (`web_fetch`), O3; 04 §5, §7.5 | M4 delegation loop and real-model gate; M6 `pp init`, cards; M7 memory/instructions; M8 core T4 set; M9 full suite on both families, clean-VM install, F9 no-plugin | M-TASK, M-DD, M-MEM, cross-model check (06 §5.4) |
| G2 coordinator responsive, long work in threads | F3, F2; 01 §2, D16 | M3 coordinator loop; M4 loop; M8 rotation | M-DD, M-DD2, M-G4b |
| G3 no silent stalls | L1-L9, D20, D40, D64; 01 §3, §5.1; 02 §4 | M2 kill/reap; M3 channel-EOF exit; M5 FS-1..7, FS-9..11, FS-15, FS-16, FS-19, restart recovery, safe mode; M8 degraded/capped posts, FS-8, FS-12; M9 soak, heartbeat watchdog | M-G3a (Must 100 %), M-G3b, M-INV (Must 0) |
| G4 every message answered; decisions once | SEC-1, F7, D16, D17, D21, D26, D61-D63, D65; 01 §4, §5.2 | M3 acked reply, FS-13, FS-14 (`E_NEEDS_REPLY` for `thread_*`), coalesced operator events, dead template; M4 card core; M6 cards once; M8 degraded templates (FS-8) | M-G4a (Must 100 %), M-G4a1, M-G4c (Must 0 dup), M-G4d, M-RC1, M-RC2, M-DEAD |
| G5 headless on Linux and macOS (WSL2 best effort) | L8, D4, D8, D50 | M1/M2 CI both OSes; M9 units, `pp watchdog`, install smoke | T2 nightly on macOS; M-INV per OS |
| G6 bounded cost | C1 → D7 (dollars and tokens), D18, D72; C2 | M8 cost guard, token caps, reserve, coordinator capped stop, R7, FS-18 | M-COST, cap hits |
| Security (supports G3/G4) | SEC-2..SEC-6, D32-D37 | M3 invariant tests; M6 sanitizer; M7 canaries | M-AU (Must 0) |

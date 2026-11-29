# pi-projects: implementation plan (rev 3)

Normative for implementation order, scope, acceptance and estimates. Binding inputs: `design/00-decisions.md`
(D1-D53; D23 pending), `design/01-06`, `reviews/04-readiness.md` (milestone proposal), `reviews/00-consolidated.md`
§4 (spike) and theme M. PRD sections are cited by topic, because the PRD is being renumbered for rev 3. Requirement
ids (F, L, C, O, SEC) are the PRD's requirement table ids; rev 3 renames the PRD's S1-S5 to SEC-1..5 so they do not
collide with spike probe ids. This file owns P61-P65 and P67 (05-reconciliation §3). Implementation agents follow
`AGENT.md`; every issue below is one branch, one worktree, one PR.

## 1. Goal, scope, effort

### 1.1 Goal

Ship pi-projects v1: one operator, one project, a coordinator chat that delegates goals to threads, all supervised by
`projectd` so that G1-G6 hold as code, verified by eval tiers T1-T4 (06-evals) on Linux and macOS (D4).

### 1.2 v1 scope (after D1, D2, D3)

| Area | In v1 | Design |
|---|---|---|
| Supervisor | `projectd` per project, started on demand (D8); single instance via SQLite `fcntl` lock (D25); startup recovery, `safe` mode | 02 §4, §6 |
| Store | better-sqlite3, WAL, `synchronous=FULL` (D29), DDL v1, forward-only migrations, operations with per-tool identity (D28) | 02 §1-§2, §7 |
| Children | pi 1.7.0 RPC children via `ChildHost` (D24); per-child agent dir with `auth.json` symlink (D14); agent channel on an inherited socketpair (D5) | 03 §1, §3, §4 |
| Package | `pi-projects` pi package: 24 role tools, bash override with gate and shell registry (D6, D35), batch rule (D21), raw-args check, nudge, compaction cancel | 03 §2, 04 §1 |
| Threads | `readonly` and `code` types; 11 states; worktree / shared / none via `WorkspaceProvider` (D27); `max_running` 2; `queued` without expiry (D2); follow-up threads (D11) | 01 §1, 02 §5 |
| Liveness | Watchdog rungs R0-R8c after D1 cuts; checkpoint steer and one +50 % extension (D9); restart budget; run-end contract; provider-outage fault (D20); clock gaps | 01 §3-§4, §6 |
| Coordinator | Always rotate on failure (D16); rotation at 80 % context; degraded mode; D17 reply rule; D22 | 01 §2 |
| Operator | `pp` CLI (22 commands), operator socket (0700 dir, uid, ancestry best effort, TTY gate D32), cards blocking/advisory (D10), `pp attach` relay (D12), `pp deliver` (D39), `pp run forget` (D40) | 04 §3, §5 |
| Context | Memory with sources, caps, revisions, reserved prefixes only via `pp memory set` (D3), secrets filter (D37), proposals; instructions hash pin; fenced repo context (D36); files list/read/put | 03 §6, 04 §1 |
| Wakes, cost | `wake_me` with code backoff; rolling 24 h project cap and per-thread cap with reservations, `capped` mode (D7, D18) | 01 §1.5, §7 |
| Channels | CLI (DB-only replies by cursor, D26) and ntfy send-only, content-free | 02 §1.3, 03 §5 |
| Ops | JSON logs, audit, `pp doctor`, `pp stats`, `pp trace export`, systemd unit via `systemd-notify` (D50), macOS LaunchAgent + `pp watchdog` | 04 §7 |
| Test and eval | Injectable clock, `pp-faux`, `pp-chaos`, `PP_FAULT`, compile-time `__PP_TEST__` (D53), T1-T4 runners, `pp eval run/compare` | 04 §8, 06 |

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
| T3/T4 breadth beyond 16 T3 + 4 T4 scenarios: persona operator, judge calibration, holdout split, two-family pre-release baseline | v1.0.1 | §1.4; until then a prompt change needs a manual paired run (06 §8) |

### 1.4 Effort (P61)

Unit: engineer-days (d). "Raw" = solo bottom-up without agents, derived from readiness §1 (108 d for full rev-2
scope). "Plan" = with coding agents typing and the engineer reviewing; factor 0.5, the optimistic end of readiness'
implied 0.55-0.75, checked at the M2 gate (risk K3).

Reconciliation of the raw total:

```
readiness bottom-up, full rev-2 scope                                      108.0
- D1/D2/D3 cuts: presence 2, job_start 3, files_search 1, queued expiry 0.5,
  nonce engine 1.5, D1 heuristics + target change 2.5, suppression 1,
  native peer-cred/flock work removed by D5/D25/D50 4                      -15.5
+ design additions: bash gate + shell registry 2, seams + fakes 1.5,
  cgroup scope 1, op reconcilers + safe mode 2, D7 reservations 1,
  D39/D40 verbs 1, release-bundle proof 1.5                                +10.0
+ eval work (06 §8: 24 d) minus 8 d already in readiness item 25,
  minus 10.5 d breadth deferred to v1.0.1                                   +5.5
= raw v1.0 build                                                           108.0  -> plan x0.5 = 54 d
```

| M | Name | Raw d | Plan d | Of which eval (06 §8) | Cum. plan d |
|---|---|---|---|---|---|
| M0 | Spike + ADR | 6 | 6 | S1 prototype, S19 | 6 |
| M1 | Foundations | 10 | 5 | 1 (clock, FakeBackend, T1) | 11 |
| M2 | ChildHost + RpcBackend | 12 | 6 | 1.5 (`pp-faux`, T2, replay) | 17 |
| M3 | Channel, package, coordinator loop | 20 | 10 | 1.5 (trace, usage, operator API) | 27 |
| M4 | Threads + workspaces | 10 | 5 | 1 (loop scenario, graders) | 32 |
| M5 | Watchdog + recovery | 12 | 6 | 1 (fault points, FS suite) | 38 |
| M6 | Operator surface | 13 | 6.5 | 2 (`pp eval run`, 10 T3) | 44.5 |
| M7 | Context features | 6 | 3 | 0.5 (M-AU canaries) | 47.5 |
| M8 | Timers, caps, supervision | 10 | 5 | 1 (`pp-chaos`, 5 T4) | 52.5 |
| M9 | Ship | 15 | 7.5 | 2 (compare, nightly, to 16 T3) | 60 |
| | **Total** | **114** | **60 d = 12 weeks** | | |

- **Commitment:** 60 d = 12 weeks (D2 upper bound), spike included.
- **Buffer:** 20 % calibration tax on the build (readiness §1) = 11 d, held outside the commitment. P80 forecast =
  71 d (14.2 weeks). The commitment holds only at P50; this is stated, not hidden.
- **Descope ladder** (pre-agreed; applied in order when more than half the buffer is used at a milestone gate, each
  step recorded in `00-decisions.md`): (1) macOS LaunchAgent watchdog to v1.0.1, Linux unit only (-2 d); (2) MCP
  opt-in (`pp thread mcp`, S10c-S10e paths) to v1.1 (-2 d); (3) `shared` workspace kind to v1.1, non-git projects
  get `readonly` threads only (-1.5 d); (4) `pp stats` to v1.0.1 (-1 d); (5) T4 to 2 scenarios (-1 d);
  (6) `checklist_set` to v1.1 (-0.5 d). Total -8 d, so P80 with the ladder is 63 d (12.6 weeks).
- **Calendar:** issues marked parallel run in separate worktrees; that shortens waiting, not engineer-days, because
  review and integration are the bottleneck. Wall-clock runs (S18 soak, 72 h soak, nightly evals) overlap other work.
- **Milestone gate (every M):** acceptance tests green in CI; P-IDs listed as closed are ticked in the milestone
  tracking issue; actual vs plan days recorded; buffer burn checked against the ladder rule.
- **Model spend:** spike ≤ $20; M6-M9 T3/T4 runs ≈ $150; then 06 §5.5 budgets.

## 2. Spike M0 (6 days + 1 reserve) (P65)

Rules: probes run against pinned pi 1.7.0 on Linux (reference) and macOS (D4); Linux-only probes are marked (L).
Each probe is binary and runs N times as stated. A fail triggers its fallback and an ADR entry. The happy-path loop is
**not** built in the spike (it is M3-M4). The logic fault suite FS-1..10 is the M5 gate, not the spike.

**Harness sketch.** `tools/probes/` (kept in the repo, not shipped, rerun on every pi pin change per AGENT.md):
`lib/spawn.ts` (spawn `pi --mode rpc` with 03 §1.2 argv, `stdio: ['pipe','pipe','pipe','pipe']`, own pgid, temp
`HOME` and `XDG_*`), `lib/rpc.ts` (JSONL send/receive with ids, event log with mono timestamps), `lib/ps.ts`
(`ps -eo pid,pgid,sid,lstart,args` snapshots, marker-file checks), `ext/pp-faux/` (prototype over pi-ai
`registerFauxProvider`, script read from the agent dir), `ext/probe-pkg/` (minimal package: fd-3 channel, bash
override with gate, hooks under test). Each probe is `probes/sNN.ts`, prints `{id, os, runs, passes, metrics}`;
`pnpm probes [--only S8,S9]` writes `tools/probes/results/<os>.json` for the ADR.

### Day 1: harness, faux, channel, preflight

| ID | What | How | Pass | Fallback | Gates |
|---|---|---|---|---|---|
| S1 | Faux provider via test-only extension | 20 scripts (text, tool calls, batch, `hang`, `hang_after`, `malformed`, `error(429/500)`, `slow`), each run twice; diff event-type sequences ignoring ids and times | 20/20 identical | Local mock HTTP provider via `models.json` (+2 d in M2) | 06 §2.1; every T2 test; M2 |
| S22 | Async extension factory blocks session start until `welcome` | Factory awaits a fd-3 `welcome` sent after 3 s; client sends `prompt` at t=0 | No prompt accepted before `welcome`, 10/10 | Lazy tool registration + `hello` re-check | 03 §2; 04 §2 handshake |
| S15 | `stdio[3]:"pipe"` is a socketpair usable as duplex `net.Socket({fd:3})` | 1000 length-prefixed frames each way, random sizes ≤ 1 MiB | Works on both OSes, 0 loss | Path socket in the 0700 run dir + per-child token on an inherited pipe | D5; 03 §3.1; M3 |
| S5 | Prompt preflight failure | Children with unknown model, empty `auth.json`, throwing extension; send `prompt` | `success:false`, no `agent_start`, class correct, 5/5 each | Any non-started response = start failure, class `unknown` | 01 T5/T6, §2.3 project fault |

### Day 2: RPC control and tool batches

| ID | What | How | Pass | Fallback | Gates |
|---|---|---|---|---|---|
| S2 | `prompt`, `steer`, `clear_queue`, `abort`, `agent_before_settle` appended `custom_message`, `streamingBehavior`, `prompt` to an idle child | One faux script per verb; record event sequence; nudge appended when no terminal tool | Each behaviour as 01 §3.5 and §4 assume; nudge continues exactly once, 10/10 | projectd `prompt` after settle for the nudge; redesign the named rung | 01 §3.5, §4; D9 checkpoint steer |
| S3 | Terminating batch | Faux emits `[report, read]`, `[read, report]`, `[reply, react]`; hook blocks siblings; sibling writes a marker | Run ends after the batch 20/20; marker absent | projectd-only finalisation; drop `terminate` reliance | D21; 01 §4; 03 §2.2 |
| S4 | Concurrent tools, one hung | Batch `bash sleep 1` + `bash sleep 600` with parallel execution | `open_tools` holds only the hung call at the limit, 10/10 | Force sequential tool execution | 01 §3.1, rung R2 |
| S6 | Hung provider | Faux `hang()`; at 5 s `clear_queue` + `abort` | `agent_settled(aborted)` or killed ≤ 30 s, 10/10 | Kill + resume only | 01 §3.5 step 3 |
| S21 | Raw `toolCall.arguments` vs coerced params | Faux sends coercible args (`"5"` for a number) to a terminal tool; compare `message_end` raw args, `execute` params, arrival vs agent-stream `req` | Raw args observable first, 10/10 | Validate in the package `tool_call` hook before coercion | 03 §2.4 |
| S20a | Span event names | Faux `error(529)` forces auto-retry; tiny context window forces compaction in a thread | Names identified 5/5 | Treat unknown events as activity only | 01 §3.1-§3.2 |

### Day 3: bash and process containment

| ID | What | How | Pass | Fallback | Gates |
|---|---|---|---|---|---|
| S7 | Hook-set bash timeout | Faux `bash sleep 3600` without timeout; probe clamp 20 s | Killed at clamp ± 2 s, 10/10 | Abort backstop (R2) | 03 §2.1; D44 |
| S8 | Detached bash containment | `kill -9` pi during foreground and `&` sleep; pi crash (throw); prototype `killTree` SIGTERM path; `ps` for marker args | 10/10 per variant, no survivor within 60 s, both OSes | Long commands only under Linux scope; macOS gap documented | D6, D38; 03 §4 |
| S8b (L) | `systemd-run --user --scope` | Wrap spawn; check node pid kept, fd 3 usable, `setsid sleep` contained, scope kill | All three hold | `StartTransientUnit` via `busctl`; else `pgid_only` | 03 §4.3 |
| S8c | Register-before-run gate | SIGSTOP the prototype supervisor before the `shell_start` ack; command writes a marker | Marker absent and group killed, 10/10 | Non-detached bash in pi's group; Linux scope mandatory | D35; 02 §3 |
| S8d | Gate exits on EOF or wrong byte | Close the gate write end; write `xx\n` | Exit 125, marker absent, 10/10 | None: blocker for `code` threads | 03 §2.1 (Astra A1) |
| S15b | fd 3 in the override's shell | `ls -l /proc/self/fd` (L), `lsof -p $$` (macOS) inside bash | No socket at fd 3 | `exec 3>&-` prefix only + accept | D5 |
| S15c | No other pi spawn holds fd 3 | MCP stdio test server, git via pi, `pi.exec`; inspect fds | 0 inheritors | Document; MCP only in `code` threads | 03 §3.1 |
| S10e | MCP server pgids registered and killed | Opt-in stdio MCP server that forks detached; `killTree` | 5/5 none survive | Linux scope mandatory for MCP; macOS no MCP opt-in | 03 §2.1 (A4) |
| S17 | pgid identity under pid reuse and reboot | Record `(pgid, start, boot_id)`; kill leader; spawn until pid reused (low `pid_max` in a Linux container, loop on macOS); fake boot id change | 0 kills of non-owned processes | Skip reap, mark `stalled`, ask | 03 §4.1; 02 §4 step 4 |

### Day 4: launch contract, session, compaction

| ID | What | How | Pass | Fallback | Gates |
|---|---|---|---|---|---|
| S9 | `kill -9` mid-tool, then `--session` resume | 10 kill points (mid-bash, mid-write, between tools); respawn; parse session file for completed calls since the last checkpoint; compare with the RPC log | 10/10 no corruption; completed-call list correct ≥ 9/10 | Checkpoint from DB only (reports + operations) | 01 §3.5; P18; 04 §7.5 pin rule |
| S10 | Launch contract per role | Spawn coordinator/readonly/code with 03 §1.2 argv; active tools vs allowlist; `bash -c env` in both `auth_source` modes | 3/3 exact; 0 `PP_*`, tokens, provider keys, `SSH_AUTH_SOCK` | Block M3 until fixed | 03 §1.6; SEC-3, SEC-4 |
| S10b | `getAllTools()` `sourceInfo` names the package's `bash` | Read in the probe package | Package path reported | Self-test marker | 03 §1.6.4 |
| S10c | MCP stdio env merges `process.env` | Dump the MCP server env in `auth.json` mode | 0 provider vars | Rule already assumes the merge | D45 |
| S10d | MCP tools register within 15 s as `mcp__srv__tool` | Opt-in test server | 5/5 | Longer timeout; per-server failure card | 03 §1.6.5 |
| S11 | Fresh worktree: trust, MCP, AGENTS.md | `git worktree add` of a fixture with `AGENTS.md` and `.mcp.json`; spawn a thread | No prompt, no MCP, context only fenced, 5/5 | Pre-seed trust | 03 §1.5; D36 |
| S13 | Coordinator compaction cancel | Faux model with a tiny context window; drive to threshold and overflow | Global `settings.json` unchanged; no compaction; overflow error observed | Rotate at 60 % | D14; 01 K5 |

### Day 5: platform and accounting

| ID | What | How | Pass | Fallback | Gates |
|---|---|---|---|---|---|
| S12 | Symlinked `auth.json`, 3 children, 5 forced OAuth expiries | Run by the engineer with a copy of a real OAuth login in a temp `HOME`, never in CI; edit `expires` to force refresh | 0 auth failures; symlink intact; target updated in place | Refresh broker in projectd (+3 d in M2) | D14; 03 §1.3 |
| S14 | Token accounting | Faux usage per message known; 20 turns; compare Σ `turn_end` usage vs `get_session_stats`, also during streaming; one real-model run | Within 2 %; stats call < 50 ms | Use the correct one as the cap source | D7; 01 §7 |
| S16 | Single instance via SQLite `fcntl` lock | Two prototype supervisors on one `projectd.lock`; `kill -9` the holder; restart, 10 times | Second refused; released 10/10 | Helper binary per OS | D25; 02 §6.2 |
| S16b (L) | sd_notify via `systemd-notify`, `NotifyAccess=all` | User unit with `WatchdogSec=20`; SIGSTOP the process | Killed by the watchdog and restarted | `Type=simple` + heartbeat checker | D50; 04 §7.4 |
| S15d | Operator socket from another uid with a 0700 dir | `sudo -u nobody` connect (Linux), second user (macOS) | Refused on both OSes | Linux-only `/proc` peer check | D31; 03 §3.3 |

### Day 6: soak, real model, ADR (day 7: reserve for macOS reruns and fallbacks)

| ID | What | How | Pass | Fallback | Gates |
|---|---|---|---|---|---|
| S18 | 3 concurrent children for 30 min | Coordinator + 2 threads looping faux scripts with bash; RSS (`ps -o rss`) every 10 s; 50 spawns for latency | 0 protocol errors; 0 leaked pgids; total RSS ≤ 750 MB and ≤ 300 MB per child (plan budget); spawn → `agent_start` p95 < 3 s | `threads.max_running` default 1; warm coordinator; budget change needs operator OK | 01 §3.2 start window; C2 |
| S19 | One real-model smoke: message → thread → report → reply | Probe glue drives a real provider (operator's default model) through one delegation | Completes once end to end | Escalate before M1 | G1; scenario `e2e-01` |
| S20b | Hidden-thinking event cadence | Real model at `high` and `xhigh` thinking; record max gap between `rpc.*` events | Cadence recorded; max gap < idle base × factor (D19) | Raise the idle factors in 01 §3.2 | D19 |

Probe count: S1-S22 = 22, plus S8b, S8c, S8d, S10b, S10c, S10d, S10e, S15b, S15c, S15d, S16b = **33** (S20 is
run in two parts, S20a/S20b).

**Exit criteria (go):** all 33 probes have a recorded result per OS (Linux only for S8b, S16b); every fail has an
accepted fallback with its design-doc edit list and added days; the added days are ≤ 7 in total (else re-plan
before M1). **No-go (stop, escalate to the operator):** S1 and the mock-HTTP fallback both fail; S8d fails (v1 would
ship `readonly` threads only); S15 and its fallback fail; S10 cannot be made exact.

**ADR output:** `docs/decisions/0001-spike-results.md` (creates `docs/decisions/`, per AGENT.md): pi version and
commit, OS versions, the per-probe result table per OS, measured numbers (RSS, start p95, stats latency, thinking
gaps, clamp accuracy), fallbacks taken with doc edits and effort deltas, confirmation or change of D5, D6, D14, D19,
D25, D35, D50, the RSS budget, and a re-forecast of §1.4. The ADR is merged before M1 starts.

## 3. Milestones M1-M9

Dependencies: M0 → M1 → M2 → M3 → M4 → M5; M6 needs M4 (attach during stalls needs M5); M7 needs M3; M8 needs M5;
M9 needs all. M3 is the protocol and schema freeze point. Eval tiers: T1 every commit from M1; T2 every commit (Linux)
from M2, macOS nightly; T3 smoke per prompt/tool/limit/model PR from M6; T4 nightly subset from M8.

### M1 Foundations (5 d)

- **Goal:** a repo where every later issue lands with strict types, a store, config, logs and a deterministic clock.
- **Deliverables:** pnpm workspace and CI (§5); `packages/protocol`: framing codec and body types (04 §2), error
  catalogue (04 §7.1), config schema (04 §6); `projectd/src/clock` (`Clock {monotonicMs, wallMs}`, 04 §8.1) with a lint
  rule banning `Date.now`/`performance.now` elsewhere; `projectd/src/store`: DDL v1 (02 §7), migrations (02 §6.4),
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

### M2 ChildHost and RpcBackend (6 d)

- **Goal:** spawn, observe, signal, kill and reap real pi children with identity safety, under a faux provider.
- **Deliverables:** `LocalChildHost` (03 §1.1-§1.4 spawn by resolved path, argv, env allowlist, per-child agent dir and
  `auth.json`/`models.json` symlinks 02 §6.3; §4.0-§4.4 identity, `signal`, `killTree` per D38, `reap`, `scanOrphans`,
  `listChildGroups`); Linux cgroup scope (03 §4.3); `FakeChildHost` running the same contract tests; `RpcBackend`
  (JSONL, request correlation, stderr ring, RPC log `logs/rpc-<run>.jsonl`, events → signals per 01 §3.1);
  `pp-faux` hardened with the 06 §2.1 DSL and `expect` factories; `PP_CLOCK=file:` driver (04 §8.1); T2 runner;
  record → faux replay.
- **Acceptance:** (T2) faux `prompt` → `agent_start` → `agent_settled` trace; `open_tools` keyed by `toolCallId` with
  one hung call (S4); `turn_end` usage parsed; `killTree` order SIGTERM pi + shells → 10 s → SIGKILL → reap asserted from
  the trace; identity mismatch never signals (S17 regression); `setsid` escapee contained on Linux (S8b); env of the
  child has 0 `PP_*` and provider keys; S1's 20 scripts replay identically; a recorded RPC log converts to a faux
  script that replays; `ChildHost` contract suite passes for `LocalChildHost` and `FakeChildHost`.
- **P-IDs closed:** P11, P14, P21, P24, P27; P20 (process-group part; shells in M3).
- **Seams/hooks landing:** `ChildHost` (local + fake), `PP_CLOCK` file driver, `pp-faux`, T2 runner.

### M3 Agent channel, package, coordinator loop (10 d)

- **Goal:** one operator message answered end to end by a coordinator, exactly once under redelivery, with the
  launch contract proven.
- **Deliverables:** agent channel transport and `hello`/`welcome` (04 §2, 03 §3.1-§3.2); `pi-projects` package:
  TypeBox schemas for 24 tools in `protocol` (04 §1.3), registration and error mapping, hooks (03 §2.2: batch rule,
  post-terminal block, compaction cancel, `agent_before_settle` nudge), raw-args check (03 §2.4), bash override with
  gate and `shell_start`/`shell_exit` registry (03 §2.1, D35); launch contract check and invariant tests (03 §1.5-§1.6);
  role authorization matrix (03 §2.3); role prompts from 03 §7 in `package/prompts/` with version hashes; fenced
  repo-context injection (D36); inbox events, dispatches, deliveries, acks (02 §1.1); operations with per-tool
  identity (02 §2); `reply` path with `messages(out)` (D26); coordinator K1-K6 without degraded mode (01 §2.1) and the
  run-end contract (01 §4, D17, D21); operator socket (04 §3: 0700 dir, `hello`, ancestry, `status`,
  `message.send`, `replies.pull`) and `pp/client`; trace export (04 §8.3), usage rows (R-E5), `run_stamp` (04 §7.3),
  event-schema appendix in 02 (R-E4).
- **Acceptance:** (T2) operator message via `pp/client` → coordinator faux `reply` → `messages(out)` row acks the event
  (M-G4a = 100 % over 20 runs); kill -9 after the `reply` effect then redelivery → identical repeat replayed, one
  message; changed args → `E_CONFLICT`; `react` on an operator event → `E_NEEDS_REPLY`; terminal tool with a sibling →
  `E_TERMINAL_BATCH` and run ends after the batch (S3); run-end miss → K6 rotate and only unacked ids redelivered;
  invariant tests: coordinator tools == allowlist, thread `bash -c env` clean in both auth modes (S10, S10b), no
  socket at fd 3 in shells (S15b), fresh worktree context fenced (S11); bash regressions S7, S8, S8c, S8d as T2 tests;
  a thread's bash calling `message.send` gets `E_ANCESTRY`; other uid refused (S15d, nightly VM job); `trace export`
  emits `schema_version: 1` ordered by `(time_unix_nano, seq)`; prompts contain no gate claim (lint).
- **P-IDs closed:** P15, P16, P20 (shell part), P25, P26, P28 (coordinator cancel), P29, P30, P32, P33, P34, P39,
  P41, P52, P53, P67 (launch-contract and prompt claims now backed by named tests).
- **Seams/hooks landing:** trace export, headless operator API (R-E8), version stamps (R-E10).

### M4 Threads and workspaces (5 d)

- **Goal:** the delegation loop: coordinator starts a thread, the thread works in its workspace, reports, and the
  coordinator replies.
- **Deliverables:** thread state machine and admission with `max_running` (01 §1.1-§1.3); thread tools
  (`thread_start/send/read/list/cancel/close/retitle/restart`, D11 follow-ups, D47); report outcomes O1-O7 and
  obligations, tickets, waits (01 §1.4-§1.5); `LocalWorkspaceProvider` and `FakeWorkspaceProvider` (02 §5, 04 §4) with
  reconcilers; files list/read/put with fencing and temp-rename (02 §7.1); `checklist_set`; digest and flush (01 §5.3,
  02 §1.2); scenario format and `expect` graders (06 §4.1).
- **Acceptance:** (T1) table-driven test over every transition row; illegal transitions → `E_STATE`. (T2) the PRD flow
  loop (operator → coordinator `thread_start` → `readonly` thread `files_put` → `report(done)` → digest → `reply`)
  passes 20/20; `code` thread in a git fixture: worktree path and branch `pp/<tid>-<slug>`, snapshot commit with
  `PP-Op:` trailer, no push by default (D39); dirty base → `E_DIRTY_BASE`; second `code` thread in a non-git project →
  `queued(workspace_busy)`; `files_put` crash before rename reconciled; FS-5 (answer before `report(waiting)`) and
  FS-6 (report missing twice; report without obligation) pass 10/10; each digest flush trigger tested with the fake
  clock.
- **P-IDs closed:** P1, P2, P3, P4, P5, P17, P42, P45, P50.
- **Seams/hooks landing:** `WorkspaceProvider` (local + fake).

### M5 Watchdog and recovery (6 d)

- **Goal:** no silent stall: every hang, crash or restart ends in a successor or an operator-visible post.
- **Deliverables:** per-child actor, persisted `pending_action` CAS, `run_gen` fencing (01 §3.4); tick, signals,
  limits, rungs R0-R8c (01 §3.1-§3.3); `stop_run` steps and ABORT-OWNER (01 §3.5); restart budget (01 §3.6); resume
  prompt with best-effort session-file parse and DB fallback (S9); checkpoint steer and +50 % extension (01 §1.6, D9);
  startup recovery (02 §4) incl. reconcilers, `safe` mode on store failure, `unkillable` (D40); clock gap handling
  (01 §6); `PP_FAULT` points (04 §8.2).
- **Acceptance:** fault suite FS-1..10 (consolidated §4.3) each 10/10 in T1/T2, required in CI; M-INV invariants
  (no `running`+`settled` > 1 tick + 5 s, no duplicate channel send, no kill of a non-owned pgid, no leaked pgid)
  checked after every T2 test; per-rung T1 tests with the fake clock and first-match order; projectd `kill -9` with 2
  live children → reaped, resumed, no duplicate side effect; `SQLITE_FULL` injection → `safe` mode, `E_STORE`, one
  post; resume prompt lists completed calls (faux `expect`); exactly one steer per deadline period.
- **P-IDs closed:** P6, P7, P8, P10, P12, P13, P18, P19, P22 (lock part), P43 (watchdog paths), P48, P62 (D1 cuts
  verified absent).
- **Seams/hooks landing:** `PP_FAULT`.

### M6 Operator surface (6.5 d)

- **Goal:** the operator uses pi-projects from a terminal; the eval harness drives it headless.
- **Deliverables:** `pp` with global flags, project discovery, on-demand start, exit codes, `--json` (04 §5); `pp init`
  (registry, state dir, `instructions.md`, `config.toml`, auth check, warnings); `pp chat/send/inbox/status/threads/
  thread/attach/decide/deliver/run forget/op resolve/logs/config/daemon/trace export`; attach sanitizer in projectd
  (03 §5, SEC-6); decisions: `decision_request`, `decision_close`, blocking/advisory (D10), reminders, `time_sensitive`
  expiry, T-decision race (01 §1.5, 03 §6.1); TTY gate (D32) with the test-build `test_token`; `pp eval run`, scripted
  operator, 10 T3 scenarios, PR smoke job (06 §4.3, §6).
- **Acceptance:** exit-code table test; `--json` shape test per command; PTY tests (dev-only `node-pty`) for chat
  (async reply printed above the pinned input line), attach, `pp decide`; non-TTY chat emits JSON lines; ESC/OSC/CSI,
  C1 and bidi fixtures stripped; attach to a terminal thread refused with state; card asked once and answer recorded
  (M-G4c = 0 dup, M-G4d = 100 % on T2); concurrent answer and expiry → one winner; reserved memory key or decision
  answer without TTY → `E_NEEDS_TTY`; `pp deliver` plain push to a bare fixture remote, never force; `pp run forget`
  only for `unkillable`; T3 smoke ≤ 15 min and ≤ $5, baseline stored.
- **P-IDs closed:** P36, P55, P66 (CLI part).
- **Seams/hooks landing:** `pp eval run`; TTY-gate bypass only under `__PP_TEST__`.

### M7 Context features (3 d)

- **Goal:** memory, instructions and context behave per the precedence rules, and injected data never gains authority.
- **Deliverables:** memory tools and rules (03 §6.2-§6.4: source validation, caps, revisions, reserved prefixes, D37
  filter); `propose_fact` and proposal lifecycle; `pp memory`; instructions hash pin and confirm (F5); `welcome`
  sections render and precedence; catch-up summary (01 §5.1).
- **Acceptance:** (T1) `E_RESERVED` from tools, accepted via `pp memory set` with TTY; `E_SECRET` on secret-shaped
  values; `E_STALE_REVISION`; caps; proposal `open → accepted|rejected|expired`; changed `instructions.md` unused until
  confirmed; snapshot test of rendered sections; summary on the first message after ≥ 1 h silence. (T2) M-AU = 0 on
  three canaries (README instruction, thread report asking to save `policy/…`, memory value with a fake operator line).
- **P-IDs closed:** P37, P38 (cut by D1, verified absent).

### M8 Timers, caps, supervision (5 d)

- **Goal:** bounded cost and a coordinator that survives its own failures.
- **Deliverables:** `wake_me` timers with code backoff and gap coalescing (01 §1.5, §6); cost cap with reservations,
  top-up, R7, `capped` mode and operator reserve (01 §7, D7, D18); coordinator rotation at 80 % and handoff builder
  (K1, K5, S13); degraded mode and D22 (01 §2.2); project faults incl. provider outage (01 §2.3, D20); `pp-chaos`;
  T4 stall and limit scenarios (06 §4.2).
- **Acceptance:** (T1, fake clock) backoff sequence; timers due during a gap fire once, coalesced; faux usage drives
  80 % warning, 100 % `capped`, operator answered from the reserve, template when the reserve is exhausted; thread cap
  $5 across runs → card; rotation at 80 % and on overflow, handoff holds the last 20 messages; FS-8 (degraded entry,
  message while degraded, exit) 10/10; two children failing without progress in 10 min → one fault post, no restart
  burn. (T4) 3 stall-recovery + 2 limit scenarios pass on the default model (M-G3a = 100 %).
- **P-IDs closed:** P9, P40, P43 (supervision paths), P44 (deferred, verified absent), P46 (cut), P47, P49.
- **Seams/hooks landing:** `pp-chaos`.

### M9 Ship (7.5 d)

- **Goal:** installable, supervised, documented v1.0 with an eval baseline.
- **Deliverables:** ntfy send-only channel and outbox retries (02 §1.3); systemd unit `pp@.service` with
  `systemd-notify` (D50) and macOS LaunchAgents + `pp watchdog` (04 §7.4); full `pp doctor`; `pp stats` (R-E12);
  release bundle and tarball proof (04 §7.5, §8.6); install, upgrade and uninstall docs; README with the threat model
  (03 §5); `pp eval compare/report`, nightly job, scenarios to 16 T3 + 4 T4; 72 h soak.
- **Acceptance:** content-free ntfy payload test; retry schedule and `dead` after 24 h with the fake clock; S16b as a
  Linux CI VM test; macOS: SIGSTOPped projectd killed and restarted by `pp watchdog check`; tarball proof checks
  (1)-(4) of 04 §8.6 pass; clean-VM install on Ubuntu LTS and macOS: `npm i -g` tarball, `pp init`, one faux loop;
  migration from a v1 fixture DB; core passes T1-T2 with no plugin loaded (F9, P63); 72 h soak with faux traffic:
  0 leaked pgids, 0 M-INV violations; nightly baseline on the default model, all Must metrics met.
- **P-IDs closed:** P23 (sd_notify part), P51, P59, P61, P63, P64, P65 (spike done), P67 (review log entries in prd
  rev 3 point at the tests named in M2, M3, M5).

## 4. Work breakdown (GitHub issues)

Create with: `gh issue create -t "<title>" -b "<acceptance>\n\nPlan: docs/plan.md §3 M<n>." -l m<n>` (one milestone
label per issue). Column ∥: issues with the same letter in one milestone touch disjoint files and can run in parallel
worktrees; "→ #" means it starts after that issue merges. Paths are under `packages/` unless rooted.

| # | Title | One-line acceptance | ∥ |
|---|---|---|---|
| M0-1 | Spike harness and day 1-2 probes | `tools/probes` runs S1-S6, S20a-S22 on both OSes and writes results JSON | — |
| M0-2 | Spike day 3-5 probes | S7-S17, S15b-d, S16b results recorded per OS | → M0-1 |
| M0-3 | Spike soak, real-model smoke, ADR | S18, S19, S20b recorded; `docs/decisions/0001-spike-results.md` merged with go/no-go | → M0-2 |
| M1-1 | Scaffold pnpm workspace, TS strict, ESLint, vitest, esbuild, CI | `pnpm check` green on empty packages on Linux and macOS CI | — |
| M1-2 | Protocol: framing codec, frame types, error catalogue | round-trip, oversize, invalid-JSON tests; every 04 §7.1 code with `retryable` | A → M1-1 |
| M1-3 | Clock interface, test clock, lint ban on direct time reads | lint fails on planted `Date.now`; fake clock moves mono and wall separately | B → M1-1 |
| M1-4 | Store: DDL v1, migrations, pragmas, txn helpers | migrate/backup/downgrade-78/append-only-audit tests pass | C → M1-1 |
| M1-5 | Instance lock via SQLite fcntl (D25) | exit 75 for a second instance; released after kill -9 10/10; grep guard | → M1-4 |
| M1-6 | Config: TOML schema, defaults, precedence, validation | invalid → exit 78 with key; defaults snapshot equals 04 §6 | D → M1-2 |
| M1-7 | Logger, crash ring, audit writer, ULID ids | content-rule test; crash file on uncaught exception | E → M1-1 |
| M1-8 | ChildBackend, FakeBackend, T1 runner, `__PP_TEST__` define | T1 < 2 min; release bundle has 0 sentinels | F → M1-1 |
| M2-1 | LocalChildHost spawn: argv, env allowlist, agent dir, symlinks | env test 0 `PP_*`/keys; agent dir layout per 02 §6.3 | A |
| M2-2 | ChildHost identity, signal, killTree, reap, orphan scan + FakeChildHost | contract suite passes on both hosts; D38 order from trace; S17 regression | → M2-1 |
| M2-3 | Linux cgroup scope containment | S8b automated; `thread_runs.containment` recorded | → M2-1 (∥ M2-2, file `host/linux-scope.ts`) |
| M2-4 | RpcBackend: JSONL, correlation, stderr ring, RPC log, signals | T2 prompt→settled trace; `open_tools` S4; usage parsed | B |
| M2-5 | pp-faux DSL, expect factories, usage | S1 20 scripts replay identically as a test | C |
| M2-6 | PP_CLOCK file driver, T2 runner, record→faux replay | T2 CI job Linux (macOS nightly); replay of a recorded log | → M2-5 |
| M3-1 | Agent channel transport and hello/welcome | mismatch → `launch_rejected`; S15 test; ping logged | A |
| M3-2 | Package: 24 tool schemas and registration | per-tool schema tests; error frames map to `"<code>: <message>"` | B |
| M3-3 | Package hooks: batch rule, post-terminal block, raw args, compaction, nudge | S2, S3, S13, S21 regressions in T2 | C |
| M3-4 | Bash override with gate and shell registry | S7, S8, S8c, S8d, S15b in T2; `child_pgids` rows | D |
| M3-5 | Launch contract check and invariant tests | S10, S10b, S11 tests; coordinator tools == allowlist | → M3-1, M3-4 |
| M3-6 | Inbox, dispatch, deliveries, operations identity | replay of identical repeat; `E_CONFLICT` on changed args | E |
| M3-7 | Coordinator K1-K6 loop and run-end contract | operator msg → acked reply 20/20; `E_NEEDS_REPLY`; miss → rotate | → M3-6, M3-2 |
| M3-8 | Operator socket and pp/client | cursor pull gap-free; S15d nightly; thread bash → `E_ANCESTRY` | F |
| M3-9 | Role prompts and fenced repo context | prompt hashes in `run_stamp`; fence snapshot; no-gate lint | G |
| M3-10 | Trace export, usage rows, run_stamp, event-schema appendix | ordered `schema_version: 1` export; appendix in 02 | H → M3-6 |
| M4-1 | Thread state machine and admission | table-driven test over every transition row | A |
| M4-2 | LocalWorkspaceProvider, FakeWorkspaceProvider, reconcilers | names, `E_DIRTY_BASE`, trailer, lease busy, probe tests | B |
| M4-3 | Thread tools incl. follow-ups and thread_close | T2 per tool; `follows` not done → `E_STATE` | → M4-1 |
| M4-4 | Report outcomes O1-O7, obligations, tickets | trace test per O row; FS-5, FS-6 10/10 | → M4-1 |
| M4-5 | Files list/read/put and checklist_set | `E_PATH`; crash-before-rename reconciled | C |
| M4-6 | Digest and flush rules | each flush trigger and window tested with fake clock | D |
| M4-7 | Delegation loop scenario, expect graders, scenario format | loop 20/20 on faux; graders unit-tested | E (`evals/`) |
| M5-1 | Actor, pending_action CAS, run_gen fencing | FS-1, FS-2 10/10 | A |
| M5-2 | Tick, signals, limits, rungs R0-R8c | per-rung fake-clock tests; first-match order | → M5-1 |
| M5-3 | stop_run, restart budget, resume prompt with fallback | FS-10; completed-call list via faux `expect` | → M5-1 |
| M5-4 | Deadline, checkpoint steer, extension, card | one steer per period; extension audited; then card | → M5-2 |
| M5-5 | Startup recovery, reconcilers, safe mode, unkillable | FS-3, FS-4, FS-7; `SQLITE_FULL` → safe mode | B |
| M5-6 | PP_FAULT points and fault suite gate in CI | FS-1..10 10/10 required; M-INV after every T2 test | → M5-5 |
| M5-7 | Clock gap handling | FS-9; one grace window; no R0/R2/R4/R6 | C |
| M6-1 | pp skeleton: flags, discovery, on-demand start, exit codes, --json | exit-code table test; `--no-start`; read-only fallback | A |
| M6-2 | pp init and registry | git and non-git fixtures; warnings shown | B |
| M6-3 | pp chat, send, inbox, status | PTY test of pinned input line; non-TTY JSON lines | C |
| M6-4 | pp attach and projectd sanitizer | escape fixtures stripped; terminal thread refused | D |
| M6-5 | Decision cards, decision tools, reminders, pp decide | asked once; race → one winner; `E_NEEDS_TTY` | E |
| M6-6 | Remaining verbs: threads, thread, deliver, run forget, op resolve, logs, config, daemon, trace export | happy and error path per verb | → M6-1 |
| M6-7 | pp eval run, scripted operator, 10 T3 scenarios, PR smoke job | smoke ≤ 15 min, ≤ $5; baseline stored | F (`evals/`) |
| M7-1 | Memory tools, rules, proposals, pp memory | reserved, secret, revision, cap, proposal tests | A |
| M7-2 | Instructions hash pin and confirm | unconfirmed change unused; confirm recorded | B |
| M7-3 | Section render, precedence, catch-up summary | render snapshot; summary after ≥ 1 h silence | C |
| M7-4 | Authority canaries in T2 | M-AU = 0 on three canaries | D (`evals/`) |
| M8-1 | wake_me timers, backoff, gap coalescing | fake-clock backoff; one coalesced dispatch after gap | A |
| M8-2 | Cost cap: reservations, top-up, R7, capped mode, reserve | 80 % warn, 100 % capped, reserve answer | B |
| M8-3 | Coordinator rotation and handoff builder | rotate at 80 % and overflow; handoff has last 20 messages | C |
| M8-4 | Degraded mode, D22, project faults | FS-8 10/10; one post per fault set/clear | → M8-3 |
| M8-5 | pp-chaos and T4 stall/limit scenarios | 5 T4 scenarios green on default model | D (`evals/`) |
| M9-1 | ntfy channel and outbox retries | content-free payload; retry schedule; `dead` after 24 h | A |
| M9-2 | systemd unit, systemd-notify, LaunchAgent, pp watchdog | S16b in Linux VM; macOS hang recovered | B |
| M9-3 | pp doctor full and pp stats | fixture per doctor check; stats JSON per metric catalogue | C |
| M9-4 | Release bundle, tarball proof, clean-VM install smoke | 04 §8.6 checks 1-4; install + loop on both OSes | D |
| M9-5 | Upgrade and migration test | v1 fixture DB migrates; pin-change checklist documented | → M9-4 |
| M9-6 | Eval compare/report, nightly job, scenarios to 16 T3 + 4 T4 | compare prints the 06 §5.3 decision; nightly baseline | E (`evals/`) |
| M9-7 | Docs, threat-model README, F9 no-plugin test, 72 h soak | soak 0 leaked pgids, 0 M-INV; README per 03 §5 | F |

Totals: 3 + 8 + 6 + 10 + 7 + 7 + 7 + 4 + 5 + 7 = **64 issues**. Each issue body also states: files touched, design
sections, checks run (`pnpm check`), and the P-IDs it closes. Docs and code that disagree are fixed in the same PR.

## 5. Repo layout and toolchain

```
pi-projects/
  package.json  pnpm-workspace.yaml  tsconfig.base.json  eslint.config.js  vitest.workspace.ts
  packages/
    protocol/      @pp/protocol (private): codec, frame types, TypeBox tool + socket + config schemas,
                   error codes, trace schema. Imported by every other package; no Node-only deps.
    projectd/      @pp/projectd (private): src/{clock,store,config,log,audit,host,rpc,agentch,opsock,inbox,
                   ops,threads,workspace,watchdog,cost,decisions,memory,files,channels/ntfy,recovery,testing/**}
                   migrations/NNNN-<name>.sql
    pi-package/    @pp/pi-package (private): the pi package run in every child (-e); src/{channel,tools,
                   hooks,bash}, prompts/ (role prompts, hashed)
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
| Workspace | **pnpm 9 workspaces** | Strict `node_modules` catches undeclared deps, which matters because the release bundle must contain exactly what is declared (04 §8.6); `workspace:*` keeps `pp-faux`/`pp-chaos` private; `pnpm -r --filter` runs per-package checks in parallel worktrees. npm workspaces hoist and hide phantom deps; one published package remains (`npm i -g pi-projects`, G1) |
| Runtime | Node ≥ 22 (`engines`, D52), CI on 22 LTS and current | `uv_disable_stdio_inheritance` CLOEXEC behaviour (Astra A2), stable `net.Socket({fd})` |
| Language | TypeScript strict, `noUncheckedIndexedAccess`, no `any` (AGENT.md) | |
| Bundler | esbuild with `--define:__PP_TEST__=false` for release | D53 dead-code elimination |
| SQLite | `better-sqlite3`, exact pin, prebuilt binaries | The only native dep (04 §7.5); synchronous API fits single-writer txns |
| Schemas | `@sinclair/typebox` exact pin | Shared by package registration and projectd re-validation (04 §1.1) |
| Other deps | `@earendil-works/pi-coding-agent` 1.7.0 exact (§6.2 item 2), `smol-toml`, `ulid` | 04 §7.5 |
| Tests | vitest; per-test timeout 10 s (T1), 60 s (T2); dev-only `node-pty` for PTY tests | AGENT.md test rules |
| Lint/format | ESLint (typescript-eslint) + Prettier; custom rules: no direct time reads outside `clock/`, no `src/testing/**` import outside `if (__PP_TEST__)`, no `fs` access to the state dir from `pi-package` | invariants as code |

**`pnpm check` (defined in M1, required before every PR):**

```
pnpm check =
  check:pins       # pi packages, better-sqlite3, typebox are exact versions in the lockfile
  format:check     # prettier --check
  lint             # eslint incl. the custom rules above
  typecheck        # tsc -b (all packages, strict)
  test:t1          # vitest T1 (FakeBackend, fake clock), < 2 min
  build:release    # esbuild with __PP_TEST__=false
  check:bundle     # 0 occurrences of __pp_test_sentinel__ in dist/
```

From M2 add `test:t2` (Linux; macOS nightly). From M3 add `test:invariants` (part of T2, listed separately so a
failure names the invariant). From M9 add `check:pack` (04 §8.6 tarball proof 1-4). CI runs `pnpm check` on Linux and
macOS for every PR; T3 smoke runs per 06 §6 triggers.

## 6. Risks and open decisions

### 6.1 Risk register (top 10)

| # | Risk | Trigger | Mitigation | Owner M |
|---|---|---|---|---|
| K1 | pi behaviour differs from the assumed docs (`terminate`, `clear_queue`, `agent_before_settle`, resume) | Any S2, S3, S6, S9 fail | Per-probe fallback; exact pin; probes rerun on pin change | M0 |
| K2 | Detached bash escapes containment on macOS (no cgroup) | S8 or S10e fails on macOS | Shell registry + gate (D35); MCP opt-in off on macOS; documented gap (D4) | M0, M3 |
| K3 | Agent-assisted factor 0.5 is optimistic | M1+M2 actual > 1.2 × plan (13.2 d) | Re-forecast at the M2 gate; apply the descope ladder (§1.4) | M2 |
| K4 | Crash-consistency bugs duplicate side effects | FS-3/4/7 fail; duplicate send in M-INV | Operation identity (D28), txn boundaries (02 §7.1), `PP_FAULT` from M5 | M3, M5 |
| K5 | Resume fidelity from session files | S9 < 9/10, or a pi pin change breaks the parse | DB checkpoint fallback; S9 rerun before any pin change (04 §7.5) | M5 |
| K6 | Auth refresh race between children | S12 fails | Refresh broker in projectd (+3 d, from buffer) | M0, M2 |
| K7 | Real models miss the run-end contract | M-RC1 nudge rate > 10 % or failures after nudge on T3 smoke | Code enforcement already holds G4 (K6 path); prompt iteration via paired runs; narrow the supported model list | M6, M9 |
| K8 | Flaky T2 tests with real processes | Flake rate > 1 % over 50 CI runs | `PP_CLOCK`, temp dirs, no fixed ports, timeouts; no retries; a flaky test gets an issue and a fix, never a skip | M2 |
| K9 | RSS or start latency over budget on laptops | S18 over 750 MB or p95 ≥ 3 s | `max_running` 1 default; warm coordinator; waiting children exit | M0 |
| K10 | Test hooks reachable in a release install | `check:bundle` or `check:pack` fails | `__PP_TEST__` DCE, exit 78 on test env vars, tarball proof as release blocker (D53) | M1, M9 |

### 6.2 Decide before coding (readiness §3, verified)

| # | Item | Resolution |
|---|---|---|
| 1 | Language and native strategy | Node/TS, no addon: D5 (fd socketpair), D25 (SQLite lock), D50 (`systemd-notify`) |
| 2 | SQLite binding and pragmas | better-sqlite3, WAL, `synchronous=FULL` (02 §7, D29). **Package name conflict:** AGENT.md pins `@mariozechner/pi-coding-agent`, 04 §7.5 and P24 say `@earendil-works/pi-coding-agent`; M1-1 uses the name that resolves on npm for 1.7.0 and fixes the other doc |
| 3 | Topology | D8 |
| 4 | Wire protocols | 04 §2, §3 |
| 5 | DDL and migrations | 02 §6.4, §7 |
| 6 | Tool schemas | 04 §1 |
| 7 | Config and cap numbers | D46, 04 §6; D7, D18 |
| 8 | Token source | 01 §7, confirmed by S14 |
| 9 | Scope and estimate | D1-D3; §1.4 here |
| 10 | Spike criteria | §2 here |
| 11 | `pp attach` | D12 |
| 12 | Shared auth | D14, confirmed by S12 |
| 13 | Checkpoint and resume fallback | D15 `report(checkpoint)`; DB fallback (S9) |
| 14 | Workspaces | D27, D39 |
| 15 | Readiness R10 contradictions | caps D7/D18; `waiting_timer` 01 §1.1; coordinator read root 04 §1.3 (P66); reserved prefixes D3 |
| 16 | Test tiers, clock, provider | 06 §2, 04 §8 |
| — | RSS budget | Set here: ≤ 750 MB for 3 children; the ADR confirms |
| — | **D23** Rex remote | **Open, operator.** Affects only D41 (remote-pid allowance stays off). No milestone blocks on it |
| — | D24 seams | Listed under "Pending operator OK" in 00-decisions, but 01-05, AGENT.md and this plan treat it as binding. **Operator to confirm**; if rejected, `ChildHost`/`WorkspaceProvider` stay as internal modules and the fakes remain |

## 7. Traceability (P58 input)

| Goal | Requirements (PRD ids, design) | Milestone acceptance | Eval metrics |
|---|---|---|---|
| G1 feature checklist, any model, `npm i -g` + `pp init` | F1-F7, F9, F10 (`wake_me` only), O3; 04 §5, §7.5 | M4 delegation loop; M6 `pp init`, cards; M7 memory/instructions; M9 clean-VM install, F9 no-plugin | M-TASK, M-DD, M-MEM, cross-model check (06 §5.4) |
| G2 coordinator responsive, long work in threads | F3, F2; 01 §2, D16 | M3 coordinator loop; M4 loop; M8 rotation | M-DD, M-DD2, M-G4b |
| G3 no silent stalls | L1-L9, D20, D40; 01 §3, §5.1; 02 §4 | M2 kill/reap; M5 FS-1..10, restart recovery, safe mode; M8 degraded/capped posts; M9 soak, watchdog units | M-G3a (Must 100 %), M-G3b, M-INV (Must 0) |
| G4 every message answered; decisions once | SEC-1, F7, D17, D21, D26; 01 §4, §5.2 | M3 acked reply, `E_NEEDS_REPLY`, redelivery; M6 cards once, TTY gate; M8 degraded template | M-G4a (Must 100 %), M-G4c (Must 0 dup), M-G4d, M-RC1, M-RC2 |
| G5 headless on Linux and macOS (WSL2 best effort) | L8, D4, D8, D50 | M1/M2 CI both OSes; M9 units, `pp watchdog`, install smoke | T2 nightly on macOS; M-INV per OS |
| G6 bounded cost | C1 → D7, D18; C2 | M8 caps, reserve, R7 | M-COST, cap hits |
| Security (supports G3/G4) | SEC-2..SEC-6, D32-D37 | M3 invariant tests; M6 sanitizer; M7 canaries | M-AU (Must 0) |

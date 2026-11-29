# 05: Reconciliation of 01-03 (integration review, 2026-11-29)

Scope: make `01-runtime.md`, `02-store.md` and `03-process-security.md` consistent with each other and with
`00-decisions.md` (D1-D38, D23 pending). Rev 3.1 note: the Fable rulings (D1-D59, `reviews/07-fable.md`) supersede
the rows below where they conflict; see §1.4. About 105 edits in total: 01 ≈ 28, 02 ≈ 31, 03 ≈ 46 (including Astra round 2, §1.3). `prd.md` and `reviews/`
were not touched. Ownership rule used throughout: 01 owns states and event names, 02 owns tables, layout and
workspaces (`WorkspaceProvider`), 03 owns process control, the launch contract, security and `ChildHost`.

## 1. Change log

### 1.1 Settled items from the brief

| # | Item | Doc § | Change |
|---|---|---|---|
| 1 | `decision_close` | 01 §0, T19, §1.5 | Added `cmd.decision_close`. projectd validates it (card `origin=coordinator`; the message has `origin=operator`, came after the card, closes only one card), then re-emits `op.decision_answer`. 03's assumption is confirmed. Projectd cards → `E_NOT_ALLOWED`. The only non-operator way to resolve a projectd card is T20. The tool is non-terminal and does not ack, so `reply` is still needed (G4) |
| | | 03 §6.1, §10 | "Assumed" changed to "confirmed". T20 named as the exception for T18 cards. Expiry counts as a resolution |
| | | 02 DDL `decisions` | `resolved_by` comment: operator = `pp decide` or `decision_close`, coordinator = only T20 |
| 2 | D38 stop sequence | 01 §3.5 step 4 | `ChildHost.killTree`: SIGTERM goes to the pi pid **and** every live shell pgid at the same moment, then 10 s, then SIGKILL the pi pgid and the shell groups, then `ChildHost.reap` (5 s). The unkillable path (60 s, slot held, post) and the clean end (stdin close, ≤ 10 s) were added from 02/03 |
| | | 02 §3 "Order" | Same D38 order. Removed "pi kills the groups it tracks" (wrong: 03 §2.1.4 says pi's tracker does not hold our shells) |
| | | 03 §4.2 4b | "refines 01" changed to "D38; 01 matches" |
| 3 | D34 SSH agent | 03 §1.4, §2.1, §5 table, §7.3 prompt | `bash_env_passthrough` default changed from `["SSH_AUTH_SOCK"]` to `[]`. `SSH_AUTH_SOCK` is passed only with `threads.ssh_agent=true`. The thread prompt now says "do not push; projectd pushes your branch after done", and "PR links" was dropped from the deliverables |
| | | 02 §5, §4 step 6, §7.1, DDL `workspaces` | New **Push (D34)** paragraph. `collect` pushes on `done` only (plain push, hooks off). New external op `branch_push` with intent `{remote, branch, sha}` and a `git ls-remote` reconciler. New setting `workspace.push_remote`. New columns `push_remote`, `pushed_sha`. A failed push leaves the thread `done` and sends an operator notice |
| | | 01 O1, O2, T24, §5.1 | `collect` (snapshot + push) on `done`; snapshot only on `failed`/`cancelled`. A failed push posts to the operator |
| 4 | D24 seams | 01 header, §0 glossary, T1, T2, T27, §3.1, §3.5, §8.2 | `ChildHost` and `WorkspaceProvider` defined in the glossary. Spawn, kill, reap and liveness (`isAlive`) go through `ChildHost`; prepare, collect and cleanup go through `WorkspaceProvider` |
| | | 02 header, §2, §3, §5 seam table, §7.1 | `WorkspaceProvider` method table (prepare/collect/cleanup → op kinds), owned by 02. Spawn and reap go through `ChildHost`. Scope is derived from the "agent stream", not "fd 3" |
| | | 03 header, §1.1, §3.1, §3.2, new §4.0, §4.2 | New §4.0 `ChildHost` table (spawn → {identity, rpc, agent}, signal, killTree, reap, isAlive), with §1/§4 as the local implementation. Framing is declared stream-agnostic: no fd numbers, `SCM_RIGHTS` or EOF-as-identity. Identity is the stream. On EOF, projectd asks `isAlive`, and the local host treats EOF as death. "`partitioned`" is a **future note only** |
| 5 | D30 | 01 §0, §7, §8.4; 02 header | No `coordinator_runs` reference remained. Terminology aligned: 01 "run" = 02 `dispatches` row; one child = one `thread_runs` row. The reservation is per `thread_runs` row. "`tool_calls` row" changed to "`operations` row" |

### 1.2 Other mismatches found and fixed

| Doc § | Mismatch | Fix |
|---|---|---|
| 01, 03 headers | Binding inputs said D1-D14 | D1-D38, D23 pending |
| 01 §10, 02 §11 | "Not in 00-decisions" | Relabelled "accepted as D15-D22" and "D25-D30" |
| 02 DDL `project.coord_state` | `settled` missing (01 §2.1 has 8 coordinator states) | Added `settled`; 02 §9 says 8, not 7 |
| 01 §0, K1, §5, §8 | "Outbox" was used for inbox events, and all operator posts went "through the outbound outbox, 10 s → 5 min" (contradicts D26 and 02 §1.3) | Inbox = `events`. CLI posts are DB-only `messages`. Push `outbox` retries at 30 s, 2, 10, 30 min, then hourly; `dead` after 24 h |
| 01 §3.6, §5.1 vs 02 §4 step 3 | Restart alarm: "≥ 3 in 1 h → post" vs "3 crash starts in 30 min → safe mode" | 01 now cites 02: 3 unclean starts in 30 min → `safe` + post |
| 01 T1/T2 vs 02 §5, §7.1 | Worktree created at first admission (01) vs at `thread_start` (02). The `shared` lease could not be both | `worktree`: `prepare` at T1, so `E_DIRTY_BASE` reaches the caller. `shared`: lease at T2, and a busy lease → `queued(workspace_busy)` |
| 01 §3.2 vs 03 §2.1, §7.3 | Bash clamp: `min(input ?? L, L)` with L = 19 min (01) vs default 10 min, max 30 min (03). 30 min exceeds the 20 min per-tool rung | `T_default` 10 min, `T_max` = per-tool − 1 min (19 min for `code`). Prompt says "max 19 min" |
| 02 §3 vs 03 §2.1 | Shell frames `pgid_register`/`pgid_exit` vs `shell_start`/`shell_exit`. 02 said the wrapper reads EOF if projectd dies, but the package holds the gate | 03's names. No ack in 2 s → the package SIGKILLs the group. The row becomes `exited` only when the group is empty. New probe S8c |
| 02 §3 vs 03 §4.1 | Two different "leader gone" reap rules; 03 used a separate `procs` table with states `live/…` | One rule in 03 §4.1 (start ≥ leader_start **and**, for shells, sid = pgid), cited by 02. Records live in `thread_runs` + `child_pgids` (02 statuses). No `procs` table |
| 03 §1.1-§1.3 vs 02 §3, §6.1 | Agent dir `<state>/runs/<tok>/agent` vs `agents/<run-id>/`; session dir `sessions/<owner>` vs `sessions/coordinator/<gen>`, `sessions/threads/<tid>`; run_token separate from `thread_runs.id` | 02's layout; `run_token` = `thread_runs.id`; argv-scan path fixed |
| 02 §6.3 vs 03 §1.3 | `models.json` copied vs symlinked | Symlink (03 owns the contents) |
| 02 §6.1 vs 03 §3.3 | macOS operator socket `$TMPDIR/pi-projects/…` vs `$TMPDIR/pp-<uid>/<id>/` (+ sun_path fallback) | 03's path |
| 03 §4.3, §10 | `containment` and scope name "on the run row" had no column | 02 `thread_runs.containment`; the scope is a `child_pgids(kind='cgroup')` row |
| 03 §4.4 vs 02 §3 | Surviving group: "keep `live`, retry" vs `unkillable` after 60 s with the slot held | 02's rule in both, plus the `leaked_pgid` audit |
| 02 `decisions.status` vs 03 §6.1, 01 T19 | `expired` status vs "expiry resolves the card" | `expired` dropped; expiry = `resolved`, `resolved_by='expiry'` |
| 02 `memory.source_kind` vs 03 §6.2 | `message/operator` vs `operator_message/operator_cli` | 03's names in the DDL |
| 03 §6.2, §6.4, §10 vs 02 `proposals` | Proposal `pending` vs `open` | `open` (02 owns tables) |
| 03 §6.3 | "stale → 409" | `E_STALE_REVISION` (P57 naming) |
| 03 §8 P29 | "Per-event idempotency owned by 01" | Owned by 02 §2 |
| 03 §8 P22, P23; 02 §10 | P22 marked "partly, deferred to 01" in 03 and "also touched" in 02, so it had no owner. P23 deferred single instance and sd_notify to 01, which has neither | P22 owner = 02 (row added). P23: single instance → 02 §6.2; sd_notify → 04 (probe S16b) |
| 03 §8 P33 | "S4" meant PRD requirement S4 but collides with spike probe S4 | Reworded as "PRD requirement S4" |
| 02 §10 | P52-P60 listed as "store part resolved", so their owner was ambiguous | Header row: owner 04; 02's rows are input only |

### 1.3 Astra round 2 (binding, from `reviews/08-astra-2.md`)

| # | Doc § | Change |
|---|---|---|
| A1 | 03 §2.1 step 1, §9 | Gate is now `IFS= read -r _pp_go <&3 && [ "$_pp_go" = go ] \|\| exit 125; exec 3<&-;`, so EOF, a read error or a wrong byte never runs the command. New probe **S8d** |
| A2 | 03 §3.1, §9 | Removed the fd-3 leak concern. Node marks fd 3 CLOEXEC at startup (`uv_disable_stdio_inheritance`). The remaining risk is that a trusted extension forwards it explicitly. S15/S15c are now confirmations only |
| A3 | 03 §2.1 | New "policy layer, not an exec boundary" bullet. projectd never sends RPC `bash`; settings have no `!command` values; `pi.exec`/spawn is used only by our package; MCP is opt-in only |
| A4 | 03 §2.1, §9 | MCP stdio servers (detached, own pgid) are registered as `child_pgids` via the package or a ppid scan, and killed by `killTree`; on Linux the cgroup also contains them. New probe **S10e** |
| A5 | 03 §1.4, §9 | The MCP transport merges `process.env`. `auth_source=env` and an MCP opt-in are mutually exclusive unless `threads.accept_mcp_env_leak=true` (audited). The default `auth.json` mode keeps pi's env key-free. S10c is now a confirmation |
| A6 | 03 §2.1 step 3 | The package does its own TERM → 2 s → KILL. pi's `killProcessTree` is never used (it sends SIGKILL directly, SIGSTOP first on macOS), and nothing sends SIGSTOP before TERM. 03 §4.2 / 01 §3.5 already do TERM → grace → KILL themselves |
| A7 | 03 §2.1 step 4, S8 | `session_shutdown` is cleanup help only, and projectd `killTree` is authoritative. Checked: 01 and 02 do not rely on the hook. S8 no longer requires it |
| A8 | 03 §4.1; 02 §3 | A leaderless group is best effort, not identity. A historical one is never signalled: `stale` plus one operator notice per startup. On Linux the cgroup scope is the real containment |
| A9 | 03 §1.3 | The `auth.json` refresh is lock-serialised but not crash-atomic. Accepted and documented (recovery: `pi auth login`) |
| A10 | 02 §6.2 | The `fcntl` lock is valid only if the lock connection stays open for the process lifetime and no other code opens `projectd.lock` (with a grep-guard test) |

### 1.4 Fable review (rev 3.1, binding, from `reviews/07-fable.md`)

Applied in place across 00-06; the per-finding map is `reviews/07-fable-applied.md`. Rows above that it overrides:
§1.1 item 1 and §1.2 `decisions.status` (card expiry is cut: cards never expire, D10); §1.3 A3-A5 (MCP opt-in moves
to v1.1, every child runs `--no-mcp`, D45 withdrawn, so the MCP pgid registration and the env-leak flag are gone);
§1.2 P23 (no `systemd-notify`, one heartbeat checker, D50 reversed); §1.2 "Worktree created at T1 … `E_DIRTY_BASE`"
(a dirty base warns, D27); §1.1 item 3 "a failed push" (retried only by `pp deliver`, D39); the 2 s gate ack
(now `bash.gate_ack_timeout`, 10 s, D35).

## 2. Unresolved points for the orchestrator

| # | Point | Recommendation |
|---|---|---|
| U1 | **Default push remote (D34).** I set `workspace.push_remote` to default to `origin` when it exists, pushing `pp/*` on `done` without force. Pushing by default is outward-facing | Accept the `origin` default. The branch is new and non-protected, and a PR still needs a human. The alternative is a default of `none`, with `pp init` asking |
| U2 | **Unkillable run holds its slot indefinitely** (02 §3). With `max_running=2`, one D-state process halves capacity until the operator acts | Keep it (safety over throughput). 04 adds an operator verb to release the slot after manual cleanup (`pp run forget <id>`, audited) |
| U3 | *(Rev 3.1: closed by Fable FB17/FB23. No TTY gate; D41 is deferred, so a non-local pid is rejected.)* **D23 (pending) vs the ancestry check.** Over `ssh -L`, `pp` sends a remote pid, and the local lookup is meaningless or matches an unrelated pid. The TTY claim is client-side | If D23 is accepted, treat a pid that does not exist locally as "unknown → allow" (the check is best-effort anyway), and say that the TTY gate is honest-client only. No change made |
| U4 | **D24 "no shared filesystem" vs v1 reality.** projectd reads pi session files (S9 completed-call parse, `get_state.sessionFile`), and prepares the agent dir and `auth.json` symlink on the local FS | Accept for v1 as `ChildHost`-local preparation (stated in 03 §4.0). A remote host must ship session files and credentials itself; that belongs with the credential broker (future) |
| U5 | **`events.status='dead'`** exists in 02, but 01 never says when an event dies (no attempt limit), so redelivery is unbounded | 01 or 04: after 5 failed dispatches of one event → `dead`, plus an operator notice in the same transaction (02 §1.1). Small; not edited because it adds a rule |
| U6 | Bash `T_max` is now 19 min, down from 03's 30 min | Keep it. To allow longer commands, raise the `code` per-tool limit (01 owns it), not the clamp |
| U7 | *(Rev 3.1: moot, D45 withdrawn; the setting does not exist.)* A5 introduced `threads.accept_mcp_env_leak` | — |

## 3. P-ID ownership (P1-P67, one owner each)

| Owner | Resolved | Deferred |
|---|---|---|
| 01-runtime | P1-P14, P39-P43, P45-P49 | P44 (presence, v1.1 per D2) |
| 02-store | P15-P19, P22, P50, P51, P54 | — |
| 03-process-security | P20, P21, P23-P34, P36-P38 (P23's watchdog part → 04) | P35 (gate rows, v1.1 per D3) |
| **04-interfaces.md** (open) | — | **P52, P53, P55, P56, P57, P58, P59, P60, P66**; also the watchdog part of P23 and the store inputs listed in 02 §10 |
| **plan.md** (open) | — | **P61, P62, P63, P64, P65, P67** (P58 test tiers and eval bar are consumed by the plan, owned by 04) |

Check: 24 + 9 + 17 (+ P35) + 9 + 6 = 67, with no duplicate owners. P54 (theme L) is fully resolved by 02's DDL, so it
does not go to 04.

## 4. Merged spike probe list

Fault suite FS-1..19 is separate; its normative list is 06 §2.2 (rev 3.2): FS-1, 2, 5, 6, 8, 9, 10 → 01; FS-3, 4, 7 → 02
(FS-7 shares the reap identity with 03). PRD requirement IDs S1-S5 collide with these probe IDs. prd rev 3 should rename them
(e.g. `SEC-1..5`).

| ID | Stage (D54) | What | Pass (binary) | Owner doc |
|---|---|---|---|---|
| S1 | A | Faux provider (pp-faux via `pi.registerProvider` with its own stream, D78): scripted tool calls, usage, hang, `hang_after`, malformed stream, `error(status)` | 20/20 replay with identical event-type sequence; scripted usage and cost appear unchanged in `turn_end` and `get_session_stats` | plan (harness) |
| S2 | A | `prompt`/`steer`/`clear_queue`/`abort`/`agent_before_settle` appended `custom_message`, prompt to idle child | each behaviour confirmed by script; nudge continues once | 01 §3.5, §4 (03 §2.2 uses) |
| S3 | A | Terminating batch: sibling blocked with `terminate:true`; batch visible in `tool_call`; variants with an invalid-args and an unknown-tool sibling | run ends after batch 20/20 (variants: at settle, report accepted once); no side effect after terminal tool | 03 §2.2 (01 §4 rule) |
| S4 | B | Concurrent tools, one hung | `open_tools` flags the hung call at the limit 10/10 | 01 §3.1 |
| S5 | A | Prompt preflight failure (no model, no auth, extension throw) | `success:false`, no `agent_start`, class correct 5/5 | 01 T5/T6 |
| S6 | B | Hung provider: `clear_queue` + `abort` | settles or killed within 30 s 10/10 | 01 §3.5 |
| S7 | B | Hook-set bash timeout kills `sleep 3600` | killed at the clamp 10/10 | 03 §2.1 |
| S8 | A | Detached bash containment: `kill -9` pi with foreground and `&` sleep; pi crash; projectd SIGTERM path (without relying on `session_shutdown`) | 10/10 no surviving descendant within 60 s | 03 §4 |
| S8d (new, Astra 2) | A | Gate exits on EOF or a wrong byte | exit 125, command never runs, 10/10 | 03 §2.1 |
| S8b | B | `systemd-run --user --scope` keeps the node pid and fd 3, contains `setsid` escapees | all three hold on Linux | 03 §4.3 |
| S8c (new) | A | Register-before-run gate: projectd stopped before the `shell_start` ack | command never runs and group is killed, 10/10 | 03 §2.1 (02 §3 relies) |
| S9 | A | `kill -9` mid-tool, then `--session` resume | 10/10 no corruption; completed-call list ≥ 9/10 | 01 §3.5 (02 P18 relies) |
| S10 | A | Launch contract per role: active tools = `--tools`; `bash -c env` clean in both `auth_source` modes | 3/3 roles exact; 0 `PP_*`/tokens/provider keys/`SSH_AUTH_SOCK` | 03 §1.6 |
| S10b | B | `getAllTools()` `sourceInfo` identifies the package's `bash` | package path reported | 03 §1.6.4 |
| S11 | B | Fresh worktree: no trust prompt, no MCP, context only fenced | 5/5 | 03 §1.5 |
| S12 | A | Symlinked `auth.json`, 3 children, 5 forced OAuth expiries | 0 failures; symlink intact; target updated in place | 03 §1.3 |
| S13 | A | Coordinator `session_before_compact` cancel on threshold and overflow; overflow maps to rotate | global settings unchanged; overflow observed | 03 §2.2 (01 K5 relies) |
| S14 | B | `turn_end` usage vs `get_session_stats` over 20 turns | within 2 %; stats < 50 ms | 01 §7 (02 `usage`) |
| S15 | A | `stdio[3]:"pipe"` = socketpair, duplex `net.Socket` on fd 3 in child | works on Linux and macOS | 03 §3.1 |
| S15b | A | In the override's shell fd 3 is the gate pipe, then closed (D5 CLOEXEC concern) | no socket at fd 3 in `lsof`/`/proc` | 03 §2.1 |
| S15c | B | Confirm: no other pi spawn (git, `pi.exec`) has fd 3 open (CLOEXEC) | 0 inheritors | 03 §3.1 |
| S15d | B | Op-socket connect from another uid with 0700 dir | refused on both OSes | 03 §3.3 |
| S16 | B | Single instance via SQLite `fcntl` lock (D25) | second projectd refused; released on kill -9 10/10 | 02 §6.2 |
| S17 | B | pgid identity under simulated pid reuse and reboot | 0 kills of non-owned processes | 03 §4.1 |
| S18 | B | 3 concurrent children for 30 min; threads do 5 runs and end, new threads admitted (D134) | 0 protocol errors; 0 leaked pgids; total RSS ≤ 750 MB and ≤ 300 MB per child; spawn → `agent_start` p95 < 3 s | 01 §3.2 (start window); plan (budget); D134 |
| S19 | B | One real-model smoke: message → thread → report → reply | completes once | plan |
| S20 | B | Span event names for retry/compaction; does hidden thinking emit events (D19) | names identified in 5/5 forced spans; thinking-event cadence recorded | 01 §3.2 |
| S21 | B | Raw `toolCall.arguments` in `message_end` differ from coerced params and arrive before the agent-stream `req` | 10/10 observable first (fallback: the package forwards raw args from its cached `message_end`, D81) | 03 §2.4 |
| S22 | A | Async extension factory blocks session start until `welcome`; `ready` from `session_start` carries the active tools (D60); projectd killed before `welcome` → child gone in 5 s | no prompt accepted before `welcome`, `ready` set equals `--tools`, 10/10 | 03 §2 |

Rev 3.1 (Fable, D54): **29 probes**, 14 in stage A (the gate for M2: the probes that can change the architecture)
and 15 in stage B (each is the first test of its owning issue in plan.md). S10c, S10d and S10e are dropped with the
MCP cut (D45 withdrawn) and S16b with the `systemd-notify` path (D50 reversed).

No probe ID is used for two different things across 01-03. The only collision is with the PRD's requirement IDs (noted
above).

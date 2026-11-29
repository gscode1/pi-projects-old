# Design decisions for rev 3 (orchestrator, 2026-11-29; Fable rulings and D59 folded in as rev 3.1)

The operator delegated the calls ("find the best solution"). Each is the consolidator's recommendation (reviews/00-consolidated.md §3)
unless marked *changed*. The operator can overrule any of them; the ones marked **[scope]** change what v1 delivers.
Rev 3.1: the binding rulings of the independent review ([reviews/07-fable.md](../reviews/07-fable.md) "Rulings") are
applied in place and marked *(Fable FB-n)*; D54-D58 are Fable's new rulings; D59 is an operator directive.

| # | Decision | Choice | Rationale |
|---|---|---|---|
| D1 | Simplify v1 | **[scope]** Cut the progress heuristics, reply suppression in code, the memory save nudge and wake target-change detection. *Changed:* the steer rung for "events but no progress" is cut, but one **checkpoint steer before the deadline** stays (pi-subagents pattern). *Upheld, extended (Fable FB15):* also cut the thread turn cap (coordinator keeps 30); 3 consecutive `report(checkpoint)` runs with no built-in tool call → `waiting_coordinator(no_progress)` (a count); wake backoff is keyed by thread, not target. | Astra #25 plus 3 reviewers: these add states without serving G1–G6. Liveness is code: dead pgid, start window, idle, per-tool, deadline, caps → abort/kill → resume or escalate. |
| D2 | v1 scope | **[scope]** Cut v1: the D1 cuts, no presence, no `job_start` (clamped bash timeout plus `wake_me`), no `files_search`, no `queued` expiry, ntfy send-only. *Amended (Fable FB10), then D59:* the scope cut stands minus the Fable cuts; all week and effort figures are dropped. | Operator keeps this cut (D59); effort is not a rationale. |
| D3 | Irreversible gate | **[scope]** Moves to v1.1 together with nonce cards and named irreversible tools. Reserved memory prefixes are writable only via `pp memory set` on the operator socket. v1 prompts must not claim a gate. *Upheld (Fable).* | No consumer in v1; removes the nonce engine (C2, C5). |
| D4 | macOS | Supported with documented gaps: no peer-pid check, LaunchAgent for the watchdog, no cgroup. WSL2 best-effort. Linux is the reference. | |
| D5 | Agent-channel auth | Inherited-fd IPC: a socketpair on fd 3 to each child, no path socket, so no token and no peer-cred. The operator socket is mode 0600 in a 0700 dir and checks the uid. *Upheld (Fable).* | Removes the native-addon need on both OSes. The spike must verify fd 3 does not leak into bash children (CLOEXEC). |
| D6 | Detached bash containment | The package overrides bash: each shell's pgid is reported to projectd, SIGTERM first then SIGKILL, and reaped by `(boot_id, start time)`. On Linux with a systemd user session, also a cgroup scope per child. *Upheld, amended (Fable FB5, FB22):* on agent-channel EOF the package SIGKILLs its shell groups and exits within 5 s. | Pi 1.7.0 bash spawns detached (verified A1). |
| D7 | Cost cap | Rolling 24 h cap per project, counting coordinator, threads and retries. At 100 %, `capped` mode: no new runs except a small reserve for answering operator messages (G4). Defaults: $20/project/24 h, $5 per thread, operator-set. *Amended (Fable FB4):* no reservations or top-ups; `used_24h < cap` is checked at admission and at every `turn_end`; optional `cost.project_token_cap` / `cost.thread_token_cap`, required by `pp init` when a mapped model has no price. | G6 has no v1 cap today (Astra13); a $0 price or a subscription login would leave G6 unenforced. |
| D8 | Topology | One `projectd` per project, started on demand by `pp`, systemd template `pp@<id>` / LaunchAgent. Single machine daemon revisited in v1.1. *Upheld, extended (Fable FB24):* projectd stays up; the coordinator child stops after 30 min idle and is respawned with `--session` (not a failure). | |
| D9 | Deadline | One automatic +50 % extension (audited, after the checkpoint steer), then an operator card. *Upheld (Fable).* | |
| D10 | Decision cards | *Amended (Fable FB7):* no `mode` argument. A card with a `thread_id` blocks that thread; a card without one blocks nothing, and the coordinator relays the answer with `thread_send`. No `time_sensitive` expiry in v1. | The only authority rule is "only the operator"; an LLM-set auto-answer and a three-way race serve no goal. |
| D11 | Changes after `done` | A new thread linked to the old one and its branch; `done` stays terminal. | |
| D12 | `pp attach` input | Relayed as-is as an `operator_attached` event at the next run boundary. | |
| D13 | pi-subagents | Borrow patterns, cite in §11, no dependency, no vendoring (reviews/06). | API churn, in-process model conflicts with projectd. |
| D14 | Compaction | *New:* never call `setAutoCompaction` (global, F2). Every child gets its own agent dir with `auth.json` symlinked to `~/.pi/agent/auth.json`; the coordinator cancels compaction via `session_before_compact` and rotates at 80 %. *Upheld (Fable).* | Verified pi 1.7.0 behaviour. |

## Added during design (accepted by orchestrator)

From design/01-runtime.md §10:
| D15 | `report` kinds | `waiting \| done \| failed \| checkpoint`; `checkpoint` = still working, continue. |
| D16 | Coordinator failure | *Amended (Fable FB2):* rotate on process and watchdog failures; a run-end miss on a live process first gets one in-place re-prompt listing the unacked ids (not counted); the second consecutive miss rotates. |
| D17 | Operator messages | *Upheld, extended (Fable FB1):* an `origin=operator` id is acked only by `reply` or `decision_request`; every other tool that lists it (`no_reply_needed`, `thread_*`) gets `E_NEEDS_REPLY`. |
| D18 | Thread cost cap | $5 per thread across all its runs (not per run), plus the optional thread token cap of D7. *Upheld (Fable).* |
| D19 | Liveness defaults | Start window 2 min; base idle 10 min, scaled up for high thinking levels (confirm with S20). |
| D20 | Provider outage | Project-wide fault when ≥2 children fail without progress within 10 min. One operator message, no restart burn. *Amended (Fable FB3):* also when one child has two consecutive provider/transport error stops with no progress between them. |
| D21 | Terminal tools | A terminal tool (`report`, `reply`) must be alone in its batch; otherwise reject and nudge. *Upheld (Fable).* |
| D22 | Degraded coordinator | A thread waiting on the coordinator goes straight to an operator card. |

From design/02-store.md:
| D25 | Single instance | SQLite-held `fcntl` lock on `projectd.lock` (no `flock` addon); S16 confirms release on kill -9. *Upheld (Fable).* |
| D26 | CLI replies | DB-only, pulled by cursor; outbox only for push channels; ntfy duplicates harmless (content-free). *Upheld (Fable).* |
| D27 | Worktrees | `$XDG_DATA_HOME/pi-projects/worktrees/`; snapshot-commit on thread end; branches never auto-deleted. Behind `WorkspaceProvider` (D24). *Amended (Fable FB19):* a dirty base warns (`base_dirty: true` + count) and never refuses; no `allow_dirty_base`, no `E_DIRTY_BASE`. |
| D28 | Operation identity | Per-tool identity fields replace the ordinal; identical repeat in the same scope runs once. *Upheld (Fable).* |
| D29 | Durability | `synchronous=FULL`; register-before-run pipe handshake for bash shells; after a projectd restart children are reaped and resumed, never re-adopted. *Upheld (Fable).* |
| D30 | Tables | `coordinator_runs` folded into `thread_runs` (+ `dispatches`); `acks`, `jobs`, `nonces` dropped from v1. |

From design/03-process-security.md (accepted unless noted):
| D31 | Operator socket auth | 0700 dir owned by the uid (Node cannot read peer uid); ancestry check best-effort (`pp` sends pid, projectd walks ppid/sid). |
| D32 | TTY gate | *Reversed (Fable FB17):* no TTY gate and no `test_token` in v1. Ancestry check only, plus a client-side confirmation for `pp run forget`; the headless operator API is the same in release and test builds. |
| D33 | Provider keys | From per-child `auth.json` by default; env-var keys opt-in; bash never receives them. |
| D34 | SSH agent | *Changed by orchestrator:* `SSH_AUTH_SOCK` is NOT passed to threads by default. projectd pushes the deliverable branch itself via `WorkspaceProvider.collect` (D24); per-project opt-in `threads.ssh_agent=true`. *Upheld (Fable FB26):* prompt says "delivery is the operator's step"; `HOME` still lets HTTPS helpers push (README). |
| D35 | Shell gate | Bash override replaces fd 3 in each shell with a gate pipe and holds the command until projectd records the pgid. *Upheld, amended (Fable FB22):* ack wait `bash.gate_ack_timeout`, default 10 s. |
| D36 | Context files | projectd reads and fences AGENTS.md/CLAUDE.md and injects them as untrusted data. |
| D37 | Memory secrets filter | Values shaped like secrets are rejected. *Amended (Fable FB20):* prefix list and PEM check stay; the generic rule applies only to mixed-case base64 of ≥ 40 chars, so git shas pass. |
| D38 | Stop sequence | Shell pgids get SIGTERM together with pi, then SIGKILL after grace (align 01). *Upheld (Fable).* |

From design/05-reconciliation.md §2 (orchestrator rulings):
| D39 | Deliverable push (U1) | *Changed:* default is NO auto-push. A `done` code thread leaves a local `pp/*` branch. Push only on `pp deliver <thread>` or when the project sets `deliver.push=true` (never force). *Upheld (Fable FB25):* a failed push is retried only by `pp deliver`, never at startup. |
| D40 | Unkillable run (U2) | Keeps its slot; one operator notice; audited `pp run forget <run>` releases it. *Upheld (Fable).* |
| D41 | Remote ancestry (U3) | *Deferred (Fable FB23):* not built until D23 is accepted; until then a pid not on this host is rejected `E_ANCESTRY`. |
| D42 | Session/agent dirs (U4) | Stay on the local fs in v1; a documented exception to D24's no-shared-fs rule. |
| D43 | Dead events (U5) | `dead` after 5 failed dispatches, with an operator notice. *Upheld (Fable).* |
| D44 | Bash max timeout (U6) | 19 min (fits under the idle and per-tool limits). *Upheld (Fable).* |
| D45 | MCP env leak flag (U7) | *Withdrawn (Fable FB8):* MCP opt-in moves to v1.1; every child runs `--no-mcp`; no `threads.accept_mcp_env_leak`. |

From design/04-interfaces.md:
| D46 | Config | TOML. The project file lives in the state dir, never in the repo. |
| D47 | `thread_close` | New coordinator tool, needed by 01 T27. *Upheld (Fable FB21):* `react` and `thread_retitle` are cut (22 role tools; 23 with `web_fetch`, D58). |
| D48 | `reply.kind` | outcome/info/question/ack; fills `messages.kind`. |
| D49 | Operator socket | Reuses the agent-channel framing. |
| D50 | Watchdog | *Reversed (Fable FB18):* one heartbeat checker (`pp watchdog check`) on both OSes; Linux uses a systemd user timer and `Type=simple`; no `systemd-notify`, no probe S16b. |
| D51 | Version stamps | An audit `run_stamp` row; no DDL change. |
| D52 | Runtime | Node ≥ 22. *Amended (Fable FB6, FB23):* thread starts are a rolling `threads.starts_per_24h = 50`, with an operator post on the first refusal; no agent-stream ping/pong in v1. |
| D53 | Test hooks | Exist only under a compile-time `__PP_TEST__` flag, stripped from the release bundle. CI checks the packed tarball. A release projectd exits 78 if a test env var is set. *Upheld (Fable).* |
| D24 | Remote threads (future-proofing, v1 seams only) | *Accepted (Fable FB23).* v1 adds two interfaces with one local implementation each: `ChildHost` (spawn → {rpc stream, agent stream}, signal, kill tree, reap, liveness identity) and `WorkspaceProvider` (prepare workspace, collect deliverable as a git branch, cleanup). Rule: children reach the store, files and memory only through the agent channel. Agent-channel framing must not depend on fd 3 semantics. Cut until a remote host exists: ping/pong, `ChildIdentity.host`, the D41 branch. Future: ssh host and k8s sandbox, credential broker, partition handling. |

From reviews/07-fable.md (binding rulings without an earlier D number):
| D54 | Staged spike | Stage A (14 architecture probes: S1, S2, S3, S5, S8, S8c, S8d, S9, S10, S12, S13, S15, S15b, S22) gates M2; stage B probes become the first test of their owning issue; M1 does not wait for stage A. *(Fable FB9)* |
| D55 | Early real-model use | Minimal `pp send/inbox/status` land in M3. M4 exits on a recorded real-model run of `e2e-01` plus three T3 scenarios; the tool-schema freeze moves to that gate. *(Fable FB11)* |
| D56 | v1.0 T4 set | At least two code-delivery, two stall-recovery and one limit scenario. G1 is claimed for the pinned default model only. *(Fable FB12; the T4 breadth and the G1 scope are widened by D59)* |
| D57 | Eval metric rules | First-attempt metrics (M-G4a1, M-RC1 by role, dead events per 100 runs) are the prompt primaries; infra void rule (≤ 10 % of trials, reported); judged metrics do not gate until the judge is calibrated. *(Fable FB13)* |
| D58 | `readonly` web access | A minimal fenced, size-capped `web_fetch` tool in the `pi-projects` package for `readonly` threads. *(Fable FB14; the "if it fits one day, else repo-only" condition is effort-based and dropped by D59)* |

From the operator:
| D59 | No effort content; no schedule-only deferrals | Coding agents implement v1; time and effort are not decision inputs. All weeks, engineer-days, P50/P80, buffers, descope ladders and the effort re-forecast gate are dropped. Milestone order and quality gates stay (stage A gates M2, the M4 real-model gate, schema freezes). Deferrals made only to save time return to v1: the full 32-scenario suite (20 T3, 12 T4), persona operator, judge calibration, holdout split and the two-family pre-release baseline (so G1 is claimed for both pinned families, superseding D56's default-only clause); `web_fetch` ships unconditionally (D58). Cuts made on quality grounds (D1, D3, Fable cuts) and the D2 scope cut stay. |

Pending operator OK:
| D23 | Rex remote (v1.1 note) | Execution stays on the host's `projectd`; Rex connects via SSH (`ssh host pp attach`, or `ssh -L` to the operator socket). v1 keeps the operator-socket protocol usable over a forwarded socket. |

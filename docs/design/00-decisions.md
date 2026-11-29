# Design decisions for rev 3 (orchestrator, 2026-11-29)

The operator delegated the calls ("find the best solution"). Each is the consolidator's recommendation (reviews/00-consolidated.md §3)
unless marked *changed*. The operator can overrule any of them; the ones marked **[scope]** change what v1 delivers.

| # | Decision | Choice | Rationale |
|---|---|---|---|
| D1 | Simplify v1 | **[scope]** Cut the progress heuristics, reply suppression in code, the memory save nudge and wake target-change detection. *Changed:* the steer rung for "events but no progress" is cut, but one **checkpoint steer before the deadline** stays (pi-subagents pattern). | Astra #25 plus 3 reviewers: these add states without serving G1–G6. Liveness is code: dead pgid, start window, idle, per-tool, deadline, caps → abort/kill → resume or escalate. |
| D2 | v1 scope and effort | **[scope]** Cut v1, about 10–12 weeks: the D1 cuts, no presence, no `job_start` (clamped bash timeout plus `wake_me`), no `files_search`, no `queued` expiry, ntfy send-only. | A bottom-up estimate of the full rev-2 scope was 14–16+ weeks. |
| D3 | Irreversible gate | **[scope]** Moves to v1.1 together with nonce cards and named irreversible tools. Reserved memory prefixes are writable only via `pp memory set` on the operator socket. v1 prompts must not claim a gate. | No consumer in v1; removes the nonce engine (C2, C5). |
| D4 | macOS | Supported with documented gaps: no peer-pid check, LaunchAgent for the watchdog, no cgroup. WSL2 best-effort. Linux is the reference. | |
| D5 | Agent-channel auth | Inherited-fd IPC: a socketpair on fd 3 to each child, no path socket, so no token and no peer-cred. The operator socket is mode 0600 in a 0700 dir and checks the uid. | Removes the native-addon need on both OSes. The spike must verify fd 3 does not leak into bash children (CLOEXEC). |
| D6 | Detached bash containment | The package overrides bash: each shell's pgid is reported to projectd, SIGTERM first then SIGKILL, and reaped by `(boot_id, start time)`. On Linux with a systemd user session, also a cgroup scope per child. | Pi 1.7.0 bash spawns detached (verified A1). |
| D7 | Cost cap | Rolling 24 h token+$ cap per project, counting coordinator, threads and retries. At 100 %, `capped` mode: no new runs except a small reserve for answering operator messages (G4). Defaults: $20/project/24 h, $5 per thread run, operator-set. Slot and budget reserved in one transaction. | G6 has no v1 cap today (Astra13). |
| D8 | Topology | One `projectd` per project, started on demand by `pp`, systemd template `pp@<id>` / LaunchAgent. Single machine daemon revisited in v1.1. | |
| D9 | Deadline | One automatic +50 % extension (audited, after the checkpoint steer), then an operator card. | |
| D10 | Decision cards | The coordinator marks a card `blocking` (default) or `advisory`; advisory lets the thread proceed on the recommendation. | |
| D11 | Changes after `done` | A new thread linked to the old one and its branch; `done` stays terminal. | |
| D12 | `pp attach` input | Relayed as-is as an `operator_attached` event at the next run boundary. | |
| D13 | pi-subagents | Borrow patterns, cite in §11, no dependency, no vendoring (reviews/06). | API churn, in-process model conflicts with projectd. |
| D14 | Compaction | *New:* never call `setAutoCompaction` (global, F2). Every child gets its own agent dir with `auth.json` symlinked to `~/.pi/agent/auth.json`; the coordinator cancels compaction via `session_before_compact` and rotates at 80 %. | Verified pi 1.7.0 behaviour. |

## Added during design (accepted by orchestrator)

From design/01-runtime.md §10:
| D15 | `report` kinds | `waiting \| done \| failed \| checkpoint`; `checkpoint` = still working, continue. |
| D16 | Coordinator failure | Always rotate the session; never resume in place. |
| D17 | Operator messages | `react` / `no_reply_needed` cannot satisfy an operator-origin event (G4). |
| D18 | Thread cost cap | $5 per thread across all its runs (not per run). |
| D19 | Liveness defaults | Start window 2 min; base idle 10 min, scaled up for high thinking levels (confirm with S20). |
| D20 | Provider outage | Project-wide fault when ≥2 children fail without progress within 10 min. One operator message, no restart burn. |
| D21 | Terminal tools | A terminal tool (`report`, `reply`) must be alone in its batch; otherwise reject and nudge. |
| D22 | Degraded coordinator | A thread waiting on the coordinator goes straight to an operator card. |

From design/02-store.md:
| D25 | Single instance | SQLite-held `fcntl` lock on `projectd.lock` (no `flock` addon); S16 confirms release on kill -9. |
| D26 | CLI replies | DB-only, pulled by cursor; outbox only for push channels; ntfy duplicates harmless (content-free). |
| D27 | Worktrees | `$XDG_DATA_HOME/pi-projects/worktrees/`; dirty base refused unless `allow_dirty_base`; snapshot-commit on thread end; branches never auto-deleted. Implemented behind `WorkspaceProvider` (D24). |
| D28 | Operation identity | Per-tool identity fields replace the ordinal; identical repeat in the same scope runs once. |
| D29 | Durability | `synchronous=FULL`; register-before-run pipe handshake for bash shells; after a projectd restart children are reaped and resumed, never re-adopted. |
| D30 | Tables | `coordinator_runs` folded into `thread_runs` (+ `dispatches`); `acks`, `jobs`, `nonces` dropped from v1. |

From design/03-process-security.md (accepted unless noted):
| D31 | Operator socket auth | 0700 dir owned by the uid (Node cannot read peer uid); ancestry check best-effort (`pp` sends pid, projectd walks ppid/sid). |
| D32 | TTY gate | Reserved-prefix memory writes and decision answers via `pp` require a TTY (thread bash has none). v1.1 channels authenticate on their own. |
| D33 | Provider keys | From per-child `auth.json` by default; env-var keys opt-in; bash never receives them. |
| D34 | SSH agent | *Changed by orchestrator:* `SSH_AUTH_SOCK` is NOT passed to threads by default (it would give bash every SSH identity). projectd pushes the deliverable branch itself via `WorkspaceProvider.collect` (D24); per-project opt-in `threads.ssh_agent=true`. |
| D35 | Shell gate | Bash override replaces fd 3 in each shell with a gate pipe and holds the command until projectd records the pgid. |
| D36 | Context files | projectd reads and fences AGENTS.md/CLAUDE.md and injects them as untrusted data. |
| D37 | Memory secrets filter | Values shaped like secrets are rejected. |
| D38 | Stop sequence | Shell pgids get SIGTERM together with pi, then SIGKILL after grace (align 01). |

From design/05-reconciliation.md §2 (orchestrator rulings):
| D39 | Deliverable push (U1) | *Changed:* default is NO auto-push. A `done` code thread leaves a local `pp/*` branch. Push only on `pp deliver <thread>` or when the project sets `deliver.push=true` (never force). |
| D40 | Unkillable run (U2) | Keeps its slot; one operator notice; audited `pp run forget <run>` releases it. |
| D41 | Remote ancestry (U3) | If D23 is accepted, the operator-socket ancestry check allows a pid that is not on this host. |
| D42 | Session/agent dirs (U4) | Stay on the local fs in v1; a documented exception to D24's no-shared-fs rule. |
| D43 | Dead events (U5) | `dead` after 5 failed dispatches, with an operator notice. |
| D44 | Bash max timeout (U6) | 19 min (fits under the idle and per-tool limits). |
| D45 | MCP env leak flag (U7) | `threads.accept_mcp_env_leak`, default false. |

From design/04-interfaces.md:
| D46 | Config | TOML. The project file lives in the state dir, never in the repo. |
| D47 | `thread_close` | New coordinator tool, needed by 01 T27. |
| D48 | `reply.kind` | outcome/info/question/ack; fills `messages.kind`. |
| D49 | Operator socket | Reuses the agent-channel framing. |
| D50 | sd_notify | Via the `systemd-notify` binary with `NotifyAccess=all`; heartbeat-checker fallback (also macOS) if S16b fails. |
| D51 | Version stamps | An audit `run_stamp` row; no DDL change. |
| D52 | Runtime | Node ≥ 22; agent-stream ping/pong is log-only in v1; `threads.starts_initial=50`. |
| D53 | Test hooks | Exist only under a compile-time `__PP_TEST__` flag, stripped from the release bundle. CI checks the packed tarball. A release projectd exits 78 if a test env var is set. |

Pending operator OK:
| D23 | Rex remote (v1.1 note) | Execution stays on the host's `projectd`; Rex connects via SSH (`ssh host pp attach`, or `ssh -L` to the operator socket). v1 keeps the operator-socket protocol usable over a forwarded socket. |
| D24 | Remote threads (future-proofing, v1 seams only) | v1 adds two interfaces with one local implementation each: `ChildHost` (spawn → {rpc stream, agent stream}, signal, kill tree, reap, liveness identity) and `WorkspaceProvider` (prepare workspace, collect deliverable as a git branch, cleanup). Rule: children reach the store, files and memory only through the agent channel, never through a shared filesystem. Agent-channel framing must not depend on fd 3 semantics, so it can be carried over ssh or a sandbox relay later. Future: ssh host and k8s sandbox implementations, credential broker / LLM proxy in projectd instead of auth.json symlink, partition handling (stream loss ≠ child death). |

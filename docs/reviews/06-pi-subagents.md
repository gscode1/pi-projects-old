# Review 06: `pi-subagents` as prior art for pi-projects

Reviewed against [prd.md](../prd.md) rev 2 (§1, §3.3, §5, §6, §7, §11) and the findings in
[03-pi-feasibility.md](03-pi-feasibility.md) (F1 bash process groups, F2 global auto-compaction, F3 auth.json,
F4 `terminate:true`, F5 `-nc`/MCP opt-in, F8 nudge shape).

**Verdict: borrow patterns, cite in §11. Do not depend on it or vendor it.** It solves a different problem: an
in-pi parent that delegates to children. Its children are SDK sessions inside a pi or Node process, not RPC child
processes under an outside supervisor. Its code is tightly coupled to its own run-directory layout, and it releases
very often. Six or seven small mechanisms are worth copying as patterns. Each is under ~300 lines, and its edge cases
are already known from the bug reports it has fixed.

## 0. Repo facts

| | |
|---|---|
| Source | `https://github.com/nicobailon/pi-subagents`, shallow clone at `bee7e4b` |
| Last commit | 2026-11-28 12:34 -0700 (`fix(supervisor): keep asks from a reopened session's new runs out of its /new successor (#3400)`) |
| License | MIT (`LICENSE`, © 2026 Nico Bailon). Reuse is legally fine with attribution |
| Version | `package.json` 0.90.0 (released 2026-11-22). README and CHANGELOG `[Unreleased]` describe 0.91, which has **breaking** tool changes |
| Size | ~113k lines of TS in `src/`, plus ~2.9k-line CHANGELOG. Largest files: `subagent-executor.ts` 8.7k, `subagent-runner.ts` 5.2k |
| pi target | README: "needs Pi 1.2.0 or newer". devDependencies pin `@earendil-works/pi-*` **1.2.0**, peerDependencies `*`. CHANGELOG 0.90.0 says it type-checks against Pi 1.6. **Pi 1.7.0 is not mentioned anywhere.** It is untested on our pin |
| Churn | Minor releases every 2–4 days. VISION.md: "Default to hard cutovers ... Do not keep aliases, migration shims". That is a poor dependency for us |
| Coupling to pi internals | Uses `createAgentSession`, `DefaultResourceLoader`, `SettingsManager`, `session.extensionRunner`, and it patches `AgentSession` (`installCompactionInterruptionCapture(AgentSession)`, `src/extension/index.ts:274`) and `session.agent.steer` (`child-session.ts:~690`). The RPC protocol does not protect it from pi changes |

I did not run, build or install anything. I only read the code.

## 1. How it works

### 1.1 Process model

There are three hosts. All of them run children **in process**, as pi SDK `AgentSession`s, with no RPC between parent
and child:

- **Foreground:** the child is an `AgentSession` inside the parent pi process (`src/runs/shared/child-session.ts:1-8`,
  `createAgentSession` at `:638`).
- **Background:** the parent spawns one **detached Node "runner" process per run**
  (`src/runs/background/async-execution.ts:828-833`, `detached: platform !== "win32"` in
  `background-process-options.ts:6`, then `proc.unref()` at `:947/:974`). The runner hosts one or more child sessions in
  process (`run-child-session.ts`, `subagent-runner.ts`). On the compiled pi binary, the runner is
  `pi --no-extensions --no-skills --no-prompt-templates --no-session --mode rpc --extension <bootstrap>`
  (`async-execution.ts:808-814`). RPC mode is used only to host the runner. Nothing drives it over RPC.
- **Placed (Herdr/Rex panes):** a remote pi in a terminal pane, driven over a framed Unix-socket bridge protocol
  (`herdr-placed-run.ts`, `BridgeChannel`). This is the only path that runs a separate pi per child.

There is one useful abstraction. `ChildSession` (subscribe, prompt, steer, followUp, abort, dispose, messages,
sessionFile) has an in-process implementation (`child-session.ts:~676-713`) and a Herdr implementation
(`HerdrPiSession`), plus a scripted factory for tests (`setChildSessionFactory`). This is the same seam as our
`ThreadBackend`/`FakeBackend`.

### 1.2 Prompts and results

- **In:** `session.prompt(text)`. For background runs, the task goes in a JSON config file whose path is passed to
  the runner (`cfgPath`, `async-execution.ts:808-814`).
- **Out:** the final assistant text, an optional `structured_output` tool checked against an `outputSchema`, and an
  optional "acceptance report" parsed from the last `stop` message (`child-session.ts:~680-690`). Once the report is
  seen, `steer`/`followUp` are disabled and the queue is cleared. Results and status are written as atomic JSON files
  (`status.json`, `events.jsonl`, result files) under `os.tmpdir()/pi-subagents-<scope>/`
  (`src/shared/types.ts:2984-2990`). The parent polls or watches these files.
- **Control:** a file inbox (`control-channel.ts`: interrupt, timeout, stop and steer request files), plus
  `SIGUSR2` for interrupts (`subagent-runner.ts:334, :3535`).
- **Child to parent:** `contact_supervisor` writes a request file and **blocks** for a reply file, with a 10-minute
  default timeout (`native-supervisor-channel.ts:29, :194, :221, :253`). The run deadline pauses while the child waits
  (`supervisor-wait-timer.ts:17-26`, a pausable timer on `performance.now()`).

### 1.3 Abort, timeouts, hangs, crashes, orphans

| Concern | Mechanism | Evidence |
|---|---|---|
| Abort | `session.abort()`. If the prompt does not settle within **3 s**, it is marked settled anyway and the wedged work is abandoned inside the runner process | `run-child-session.ts:173, :260-274` |
| Run deadline | `timeoutMs` (default 30 min for foreground and headless; none for interactive background since 0.91, with a 30-min check-in instead). `checkpointBeforeDeadlineMs` sends a "checkpoint and stop" steer before the deadline | `docs/configuration.md` `timeoutMs`, `checkpointBeforeDeadlineMs`; `subagent-runner.ts:~3500-3533` |
| Per-tool timeout | Optional `toolTimeoutMs`. Defaults to 5 min **only** for `read/grep/find/ls/edit/write/structured_output`. Never for `bash`, MCP or custom tools. `contact_supervisor`/`intercom`/`subagent` are exempt. On expiry the session is aborted | `tool-timeout.ts:1-25`; `run-child-session.ts:405-427` |
| Idle / hang | A 1 s `setInterval` in the runner. `needs_attention` fires when there is no output for `needsAttentionAfterMs` (60 s, scaled by thinking level) with no open tool. `active_long_running` notices fire for an open tool or a long run. These are **notifications to the parent only**. Nothing aborts or escalates automatically. Uses `Date.now()` | `subagent-control.ts:20, :99-125`; `subagent-runner.ts:3297-3390` |
| Provider abort | Classifies "provider/transport abort after progress" and re-prompts with a fixed recovery prompt ("Continue ... Do not restart") | `abort-recovery.ts:3-67` |
| Looping | Only budgets: `toolBudget` (soft nudge by steer, then hard block in `tool_call`), `usageBudget` (tokens/cost), `failedToolAttemptsBeforeAttention` (3 consecutive mutating failures). No fingerprinting | `subagent-prompt-runtime.ts:613-635`; `tool-budget.ts`; `usage-budget.ts`; `long-running-guard.ts` |
| Crash detection | Parent records runner `pid`, `pidNamespaceScope` (`/proc/self/ns/pid`) and `bootId` (`/proc/sys/kernel/random/boot_id`, or `sysctl kern.bootsessionuuid` on macOS). A stale reconciler marks a run failed when its pid is dead, or was recorded under a different boot | `boot-id.ts:6-40`; `pid-namespace.ts:7-18`; `stale-run-reconciler.ts:473-484` |
| Runner kill | SIGTERM, wait 1 s, SIGKILL, **to the pid, not the group**. Behind a launcher wrapper, it signals only a pid it has proven is inside the launcher's process tree (walks `ppid`) | `async-execution.ts:550-600` |
| Orphaned bash children | **Not handled.** It wraps pi's own `createBashTool` (`child-session.ts:~570`), so pi's detached bash groups (F1) behave exactly as in stock pi. A SIGKILLed runner orphans them. Capacity docs admit a policy release "may reclaim capacity while an orphan child still exists" | `docs/configuration.md` `maxActiveAsyncRunsPerSession` |

### 1.4 Concurrency, persistence, model, tools, env, context

- **Concurrency caps:** `globalConcurrencyLimit` (20 per run), `maxActiveAsyncRunsPerSession` (a slot is reserved
  before any artifact exists, and released only on terminal state **plus** observed process-terminal proof, with an
  `abandonedSlotReleaseAfterMs` policy of 20 min), `maxSubagentSpawnsPerRun` (64, never refunded) and
  `maxSubagentSpawnsPerSession` (`active-async-capacity.ts:14-17`, `docs/configuration.md`).
- **Session persistence and resume:** children write normal pi session files. Resume opens the file again
  (`SessionManager.open`, `child-session.ts:624`) with a "revive" prompt built by code (`async-resume.ts:721-733`).
  A **session lease** prevents two writers per session file: an atomic `mkdir` of a dir named by the sha256 of the
  realpath, with an owner JSON holding pid, hostname and process-start identity (`/proc/<pid>/stat` field 22)
  (`session-lease.ts:25-120, :202-240`).
- **Model per subagent:** agent frontmatter `model` and `thinking`, resolved with pi's `resolveCliModel`
  (`child-session.ts:633-643`). Launch rules allow or deny `provider/id[:thinking]` globs per role before launch
  (`docs/watchdog.md` "Launch rules"). `PI_SUBAGENT_STRICT_THINKING` makes a launch fail when the model cannot apply
  the requested thinking level.
- **Tool restriction:** `tools`/`excludeTools` are passed to `createAgentSession` (`child-session.ts:644-645`). A
  capability ceiling intersects tools, agents and extension denial down the nesting tree (`capability-ceiling.ts`).
  Optional per-tool `allow/ask/deny` permissions are enforced in a `tool_call` hook, and `ask` goes to an LLM arbiter
  that fails closed (`subagent-prompt-runtime.ts:564-611`). **Bash rules are rejected.** The docs point users to
  `pi-guard`. Selective MCP: the built-in MCP extension is loaded explicitly, and only selected `server/tool` names
  are re-registered as `direct`. All other tools become `hidden` (`child-session.ts:289-302, :565`).
- **Env and secrets:** the runner gets the **whole parent `process.env`**, minus git routing variables and its own
  binding variable (`async-execution.ts:815-825`, `git-environment.ts:27`). Per-launch env is applied by **mutating
  `process.env`** under a launch lock (`child-session.ts:279-287, :~655`). There is no allowlist.
- **Context files:** `noContextFiles: !inheritProjectContext` (`child-launch.ts:348`). Built-in agents default to
  `inheritProjectContext: true`, so AGENTS.md and CLAUDE.md enter as **trusted** system prompt
  (`docs/agents.md:406-411`). Global context is excluded by default.
- **Auth and settings:** in-process children use the real `getAgentDir()` and `SettingsManager.create(cwd, agentDir)`
  (`child-session.ts:517, :523`). It never calls `setAutoCompaction`, so F2 does not come up. It also has no answer
  for an isolated agent dir.

## 2. Mapping to PRD components

| PRD component | pi-subagents mechanism | Disposition | Why |
|---|---|---|---|
| `RpcBackend` (§7.1) | In-process `ChildSession` factory; detached Node runner; file inbox | **NOT APPLICABLE** for code; **BORROW PATTERN** for the interface shape | We run `pi --mode rpc` per thread under an outside supervisor. It has no stock-RPC client at all. The `ChildSession` interface (`child-session.ts:676-713`) plus an injectable scripted factory (`setChildSessionFactory`) confirms our `ThreadBackend` + `FakeBackend` seam |
| Child launch contract (§7.2) argv | `noExtensions`, `noSkills`, `noPromptTemplates`, `noContextFiles`, `tools`, `excludeTools` passed to the SDK; placed runs map them to `--no-skills --no-context-files --model` (`herdr-placed-run.ts:52-55`) | **BORROW PATTERN** | It confirms that the flag set we use is the one that matters. It also shows that `-nc` has to be a deliberate choice, and that a skill override is needed because "Pi merges skills from extensions' resources_discover without checking noSkills" (`child-session.ts:563-564`). Add that skills caveat to §7.2 or the invariant tests |
| §7.2 env allowlist | Full `process.env` inherited | **NOT APPLICABLE** (anti-pattern) | The PRD is right. Their approach would leak channel tokens. Do not copy it |
| §7.2 MCP opt-in (F5) | `selectedBuiltinMcpExtension`: load `builtin:mcp` explicitly, re-register only the selected `server/tool` as `direct`, hide the rest; `waitForTools` with an abort signal and a "selected tool did not register" error | **BORROW PATTERN** | It is in-process, so it cannot be lifted into an RPC child as is. It shows that per-tool filtering at registration works, and it lists the edge cases (`-`/`_` server-name aliasing, sanitized names). It is an alternative to, or a refinement of, F5's per-run `mcp.json`. Do both: a per-run `mcp.json` with only opted-in servers, and `--tools mcp__srv__x` |
| Auth (§7.2, F3) | Real agentDir | **NOT APPLICABLE** | No isolation. F3's symlinked `auth.json` stands |
| `thread_start` / caps (§3.3 `max_running`, §6.2) | Slot reserved **before** any artifacts. Released only on terminal state **and** process-terminal proof. Bounded abandoned-slot policy (dead pid + idle > threshold, 5 min–24 h) | **BORROW PATTERN** | Directly informs `queued` → `running`: take the slot inside the same store transaction that creates the `thread_runs` row, and release it only after the pgid is reaped. This avoids a slot leak after a `projectd` crash |
| `thread_send` | `steer` / `followUp` by file inbox; steer delivered "at the next tool boundary"; guidance refused after the report (`clearQueue` and override of `agent.steer`) | **BORROW PATTERN** (refusal after `report`) | After a thread's `report`, `projectd` should refuse or queue `thread_send` for the next run rather than steer, which matches F4/F9. Their file inbox is not needed, because we have RPC stdin |
| `report` / run-end (§6.4) | Acceptance report parsed from the final message; `structured_output` tool with schema; "evidence closes work" | **BORROW PATTERN** (lightly) | Ours is stricter, because `report` is a tool checked by `projectd`. Their `structured_output` check ("checked as the model sent it, before Pi converts tool arguments", CHANGELOG 0.8x #3142) is a pi gotcha that applies to `report` arguments too: validate raw args |
| `agent_before_settle` nudge (§6.4, F8) | Returns `{entries:[...event.entries, {type:"custom_message", ...}], continue:true}` once per request id | **BORROW PATTERN** | Working, shipped code that confirms F8's fix (`native-supervisor-channel.ts:~945-975`) |
| `ask_coordinator` (§3.3) | `contact_supervisor` blocks for up to 10 min, polling files; the deadline pauses while blocked | **NOT APPLICABLE** (design differs); **BORROW** the pausable monotonic timer | The PRD's non-blocking ticket, ending the run with `report(waiting)`, frees the process and the slot. Theirs holds both. Their `startPausableTimer` (`supervisor-wait-timer.ts:17-63`) is a clean model for "deadline pauses in `waiting_*`" (§3.3) |
| Watchdog signals (§6.1) | `lastActivityAt`, `currentTool`/`currentToolStartedAt` per `toolCallId`, `turnCount`, token counts, thinking-scaled idle threshold | **BORROW PATTERN** | Same signals as ours. Two refinements are worth taking: (a) key open tools by `toolCallId` with a sequence fallback, because parallel tool calls can share a name (`subagent-runner.ts:2702-2740`); (b) **scale the idle window by thinking level**, since high-thinking turns legitimately stream nothing for minutes (`scaledNeedsAttentionAfterMs`, `subagent-control.ts:112`) |
| Watchdog ladder (§6.3) | Notices only (`needs_attention`, `active_long_running`, 30-min check-ins). Hard actions only at tool timeout and run deadline | **NOT APPLICABLE** | The PRD's deterministic ladder is stronger. Theirs depends on the parent LLM reacting to a notice |
| Per-tool limit (§6.2) | Default 5 min only for fast built-ins; bash and MCP get nothing by default; supervisor tools exempt | **BORROW PATTERN** | Confirms F7: bash needs an explicit timeout. Add the exemption list to §6.2: `ask_coordinator`, `wake_me` and `job_status` must not count as open tools against the per-tool limit (`tool-timeout.ts:18`) |
| Provider-abort resume (§6.3 resume prompt) | `ABORT_RECOVERY_PROMPT` plus a classifier that separates provider/transport aborts from tool failures | **BORROW PATTERN** | Our resume prompt is richer (checkpoint, completed tool calls). Their regex classifier (`abort-recovery.ts:8-14`) is a cheap way to decide "resume, not a restart that counts" for transient provider failures. Consider not counting those against `Restarts` |
| Deadline checkpoint (§6.2 "deadline → waiting_coordinator") | `checkpointBeforeDeadlineMs` steer: "finish current tool, report state, start no new work" | **BORROW PATTERN** | Fits our ladder as one more rung before the deadline: a steer N minutes before the deadline asking for `report(progress)`, which makes the `waiting_coordinator` handoff better |
| Process groups / startup reap (§6.3) | pid + `bootId` + `pidNamespaceScope` + process-start identity; launcher-tree check before signalling | **BORROW PATTERN** (strongly) | The PRD reaps "every recorded pgid" at startup. After a reboot or a long downtime, **pgids get reused**, and blind `kill(-pgid)` could hit an unrelated process group. Store `boot_id` and the process start time (Linux `/proc/<pid>/stat` field 22; macOS `ps -o lstart=` or `proc_pidinfo`) in `thread_runs`. Reap only on a match. Different boot means dead, with nothing to kill (`boot-id.ts`, `stale-run-reconciler.ts:473-484`, `session-lease.ts:65-80`) |
| F1 orphaned bash | Not addressed | **NOT APPLICABLE** | It has the same gap. F1's fix (register each bash pgid with `projectd`) is still needed and is new work |
| Lock file per thread run (§6.3) | Session lease: atomic `mkdir` keyed by the realpath hash, owner pid, host, start identity, stale takeover | **BORROW PATTERN** | `projectd` is the single writer, so the store row is the real lock. A lease next to the session file still protects against a second `projectd` or a manual `pi --session` on the same file. Their realpath canonicalisation also catches symlinked aliases |
| Coordinator compaction (§6.5, F2) | Watches `session_before_compact` only for UI; never toggles compaction | **NOT APPLICABLE** | F2's fix stands |
| Long commands / `job_start` (§7.3) | `subagent_command` wraps pi bash with yield and cancel, keeping a bounded 8 KiB output snapshot in `commands.json` (`child-commands.ts`) | **BORROW PATTERN** | It is a model for `job_start/status`: a bash call that can *yield* (return a job id, keep running) instead of hitting the per-tool limit. It also gives us the per-bash interception point that F1 and F6 need |
| Worktrees for `code` threads (§3.3) | `worktree.ts`, `worktree-lock.ts`, cleanup plan/apply, setup hook | **BORROW PATTERN** (if needed) | Mature handling of branch prefixes, cleanup planning and machine-diff options (`--no-ext-diff --no-textconv`), which avoids running repo-configured diff drivers. That is a small security point worth copying |
| Store (§7.4) | Atomic JSON files in `os.tmpdir()` | **NOT APPLICABLE** | The PRD's SQLite single-writer store in `$XDG_DATA_HOME` is better: durable, queryable and idempotent |
| Model per thread (`thread_start(model?)`) | Role model allow/deny globs; strict thinking | **BORROW PATTERN** | Gate `thread_start(model?)` with a config allowlist per thread type, checked in `projectd` before spawn. That is cheap and deterministic |
| Spawn budgets (§6.2 caps) | `maxSubagentSpawnsPerRun` / per-session, never refunded; grants only by an interactive user | **BORROW PATTERN** | Add a cumulative per-project, per-day `thread_start` cap that the coordinator cannot reset (§6.3 already says the coordinator cannot reset counters). Raising it is an operator action |

## 3. Conflicts with PRD decisions

1. **Supervisor location.** pi-subagents supervises from inside pi: the parent extension plus a runner that hosts the
   child sessions in its own event loop. Its watchdog runs in the **same process** as the child it watches
   (`subagent-runner.ts:3383`), so a wedged event loop or a sync tool stalls both. Abort is cooperative, and after 3 s
   the wedged work is abandoned, still running (`run-child-session.ts:173, :260-274`). **The PRD is better:** an
   outside, LLM-free `projectd` with one process group per thread is the only design with a real kill switch.
   VISION.md's own refusals ("does not become a general project manager") show it will never move toward our model.
2. **Single-writer store.** Theirs is many writers (parent, runners, reconcilers) on atomic JSON files under tmp. They
   need process-terminal "proofs", sticky unknown states and abandoned-slot policies to reconcile them. **The PRD is
   better.** A single writer removes most of that machinery. Their complexity in this area shows what we avoid by
   keeping `projectd` the only writer.
3. **Env and secrets.** They inherit the full env and mutate `process.env` per launch. **The PRD is better**
   (allowlist, fd token, `PP_*` stripped).
4. **Context files trusted by default.** Built-ins set `inheritProjectContext: true`. **The PRD and F5 are better**
   (`-nc` always, fenced injection), since we treat repo content as untrusted.
5. **Bash policy.** They decline to gate bash and delegate it to `pi-guard`. **The PRD is better**: own bash via
   `createBashTool`, clamp the timeout, register pgids. pi-subagents also shows (CHANGELOG #3395/#3397) that guard
   extensions silently did not load in children, which is why our invariant test "the active `bash` comes from the
   package" (F6) matters. A child must **fail to start** if a required extension did not load. They do this
   (`child-session.ts:~590-600`, "Required child extension failed to load"). **Adopt it**: if the pi-projects package
   is not loaded, or did not register its tools, `projectd` kills the child before the first prompt.
6. **Blocking asks.** Their `contact_supervisor` blocks a live process for up to 10 min. **The PRD is better**
   (ticket, then `report(waiting)`, then the process exits).
7. **Liveness actions.** Theirs are notices to an LLM parent. Ours are a deterministic ladder. **The PRD is better.**
   **Theirs is better** on two details: the thinking-scaled idle window, and open-tool exemptions for wait-type tools.
8. **Clocks.** Their activity timer uses `Date.now()`, and only the supervisor-wait timer is monotonic. **The PRD
   (§6.6, monotonic + gap grace) is better.**

There is no conflict on: `ThreadBackend` as a test seam, resume from the session file with a code-built prompt, a
`terminate`-style end tool plus an outside check, or the "evidence closes work" principle.

## 4. Recommendations

### 4.1 Dependency stance

- **Do not depend on it.** Reasons: it is 0.x with hard-cutover breaking changes every few days; it is pinned to and
  tested on pi 1.2–1.6, not 1.7.0; it patches pi internals; and its architecture (in-process children supervised
  from inside pi) is the one the PRD rejects.
- **Do not vendor modules.** The useful pieces are each under ~300 lines, but they import its `types.ts` (3.2k
  lines), `TEMP_ROOT_DIR` and atomic-JSON helpers. Rewriting each pattern against our store costs less than untangling
  them. If someone copies a snippet anyway (for example `boot-id.ts` or `startPausableTimer`), MIT requires keeping
  the copyright notice in that file.
- **Cite it in §11** as prior art for the child launch contract, liveness signals, session leases and PID-reuse-safe
  reaping, with "borrow patterns; no dependency" (the same stance as `@mu-crew/mu`).

### 4.2 PRD changes (concrete)

1. **§6.3 process groups / §7.4 `thread_runs`:** store `boot_id` and `proc_start` next to `pid` and `pgid`. At
   startup, reap only groups whose leader matches both. On a boot-id mismatch, mark the run dead without signalling.
   On macOS, use `sysctl kern.bootsessionuuid` and the start time of the process. This closes a gap in "reap every
   recorded pgid": pgids are reused.
2. **§6.2 limits:** scale the idle window by thinking level (for example ×2 at `high`, ×3 at `xhigh`). Exempt
   `ask_coordinator`, `wake_me`, `job_status` and any other wait-type role tool from the per-tool limit and from
   `open_tool`.
3. **§6.1 `open_tool`:** track open tools by `toolCallId`, with a per-name sequence fallback. Several may be open at
   once, because pi runs parallel tool batches.
4. **§6.3 ladder:** add a "checkpoint before deadline" rung. At deadline minus N minutes, `steer`: "finish the current
   tool, `report(progress)`, start no new work." Classify provider or transport aborts after progress as a **free
   resume** that does not count against `Restarts`.
5. **§6.3 / §3.3 caps:** take the `max_running` slot in the same transaction that writes `thread_runs`, and release it
   only after the group is reaped and confirmed gone. Add a cumulative per-project, per-day `thread_start` budget that
   only the operator can raise.
6. **§7.2 launch:** after `--mode rpc` is ready and before the first prompt, `projectd` checks with `get_state` or the
   tool list that the package's role tools and its `bash` are registered, and kills the child if not ("required
   extension failed to load"). Note the skills caveat: if skills must be off, pass `-ns` and verify the list. Pi merges
   skills from extensions' `resources_discover` without checking `noSkills`.
7. **§7.2 MCP opt-in:** keep F5's per-run `mcp.json`. Also verify after startup that every opted-in `mcp__srv__tool` is
   actually declared, and fail the launch when one is missing (their `missingBuiltinMcpTools` check).
8. **§3.3 `thread_send`:** after a run has produced `report`, `projectd` never steers it. It queues the text for the
   next run's prompt (consistent with F4/F9).
9. **§6.4 `report`:** validate the **raw** tool arguments in `projectd` against the schema, not pi's converted ones.
   Pi can turn `"x"` into `["x"]`, and `null` into `""` or `"null"`.
10. **§7.3 `job_start`:** model it on a yielding bash wrapper with a bounded output snapshot. The same wrapper is
    where F1's pgid registration and F6's `spawnHook` live.
11. **§7.1 worktrees:** when `projectd` diffs a `code` thread's worktree, use
    `--no-ext-diff --no-textconv --no-color`, so repo-configured diff drivers do not run.
12. **§11:** add one bullet (text below).

### 4.3 Suggested §11 bullet

> - `pi-subagents` (MIT, 0.90, pi 1.2–1.6): in-pi delegation with in-process children. Borrow patterns only: session
>   leases, boot-id + start-time PID checks for reaping, thinking-scaled idle windows, wait-tool timeout exemptions,
>   checkpoint-before-deadline, slot release on process-terminal proof, selective MCP registration. Do not depend on
>   it. Its supervisor runs inside pi with the children, which is what `projectd` exists to avoid.

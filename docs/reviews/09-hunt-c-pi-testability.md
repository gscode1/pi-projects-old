# Review 09: hunt C, pi integration and testability

Date 2026-11-29. Lens: is every pi API, flag, RPC command, event, hook, tool helper and faux function the design
names real in pi 1.7.0? Can the test strategy (06, plan spike and M1-M3) be built on it?

Inputs read: `design/00-decisions.md`, `design/03-process-security.md`, `design/04-interfaces.md` §1-2, §7-8,
`design/06-evals.md`, `design/01-runtime.md` §0, §3, §6, §11, `plan.md` §2, M1-M3, §5.

Source: pi-mono at tag `v1.7.0` (`fb0fe82`). Paths are relative to `packages/coding-agent/` unless they start with
`ai/` or `agent/` (which mean `packages/ai/src/` and `packages/agent/src/`). The local `pi --version` is 1.7.0, and
`pi auth --help` was run.

Status values: **VERIFIED** (exists and behaves as the design says), **DIFFERENT** (exists, but its shape or
behaviour differs from the design's assumption), **MISSING** (pi has no such thing; the design must build it or
change).

## 1. Claims table

| # | Claim (design ref) | Status | Evidence |
|---|---|---|---|
| 1 | npm package `@earendil-works/pi-coding-agent` 1.7.0, entry `dist/bundle/cli.js` (03 §1.1) | VERIFIED | `package.json:2-3`, `bin.pi` `:10-12` |
| 2 | projectd reads `<pi_root>/package.json` of the resolved dependency (03 §1.1) | DIFFERENT | `exports` has only `"."` and `"./rpc-entry"` (`package.json:14-22`), so `require.resolve(".../package.json")` throws `ERR_PACKAGE_PATH_NOT_EXPORTED` (HC17) |
| 3 | Schemas use `@sinclair/typebox`, pinned exactly (04 §1.3, §7.5; plan §5) | DIFFERENT | pi depends on `typebox` **1.3.27** (`package.json:63`, `ai/../package.json:117`). For extensions, `@sinclair/typebox` is an alias of pi's `typebox` (`src/core/extensions/loader.ts:123-128`, `virtual-modules.ts:19-21`). Validation is plain JSON Schema through pi-schema with `coerce: true` (`ai/utils/validation.ts:1,15`) (HC8) |
| 4 | `-e <dir>` loads a pi package: `package.json` `pi.extensions`, else `index.js` (03 §2) | VERIFIED | `loader.ts:775-810` (`resolveExtensionEntries`), `:885-895` (configured dir paths), `src/core/pi-manifest.ts:18-31` |
| 5 | Bundled `cli.js` resolves extension imports of pi packages to pi's own modules | VERIFIED | `loader.ts:44-48` (`isBundledNode` → embedded modules), `:597-604`, `virtual-modules.ts:1-41` (HC9 states the rule this implies for our bundle) |
| 6 | `-ne` disables discovery, but an explicit `-e` still loads | VERIFIED | `src/cli/args.ts:233-234`, help `:378` |
| 7 | `--no-mcp` | VERIFIED | `args.ts:235-236`, `:379` |
| 8 | `-nc` stops AGENTS.md/CLAUDE.md | VERIFIED | `args.ts:260-261`, `:387` |
| 9 | `-ns` | VERIFIED | `args.ts:254-255` |
| 10 | `-na` keeps `.pi/*` out | VERIFIED | `-na` = `--no-approve`, "Ignore project-local files for this run" (`args.ts:287-288`, `:393`) |
| 11 | `--tools` exact list activates the named extension tools too | VERIFIED | `src/core/agent-session.ts:3741-3748` (an allowlisted tool is activated if named), `:1629-1633` |
| 12 | `--agent-dir`, `--session-dir`, `--session <file>`, `--mode rpc` | VERIFIED | `src/cli/agent-dir-arg.ts:19-24` (it sets `PI_CODING_AGENT_DIR` in pi's own env, HC16); `args.ts:178-185`, `:140` |
| 13 | `createBashToolDefinition(cwd, opts)` is exported | VERIFIED | `src/core/tools/bash.ts:481-486`; `src/index.ts:348` |
| 14 | `opts.spawnHook(ctx)` returns the env; `exposeSessionEnvironment: false` (03 §2.1) | VERIFIED | `BashSpawnContext {command, cwd, env}` `bash.ts:211-217`; applied in `resolveSpawnContext` `:219-245`; options `:247-258` (the design cites `:207-225`) |
| 15 | `opts.operations` re-implements `createLocalShellOperations` and sends `shell_start{tool_call_id, pgid}` (03 §2.1) | DIFFERENT | `BashOperations` is only `exec(command, cwd, {onData, signal, timeout, env})`, with **no tool call id** (`bash.ts:79-95`); timeouts and aborts must throw `"timeout:<s>"` or `"aborted"` (`:98-113`, `:383-395`) (HC4) |
| 16 | `trackDetachedChildPid` is not exported; `getShellConfig` is | VERIFIED | `src/index.ts:502` exports `getShellConfig`/`getPowerShellConfig` only |
| 17 | `killProcessTree` sends SIGKILL, SIGSTOP first on macOS | VERIFIED | `src/utils/shell.ts:269-305` |
| 18 | Bash has no default timeout | VERIFIED | `bash.ts:40-41` |
| 19 | The shell runs `[...args, command]` (gate prefix in argv) | DIFFERENT (edge) | `commandTransport: "stdin"` for legacy WSL bash (`shell.ts:27`, `bash.ts:127-138`) (HC18) |
| 20 | `registerTool({name:"bash"})` replaces the built-in tool | VERIFIED | extension tools are set after the built-ins (`agent-session.ts:3720-3730`); `docs/extensions.md:2358` |
| 21 | `hello.active_tools` comes from `pi.getActiveTools()` in the factory, which awaits `welcome` first (03 §1.6, §2; 04 §2) | DIFFERENT | `getActiveTools`/`getAllTools` throw "Action methods cannot be called during extension loading" (`loader.ts:165-185`); they exist at `types.ts:1823,1826` but only after bind (HC5) |
| 22 | `getAllTools()` `sourceInfo.path` identifies the package's `bash` (S10b) | VERIFIED | `ToolInfo.sourceInfo` `types.ts:2179-2187`; `SourceInfo.path` `src/core/source-info.ts:7-14`; the extension sourceInfo comes from its path (`loader.ts:633-640`) |
| 23 | An async `ExtensionFactory` is awaited (S22) | VERIFIED | `types.ts:2102`; `await factory(load.api)` `loader.ts:663-674` |
| 24 | No `prompt` is accepted before the factory resolves (S22) | VERIFIED (source) | the runtime with its extensions is built at `main.ts:954`; RPC attaches stdin only at `rpc-mode.ts:822-831`, so early stdin lines wait in the pipe |
| 25 | `tool_call` result `{block, reason, terminate}` | VERIFIED | `types.ts:1483-1492`; `agent/agent-loop.ts:752-760` |
| 26 | The batch ends only when every finalized result has `terminate` | VERIFIED | `agent-loop.ts:691`; tool results carry `terminate` (`agent/types.ts:441-445`) |
| 27 | Mutating `event.input` in `tool_call` changes the executed args (timeout clamp, S7) | VERIFIED | `docs/extensions.md:981-986`; `input: args` is the same object that is executed (`agent-session.ts:733-738`, `agent-loop.ts:765-770`) |
| 28 | S21 fallback: validate in the `tool_call` hook **before coercion** | DIFFERENT | `tool_call` fires after `prepareToolCallArguments` and `validateToolArguments` (coercing) (`agent-loop.ts:735-745`); a call that fails validation never reaches the hook (`:772-777`) (HC13) |
| 29 | `ctx.sessionManager` is current through the tool-calling message in `tool_call` | VERIFIED | `docs/extensions.md:977-979` |
| 30 | `agent_before_settle` → `{entries:[...event.entries, custom_message], continue:true}`; `continue` alone is rejected after an assistant message; skipped on abort | VERIFIED | `types.ts:1040-1059`, draft `:1006-1012`; `agent-session.ts:2102-2124` (`canContinue` check `:2116-2118`); skipped on abort `:1985-1991` |
| 31 | `session_before_compact` → `{cancel:true}`, reason `manual|threshold|overflow` | VERIFIED | `types.ts:811-821`, `:1540-1543`; `agent-session.ts:3294-3306`; it fires inside `compaction_start`…`compaction_end` (`:3289`) |
| 32 | The coordinator hook needs `compaction.enabled: true` in the per-child settings | VERIFIED | `_checkCompaction` returns early when it is disabled (`agent-session.ts:3122-3123`) |
| 33 | `before_agent_start` `systemPromptOptions.sections` | VERIFIED | `types.ts:962-967`; `src/core/system-prompt.ts:29-30,46` |
| 34 | `session_shutdown`, `message_end`, `agent_start`, `session_start` hooks | VERIFIED | `types.ts:850-855`, `:1709`, `:1696`, `:1656` |
| 35 | RPC `prompt` answers after preflight; `streamingBehavior` | VERIFIED | `src/modes/rpc/rpc-mode.ts:409-435`; `rpc-types.ts:22` |
| 36 | RPC `steer`, `abort` (awaits `session.abort()`), `clear_queue` (returns `{steering, followUp}`) | VERIFIED | `rpc-mode.ts:437-454`; `agent-session.ts:2584-2592` |
| 37 | RPC `get_state` has `model`, `isStreaming`, `sessionFile` (03 §1.6.5) | VERIFIED | `rpc-mode.ts:466-484` |
| 38 | RPC `get_commands` lists skill and prompt entries | VERIFIED | `rpc-mode.ts:689-720` |
| 39 | RPC `set_auto_compaction`, `bash`, `get_session_stats` exist (never sent / S14) | VERIFIED | `rpc-mode.ts:556-559`, `:579`, `:611` |
| 40 | First SIGTERM shuts down in order, a second one exits; stdin EOF shuts down | VERIFIED | `rpc-mode.ts:376-394`, `:731-748`, `:820` |
| 41 | `editor` UI request has no timeout | VERIFIED | `rpc-mode.ts:259-285` (the design cites `:239-256`) |
| 42 | The watchdog's `rpc.*` sources exist: `agent_start`, `agent_settled{aborted}`, `tool_execution_start/end{toolCallId}`, `turn_end{message.usage}`, `auto_retry_start/end`, `compaction_start/end` | VERIFIED | `agent/types.ts:528-551`; `agent-session.ts:210-250`; every event goes to stdout (`rpc-mode.ts:329-334`). The `rpc.*` names are projectd's labels, and the mapping is not written down (HC19) |
| 43 | `registerFauxProvider` lives in `ai/providers/faux.ts`, and pp-faux "wraps" it (06 §2.1, 04 §8.2) | DIFFERENT | it is defined at `ai/compat.ts:162-178` and registers only an API stream in pi-ai's API registry, with no provider or model in pi's `ModelRuntime`. The extension path is `fauxProvider()` (`faux.ts:709-731`) plus `pi.registerProvider` (`types.ts:1915-1916`; precedent `test/suite/regressions/8964-extension-provider-streaming.test.ts:10-30`) (HC6) |
| 44 | `fauxAssistantMessage`, `fauxToolCall`, `fauxText`, `setResponses`, response factories, `tokensPerSecond` | VERIFIED | `faux.ts:55-100`, `:110-117`, `:128`, `:687-693` |
| 45 | `deferred` gives "slow first bytes" | DIFFERENT | it is a deferred-handle polling API (`faux.ts:119-127`, `:548-575`) that `registerFauxProvider` does not wire (no `fetchDeferred`, `compat.ts:165`) |
| 46 | Usage per faux message is set by the script (06 §2.1: "cost-cap paths testable at $0") | DIFFERENT | every response is passed through `withUsageEstimate`, which **replaces** usage with a length estimate and sets `cost` to 0 (`faux.ts:513-524`, `:246-287`) (HC1) |
| 47 | Script steps `hang_after(n)`, `malformed()`, `error(status)` | MISSING | the faux streams a whole AssistantMessage. It has no partial-then-hang step, no wire-level malformed stream and no HTTP status; errors are text only (`faux.ts:327-339`) (HC7) |
| 48 | The faux is driven from another process (the harness or projectd scripts a pi child) | MISSING | every pi faux test runs in-process (`test/suite/regressions/10470-rpc-session-replacement-start-once.test.ts:17,110,206` calls `runRpcMode` in the test process). pp-faux must load its script from the file system itself (HC2) |
| 49 | pp-faux finds its script in the agent dir | VERIFIED (mechanism) | `getAgentDir()` is exported (`src/index.ts:8`); `--agent-dir` sets it (`agent-dir-arg.ts:19-24`) |
| 50 | Extension-registered providers can be the startup default model | VERIFIED | they are applied right after extension load, before the session is built (`src/core/agent-session-services.ts:154-180`) |
| 51 | `PP_CLOCK` drives time (04 §8.1, 06 §2.2) | MISSING for pi | pi has no clock seam: bash timeout `setTimeout` (`bash.ts:146-157`), retry delays, faux `scheduleChunk` (`faux.ts:350-356`), the 15 s catalog refresh (`main.ts:1033-1040`). Only projectd's own reads are covered (HC15) |
| 52 | `pi auth check --provider`, `pi auth login <provider>` (03 §1.3) | VERIFIED | `pi auth --help` (1.7.0) |
| 53 | A per-child agent dir hides user resources and needs only `auth.json`/`models.json`/`settings.json` (03 §1.3) | DIFFERENT | `grep`/`find` resolve `rg`/`fd` from `<agentDir>/bin` or PATH, **else download them** into `<agentDir>/bin` (`src/config.ts:680-682`, `src/utils/tools-manager.ts:72-90`, `:338-395`; callers `src/core/tools/grep.ts:131`, `find.ts:177`) (HC10) |
| 54 | Child startup is offline/hermetic (T2) | MISSING flag | RPC mode refreshes the model catalog over the network at every spawn unless `--offline`/`PI_OFFLINE` (`main.ts:623-626`, `:1033-1040`) (HC11) |
| 55 | Auth path `<agentDir>/auth.json`; the lock is on the resolved file; in-place `writeFileSync` | VERIFIED | `config.ts:664-666`; `src/core/auth-storage.ts:85-86`, `:108`, `:189` |
| 56 | `hello.pi_version` is readable from the package | VERIFIED | `VERSION` export `src/index.ts:13`, `config.ts:607` |

**Totals:** 56 claims: 42 VERIFIED, 10 DIFFERENT (#2, 3, 15, 19, 21, 28, 43, 45, 46, 53), 4 MISSING (#47, 48,
51, 54). The line drifts in #14 and #41 are cosmetic and are folded into HC19.

## 2. Findings

Severity: **HIGH** = a test tier or gate as specified cannot pass; **MEDIUM** = the build fails or must be redesigned
locally; **LOW** = wording, an edge case or hardening.

### HC1 (HIGH): faux usage is overwritten, so "$0 cost-cap tests" do not work as written

06 §2.1 says "`usage` per faux message is set by the script, so cost-cap paths (D7, D18) are testable at $0". The
same premise backs M2's S14 acceptance, the T4 Limits scenario and FS-18. In pi 1.7.0 `resolveResponse` always returns
`withUsageEstimate(cloneMessage(...))` (`ai/providers/faux.ts:513-524`). That replaces `usage` with
prompt-length/4 tokens and `cost.total = 0` (`:246-287`). The scripted usage never reaches `turn_end`, and the $ cap
never trips.
**Fix:** pp-faux registers its own `streamSimple` that delegates to the faux core and rewrites `usage` on the final
`done`/`error` event's message. Or it builds the stream itself on `createAssistantMessageEventStream`. Add "scripted
usage and cost appear unchanged in RPC `turn_end` and `get_session_stats`" to S1's pass criteria. As a fallback, a
test-build price table in projectd computes $ from tokens.

### HC2 (HIGH): there is no defined way to get scripts into the right child

The faux runs inside each pi child. pi's own faux tests are all in-process (claim 48). The design writes the script
to `agents/<run>/faux-script.json` "by the harness through `pp eval`" (04 §8.2). The harness cannot know `<run>`,
though: the run token is minted by projectd at admission, after the harness acts. Every resume, respawn (R0/R1/R2),
coordinator rotation (K6) and idle restart (D8) creates a **new** agent dir. The faux queue is per process, so a
respawned child would restart its script at step 0. Recovery scenarios such as "kill -9 child mid-run → resume
without repeat" then replay the first turn.
**Fix:** define a test-build projectd hook (under `__PP_TEST__`). The harness registers scripts per `(role, thread
id | "coordinator")` through `pp eval`. At spawn, projectd copies the script and a **cursor file** that lives in a
stable per-owner place (`<state>/testing/faux/<owner>/cursor`) into the agent dir. pp-faux reads steps lazily and
advances the cursor after each provider call, so a respawn continues where the dead child stopped. Document this as a
test-only exception to D24's "children reach files only via the agent channel". `expect(predicate)` must be a
declarative predicate DSL in JSON, not JS functions.

### HC3 (HIGH): gap detection swallows fake-clock jumps

`PP_CLOCK=file:` lets the harness append `{mono_ms, wall_ms}` deltas (04 §8.1). 01 §6 then treats
`dm > tick + 30 s` or `|dw − dm| > 30 s` as `int.gap`. A gap resets `last_event_at` and the open-tool and span
starts, and suppresses R0/R2/R4/R6 for one idle window. Wait expiries and reminders that come due during a gap move to
now + 5 min. So the natural T2 moves all fail: "jump 20 min to fire R2", "jump 4 h to fire the reminder", "operator
answers late (fake clock jump)" (06 §4.2) and deadline → checkpoint steer.
**Fix:** specify that the file driver advances in tick-sized steps, each line one tick of at most 30 s with mono and
wall in lockstep, and that projectd processes one tick per line. Make long jumps a harness loop. Alternatively, a
line may carry `"gap": false`. Add a T1 test: a 4 h lockstep advance fires the 1 h and 4 h reminders and no
`int.gap`.

### HC4 (MEDIUM): `BashOperations.exec` has no tool call id

`shell_start{tool_call_id, pgid}` (03 §2.1 step 2, 04 §2) is meant to be sent from `ppBashOperations`. pi's
interface is `exec(command, cwd, {onData, signal, timeout, env})` (`bash.ts:79-95`), with no id.
**Fix:** override `execute` in the registered definition. For each call, build a fresh
`createBashToolDefinition(cwd, {...opts, operations: opsFor(toolCallId)})` and delegate to its `execute`, or use
`AsyncLocalStorage`. The custom `exec` must throw `Error("timeout:<s>")` and `Error("aborted")` to keep pi's result
text (`bash.ts:383-395`), and must resolve signal deaths as 128+n.

### HC5 (MEDIUM): the handshake order cannot work as written

03 §2 has the factory await `welcome` (5 s) before it registers. 04 §2 makes `hello{…, active_tools, tools}` the
child's first frame. `pi.getActiveTools()` and `getAllTools()` throw during the factory (`loader.ts:165-185`), and
the role tools are only registered after `welcome` anyway. So no frame sent from the factory can carry the active
set.
**Fix:** use three frames. The factory sends `hello{proto, pkg_version, pi_version, build}`. projectd answers
`welcome`. The package then registers and, in a `session_start` handler, sends `ready{active_tools, tools}`. The 03
§1.6 checks 2 and 3-4 run on `hello` and `ready`, and the start window covers both. Update 01's `rpc.hello`
accordingly.

### HC6 (MEDIUM): `registerFauxProvider` is the wrong pi API for a CLI child

`registerFauxProvider` (`ai/compat.ts:162-178`) puts only a stream into pi-ai's API registry. pi's `ModelRuntime` has
no provider or model for it, so the per-child `settings.json` `defaultProvider/defaultModel` (03 §1.3) cannot select
it, and `get_state.model` (03 §1.6.5) stays empty.
**Fix:** pp-faux calls `fauxProvider({provider, models:[{id, contextWindow, cost}]})` and then
`pi.registerProvider(id, {api, baseUrl, apiKey, models, streamSimple})`, the pattern of regression test 8964. pi
applies extension providers before the session is built (`agent-session-services.ts:154-180`), so the default model
resolves. Change the wording in 06 §2.1 and 04 §8.2.

### HC7 (MEDIUM): three DSL steps are not faux features

`hang_after(n_tokens)`, `malformed()` and `error(status)` (06 §2.1, S1) have no faux equivalent. The faux emits a
complete message in deltas (`faux.ts:358-440`); errors are `stopReason:"error"` with text (`:327-339`); and
`deferred` is a polling handle, not "slow first bytes" (claim 45). `hang()` is possible with a factory that waits on
`options.signal`, but the faux checks abort only while streaming (`:367-380`), so the factory must reject on abort
itself.
**Fix:** pp-faux implements its own `streamSimple` on `createAssistantMessageEventStream` for `hang_after` and
`malformed`. Define `malformed` as a stream event sequence pi rejects; its real classification is an S1 result.
Define `error(status)` as `errorMessage` text matched to pi-ai's `isRetryableAssistantError` (S20a depends on this).
List each step's pi-side effect in S1.

### HC8 (MEDIUM): TypeBox package mismatch

The design pins `@sinclair/typebox` (current 0.34.x) in `@pp/protocol` for both the package and projectd. pi 1.7.0
uses `typebox` 1.3.27 and maps `@sinclair/typebox` to it **only for unbundled extension imports**
(`loader.ts:123-128`, `virtual-modules.ts:19-21`). If esbuild inlines 0.34 into the package, `registerTool<TParams
extends TSchema>` is typed against typebox 1.x and the strict build fails or needs casts. projectd's strict
re-validation would also run a different engine from pi's coercing pi-schema.
**Fix:** pin `typebox@1.3.27` (the exact version pi pins) in `@pp/protocol`. Keep it external in the pi-package
bundle and inline it in projectd. Make `check:pins` assert that it equals pi's dependency. Keep the strict
`additionalProperties:false` check in projectd: pi coerces (`ai/utils/validation.ts:15`), so the design's "raw args"
rule is still needed.

### HC9 (MEDIUM): the pi-package bundle must not inline pi

The package imports `createBashToolDefinition`, `getShellConfig`, `getAgentDir` and `VERSION` from
`@earendil-works/pi-coding-agent`, and pp-faux uses `@earendil-works/pi-ai`. Under the bundled `cli.js` these resolve
to pi's own instances through jiti `virtualModules` (`loader.ts:597-604`). An esbuild bundle that inlines them gets a
second API registry, so pp-chaos/pp-faux registrations become invisible, plus a second `getAgentDir`.
**Fix:** in the `dist/package/` build, mark `@earendil-works/*` and `typebox*` as external. Ship
`dist/package/package.json` with `{"type":"module","pi":{"extensions":["./index.js"]}}` (resolution claim 4). Add a
CI check that the package bundle contains no pi sources (grep for a pi-only symbol).

### HC10 (MEDIUM): fresh agent dirs make `grep`/`find` download `rg`/`fd`

`getToolPath` looks in `<agentDir>/bin`, then PATH, and `ensureTool` otherwise downloads from GitHub into
`<agentDir>/bin` (`tools-manager.ts:72-90`, `:247-272`, `:338-395`). The user's copies live in
`~/.pi/agent/bin` (seen locally: `fd`, `rg`). Every child gets a new agent dir, which is deleted after the reap (03
§1.3). Coordinator and thread `grep`/`find` therefore download on first use in every run. That means network access
in T2, latency counted against the start and idle windows, and a failure when offline.
**Fix:** in 03 §1.3, add `bin` as a symlink to `~/.pi/agent/bin` (or a pp-managed dir). `pp doctor` checks that `rg`
and `fd` resolve. T2 sets `--offline` (HC11), so a missing binary fails loudly instead of downloading.

### HC11 (LOW): every RPC spawn refreshes the model catalog over the network

`main.ts:1033-1040` starts a background catalog refresh (15 s) for each `--mode rpc` start unless `--offline` or
`PI_OFFLINE`. The argv in 03 §1.2 has neither. In T2 this is network access and nondeterminism; in production it is a
catalog change mid-project.
**Fix:** add `--offline` to the test-build argv. Decide for release (a catalog refresh can add models that the model
map does not pin); `--offline` also disables the `rg`/`fd` download (`tools-manager.ts:15`), which pairs with HC10.

### HC12 (MEDIUM): "record → faux replay" cannot use the RPC log

M2 acceptance says "a recorded RPC log converts to a faux script that replays". 04 §7.2 says `logs/rpc-<run>.jsonl`
holds "type, `toolCallId`, `ts_mono`, `ts_wall`, sizes; no content", so assistant text and tool args are not there.
**Fix:** build the replay from the pi session file in the trial artefact (assistant messages with their tool calls)
plus the RPC log for timing. Change M2's acceptance and 06 §2.5 "Recordings" to match.

### HC13 (MEDIUM): the S21 fallback relies on a hook that sees coerced args

S21's fallback is "validate in the package `tool_call` hook (pre-coercion)". `tool_call` runs after
`prepareToolCallArguments` and the coercing `validateToolArguments` (`agent-loop.ts:735-745`); `event.input` is the
coerced object (`agent-session.ts:733-738`). A call that fails pi validation never reaches the hook.
**Fix:** in the hook, read the raw `toolCall.arguments` from the last assistant message via `ctx.sessionManager`
(current through the tool-calling message, `docs/extensions.md:977`) or from the package's cached `message_end`.
Name that as the fallback.

### HC14 (LOW): batch-rule holes for invalid or unknown siblings

If the batch is `[report, read{bad args}]` or `[report, nosuchtool]`, the sibling becomes an immediate error without
`terminate` (`agent-loop.ts:724-731`, `:772-777`), so `shouldTerminateToolBatch` is false (`:691`) and the run
continues after the accepted terminal tool. projectd's settle check stays the authority (03 §2.2).
**Fix:** add both variants to S3 and assert that the run ends at settle with the report accepted once. The
post-terminal block then covers the extra turn.

### HC15 (LOW): what PP_CLOCK can and cannot reach

PP_CLOCK reaches projectd only. pi's timers run on real time (claim 51), and so do the **package's** timers inside the
child: the 5 s welcome wait, the 10 s gate ack, the 30 s req timeout, the 2 s TERM→KILL and the 5 s EOF exit. `PP_*`
may not enter the child (03 §1.4). 06 §2.2 states this for pi but not for the package.
**Fix:** in 04 §8.1, state that the package takes every timer except the welcome wait from `welcome.limits`, so T2
can shorten them, and that test builds write short `retry.*` values into the per-child `settings.json`. pi's own
retry delays otherwise add real seconds to D20/FS-12 tests.

### HC16 (LOW): `PI_CODING_AGENT_DIR` does reach pi's environment

`--agent-dir` sets `process.env.PI_CODING_AGENT_DIR` inside pi (`agent-dir-arg.ts:19-24`), and `rpc-entry.ts` and
`cli` set `PI_CODING_AGENT`/`AI_AGENT`. Non-bash spawns (`pi.exec`, git, `rg`/`fd`) inherit them. Bash is clean
because of the `spawnHook` allowlist. 03 §1.4's "Never in any child: `PI_CODING_AGENT_DIR`" is true only for the
spawn env.
**Fix:** reword the rule to "never in projectd's spawn env or any bash env". The agent-dir path is not a secret.

### HC17 (LOW): resolving `<pi_root>`

`exports` blocks `@earendil-works/pi-coding-agent/package.json` (claim 2).
**Fix:** `import.meta.resolve("@earendil-works/pi-coding-agent")` (→ `dist/index.js`), then walk up to
`package.json` and check `name`/`version`. `./rpc-entry` (`dist/bundle/rpc-entry.js`, which forces `--mode rpc` and
sets `process.title` to `pi-rpc`) is a sanctioned spawn target worth considering. Either way, S10 must confirm that
`process.pid` is the node pid.

### HC18 (LOW): shell transport

`getShellConfig` returns `commandTransport:"stdin"` for legacy WSL bash (`shell.ts:27`). The gate design assumes the
command is passed as argv, with stdin ignored and fd 3 as the gate.
**Fix:** `ppBashOperations` refuses stdin transport with a clear tool error (WSL2 is best effort, D4) and documents
it.

### HC19 (LOW): the event mapping and line refs are not pinned

01 §0 uses projectd labels (`rpc.tool_start`, `rpc.span_start(kind)`) without naming pi's events. The mapping is
`tool_execution_start/end` → `tool_*`, `auto_retry_start/end` → span `retry`, `compaction_start/end` → span
`compaction`, `turn_end.message.usage` → usage, and `agent_settled.aborted`. `summarization_retry_*` and
`queue_update` also exist and should count only as activity. Some cited lines have drifted (claims 14, 41).
**Fix:** add the mapping table to 01 §3.1 with `agent-session.ts:210-250` and `agent/types.ts:528-551`. S20a then
only confirms them. Correct the line cites.

### HC20 (LOW): faux determinism

`fauxToolCall` ids and timestamps come from `Math.random`/`Date.now` (`faux.ts:63-70`, `:100`). S1 compares event
sequences "ignoring ids and times", which is fine. Record→replay and `expect` checks on the resume prompt ("lists
completed calls") are easier with fixed ids.
**Fix:** the DSL always passes an explicit `id` to `fauxToolCall`.

### HC21 (LOW): the invariant tests run with an extra extension

In T2 every child also loads pp-faux (`PP_TEST_EXTENSIONS`), so the S10 and §1.6 invariants run on a different
extension set and argv than release.
**Fix:** check 03 §1.6.3 as "the package plus the declared test extensions". Run one nightly S10 job on a release
build with the S1 fallback (a mock HTTP provider via `models.json`), so the release argv is covered without pp-faux.

## 3. Feasibility summary

- **Buildable on pi 1.7.0: yes**, with HC4, HC5, HC8 and HC9 fixed in the design. Every flag, RPC command, event and
  hook the design names exists. The bash override, nudge, compaction cancel, batch terminate and the S22 ordering all
  match the source.
- **Test strategy: feasible only after HC1-HC3.** The faux is in-process by design, so pp-faux needs a file-based
  script and cursor protocol that projectd places per spawn. The faux must own its stream to control usage and
  failures. The fake clock must step in ticks so that gap detection does not eat the jumps. PP_CLOCK never reaches
  pi or the package, which is acceptable once the package's timers come from `welcome.limits` (HC15).

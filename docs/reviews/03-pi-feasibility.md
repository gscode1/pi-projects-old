# Review 03: pi feasibility of prd.md rev 2

Reviewed 2026-11-29 against **pi 1.7.0**. I checked:

- the source tag `v1.7.0` of `badlogic/pi-mono`, commit `fb0fe82`, 2026-11-27. `packages/coding-agent/package.json` has `@earendil-works/pi-coding-agent` at `1.7.0`. Tags go up to `v1.7.0`, so this is the latest release.
- the local install `~/.pi/agent/bin/pi`, which reports `1.7.0` after the operator's upgrade. Its `--help` matches `src/cli/args.ts` for every flag the PRD uses.

I also cloned `v1.6.1` to compare. The only difference between 1.6.1 and 1.7.0 that touches this PRD is that 1.7.0 adds `--agent-dir` (CHANGELOG.md:19); in 1.6.1 you have to set `PI_CODING_AGENT_DIR` instead. Diffs of rpc-mode.ts, rpc-client.ts, bash.ts, shell.ts, json.md and rpc-commands.md between the two tags are empty. The repo was only read, never built or run.

Paths are relative to `packages/coding-agent/` unless noted. `agent/` means `packages/agent/`.

## Claims table

| # | PRD claim (section) | Status | Evidence |
|---|---|---|---|
| 1 | `--mode rpc` exists (§7.2) | VERIFIED | src/cli/args.ts:140; docs/rpc.md:14 |
| 2 | `-ne` disables user extensions; explicit `-e <pi-projects>` still loads (§7.2) | VERIFIED | args.ts:233, help text "explicit -e paths still work"; src/core/resource-loader.ts:617-618 (with `noExtensions`, only CLI paths are kept) |
| 3 | `-ne` also disables **built-in** extensions (MCP, codemode/tool_search), so `--no-mcp` is redundant when `-ne` is set | VERIFIED (PRD does not say this) | docs/cli.md:200-201 ("`pi -ne -e builtin:mcp` keeps only the built-in MCP support"); resource-loader.ts:617-622 |
| 4 | `--no-mcp` turns off MCP servers and tools (§7.2) | VERIFIED | args.ts:235; src/main.ts:865 (`disabledBuiltinExtensions: ["mcp"]`); docs/cli.md:202-203 |
| 5 | `--tools` keeps MCP tools unless an entry starts with `mcp__` (§16) | VERIFIED, with a 1.7 nuance | args.ts:372; docs/cli.md:124,136-142. In 1.7, MCP tools that `--tools` does not name stay registered but are declared to the model only through `tool_search` or codemode: src/core/agent-session.ts:1629-1641 |
| 6 | `--tools` is an allowlist that also covers extension tools, so role tools must be listed (§7.2 "<role tools>") | VERIFIED | docs/cli.md:124,132; agent-session.ts:295-300, 1629-1633 |
| 7 | `-nc` disables AGENTS.md and CLAUDE.md (§7.2) | VERIFIED | args.ts:260; docs/cli.md:217-218 |
| 8 | `-na` keeps the project's `.pi/*` resources from loading (§7.2) | VERIFIED (it means `--no-approve`, i.e. project trust) | args.ts:287-288; docs/security.md:37-57,61. Caveat: the project `sessionDir` setting is read before trust (security.md:31), but `--session-dir` overrides it (cli.md:99) |
| 9 | `-ns` disables skills (§7.2, coordinator only) | VERIFIED | args.ts:254 |
| 10 | `--session <file>` resumes a session (§3.3, §14) | VERIFIED | args.ts:178; docs/cli.md:92-93 |
| 11 | `--session-dir <dir>` (§7.2) | VERIFIED | args.ts:184; cli.md:98-99 |
| 12 | `--agent-dir` points at a state-dir copy that holds **only settings**, while auth is shared from `~/.pi/agent` "through a read-only path" (§7.2) | WRONG | src/config.ts:664-666: auth is always `<agentDir>/auth.json`, with no separate override. cli.md:101: agent-dir holds "settings, auth, models, resources". auth-storage.ts:86-87,131-132 writes and locks `auth.json` on OAuth refresh, so a read-only file breaks refresh. A **symlinked** auth.json is supported and shares one lock (auth-storage.ts:86 "#11655") |
| 13 | `pi auth check` / `pi auth login` exist (§7.2) | VERIFIED, with caveats | `pi auth --help` (1.7.0): `check` requires `--provider` or `--model`; `login <provider>` needs an interactive terminal (cli.md:309) |
| 14 | RPC `prompt` with `streamingBehavior` (§7.1) | VERIFIED | docs/rpc-commands.md:20-29; src/modes/rpc/rpc-mode.ts:409-435 |
| 15 | `prompt` to an idle (settled) child starts a run (§6.3) | VERIFIED | rpc-commands.md:40 (`disposition: "started"`) |
| 16 | `steer` does nothing useful on an idle child (§16, ladder branches on `run_state`) | VERIFIED, plus a race | agent-session.ts:2340-2366: steer always queues and returns `"queued"`, and no run starts. A steer sent just as the run settles stays in the queue for the **next** prompt |
| 17 | `abort` exists and waits for idle (§6.3) | VERIFIED | rpc-mode.ts:447-450; agent-session.ts:2616-2626 (`await this.waitForIdle()`). It can block for as long as a tool ignores the abort, so the 30 s action deadline is needed |
| 18 | `abort` keeps queued messages, so `clear_queue` must come first (§6.3, §16) | VERIFIED | rpc-commands.md:128 "abort continues queued messages"; agent-session.ts:2616-2626 does not clear queues |
| 19 | `clear_queue` returns the cleared text (§6.3 resume prompt) | VERIFIED | rpc-commands.md:107-126; agent-session.ts:2584-2592 |
| 20 | `agent_start`, `agent_settled`, `turn_end` events (§6.1) | VERIFIED | docs/json.md:54-58 |
| 21 | `agent_end` is not final; use `agent_settled` (§1 terms) | VERIFIED | json.md:47; rpc.md:69 |
| 22 | `agent_settled` reports aborted runs (§6.4) | VERIFIED | json.md:56 (`aborted` field) |
| 23 | `tool_execution_start`/`_end` for `open_tool` and progress (§6.1) | VERIFIED | json.md:105-107. Blocked or invalid calls still get `tool_execution_end` (extensions.md:369) |
| 24 | Retry and compaction are visible as spans (`open_span`, §6.1) | VERIFIED | json.md: `auto_retry_start`/`auto_retry_end`, `compaction_start`/`compaction_end`, `summarization_retry_*`; `agent_end.willRetry`. No events arrive during the retry delay, so a separate span limit is the right model |
| 25 | `get_session_stats` gives context-window usage (§6.5) | VERIFIED | rpc-commands.md:526-560 (`contextUsage.percent`) |
| 26 | `setAutoCompaction(false)` turns off auto-compaction **for the coordinator** (§6.5) | WRONG (side effect) | RpcClient.setAutoCompaction → `set_auto_compaction` (rpc-mode.ts:556-558) → `setAutoCompactionEnabled` (agent-session.ts:3419-3421) → `SettingsManager.setCompactionEnabled`, which writes **global** `compaction.enabled` to `<agentDir>/settings.json` (settings-manager.ts:853-860, 645-659). This turns compaction off for every pi that shares that agent dir: all threads, and the user's own interactive pi if `~/.pi/agent` is shared |
| 27 | With auto-compaction off, overflow is not auto-recovered | VERIFIED (PRD does not say this) | agent-session.ts:3121-3123: `_checkCompaction` returns early when it is disabled, and that covers overflow too. Rotating at 80 % is required, not optional |
| 28 | Dialog `extension_ui_request` blocks until the client answers; the client can cancel it (§7.1 auto-cancel) | VERIFIED | docs/rpc-extension-ui.md:7,188-194; rpc-mode.ts:97-136 (select/confirm/input honour `opts.timeout`), 239-256 (`editor` has **no** timeout), 772-783 (response handling) |
| 29 | Exit behaviour: stdin EOF or SIGTERM/SIGHUP cause an orderly shutdown; a second signal exits at once (§6.3) | VERIFIED | rpc.md:91-97; rpc-mode.ts:367-387 (each signal calls `killTrackedDetachedChildren()`), 732-745 |
| 30 | There is no RPC "exit" event; exit is only seen at the process level (§7.1) | VERIFIED | rpc-mode.ts has no exit record; rpc.md:89 |
| 31 | Stock `RpcClient` inherits the environment (§16) | VERIFIED | src/modes/rpc/rpc-client.ts:96 `env: { ...process.env, ...this.options.env }` |
| 32 | `RpcClient` has no exit event (§16) | VERIFIED | rpc-client.ts:107-112: exit only rejects pending requests; listeners are not told. It also exposes no pid and does not spawn detached (rpc-client.ts:94-98) |
| 33 | `RpcClient` stderr is unbounded (§16) | VERIFIED | rpc-client.ts:63,102-104 (`this.stderr += …`, also echoed to the parent's stderr) |
| 34 | `RpcClient` cannot answer dialogs (§16) | VERIFIED | rpc-client.ts: no `extension_ui_response` sender; handleLine (523-543) passes dialogs to listeners as "events" |
| 35 | `agent_before_settle` can request one continuation (the nudge, §6.4) | VERIFIED | extensions.md:663-695; agent-session.ts:2102-2124 |
| 36 | Aborted runs skip `agent_before_settle` (§6.4) | VERIFIED | extensions.md:336; agent-session.ts:2115 |
| 37 | The nudge must append a message; `continue: true` alone is rejected after an assistant message | VERIFIED (detail missing in PRD) | agent-session.ts:2116-2118, 1095-1101 ("requested continuation without runnable model context"); the documented example appends a `custom_message` (extensions.md:675-687) |
| 38 | Role tools return `terminate: true`, "so the run ends on them" (§6.4) | VERIFIED, but weaker than stated | extensions.md:2289; agent/src/agent-loop.ts:281,691: it only applies when **every** tool result in the batch is terminating. agent-loop.ts:302-305: queued steering still continues the run after a terminating batch |
| 39 | Tool registration from the package (§7.1) | VERIFIED | extensions.md:1582-1590 (`pi.registerTool`) |
| 40 | Prompt sections from the package (§7.1) | VERIFIED | extensions.md:636,657 (`before_agent_start` `systemPromptOptions.sections`); `promptSnippet`/`promptGuidelines` (2184-2188) |
| 41 | `tool_call` hook can clamp bash `timeout` and block calls (§7.1, L3) | VERIFIED | extensions.md:981-1004 (`event.input` is mutable, `{ command, timeout? }`; `{ block: true }`). bash has **no default timeout** (tools/bash.ts:41), so the hook must *set* a timeout when the model leaves it out, not only lower one |
| 42 | bash `spawnHook` strips `PP_*` (§7.1) | VERIFIED, with caveat | extensions.md:2429-2441; bash.ts:222-244,284. It is available only through `createBashTool(cwd, { spawnHook })`, so the package has to **override the built-in `bash`** (extensions.md:2358-2362). The tool also adds `PI_SESSION_FILE` and other variables before the hook runs |
| 43 | Abort stops the model's bash tool, so `abort_bash` is not needed (§16) | VERIFIED | bash.ts:150-152,168-172 (an abort signal kills the process tree); rpc-commands.md:511 (`abort_bash` only targets the RPC `bash` command) |
| 44 | "Each child is spawned as a group leader … cancel, done, failed and restart all kill the group. At startup, `projectd` reaps every recorded `pgid`" covers tool processes (§6.3, §13, §16 Blocker fix) | WRONG | bash.ts:130-141: every bash command is spawned with `detached: true` (setsid on Unix), so it runs in **its own** process group and session, not pi's. Killing pi's group does not reach it. pi kills these groups only from its own SIGTERM/SIGHUP handler and on dispose (rpc-mode.ts:372, 742; shell.ts:241-259). If pi is SIGKILLed, crashes or hangs, bash trees and their `&` children are orphaned, and `projectd` never learned their pgids |
| 45 | The test-only faux provider for the spike (§14) | VERIFIED | `packages/ai/src/providers/faux.ts`; extensions.md:1974,2084-2096 (`pi.registerProvider` with `streamSimple`) |
| 46 | Fd-token handoff: "the extension reads [the fd] once and closes" it (§7.2) | UNVERIFIABLE (not pi API) | Plain Node `fs` works. pi does not close inherited fds before spawning bash, so the close has to happen before the first tool call. The spike should test this |
| 47 | `SO_PEERCRED` peer check on both sockets (§7.2, §8.2) | UNVERIFIABLE (not pi; design) | Node `net` has no peer-credential API. macOS has no `SO_PEERCRED` (it uses `LOCAL_PEERCRED`/`LOCAL_PEERPID`). A native addon is needed |
| 48 | RSS and start time per child (§5, §14) | UNVERIFIABLE | Needs measurement in the spike |
| 49 | Readonly thread gets "web tools if configured" (§3.3) | WRONG under the launch argv | With `-ne`, user packages such as the installed `pi-web-access` do not load (resource-loader.ts:617-618). They must be passed as explicit `-e` paths |
| 50 | Code thread: "user MCP servers … only through an explicit opt-in list" (§7.2) | UNVERIFIABLE as specified | pi has no per-server CLI opt-in. `-e builtin:mcp` connects **every** configured server (global and, if trusted, project `.pi/mcp.json`). `--tools 'mcp__srv__*'` only limits which tools are declared, not which servers connect (cli.md:136-142). Per-server opt-in needs its own `mcp.json` inside the child's agent dir |
| 51 | Repo context files are "treated as fenced data" (§3.5) | WRONG for thread argv | Both thread rows omit `-nc`, so pi loads AGENTS.md/CLAUDE.md into the system prompt as context files (security.md:57), not fenced. Fencing needs `-nc` plus re-injection by the package, or rewriting `systemPromptOptions.contextFiles` in `before_agent_start` (extensions.md:640) |
| 52 | pi package name `pi-coding-agent` (O3) | VERIFIED (scoped) | package.json:2 `@earendil-works/pi-coding-agent`; bin `dist/bundle/cli.js` |
| 53 | v2 pi-durable is "experimental" with `defineExtension` (§5) | VERIFIED | packages/durable/README.md:3; durable/src/index.ts:34 |

**Totals (53 rows):**

- **VERIFIED: 44.** Several carry caveats that are raised as findings, notably #38, which holds but is weaker than the PRD states.
- **WRONG: 5.** Rows #12, #26, #44, #49 and #51.
- **UNVERIFIABLE: 4.** Rows #46, #47, #48 and #50.

## Findings

### F1. Blocker: bash tool processes are not in the child's process group

**Ref:** §6.3 process groups, §13 orphaned processes, §16 Blocker 4.

**Problem:** pi spawns every bash command with `detached: true` (bash.ts:130-141), so each one gets its own session and pgid. SIGTERM or SIGKILL to pi's group does not reach them. pi kills them only when it handles SIGTERM or SIGHUP itself, or on dispose (rpc-mode.ts:372,742). So these cases all orphan them, and the startup reap cannot find them because their pgids were never recorded:

- `kill -9` (which is in the spike);
- a crash;
- a wedged event loop;
- a `projectd` restart.

**Fix:**

1. Always send SIGTERM to the pi pid first, wait, and only then SIGKILL. pi's handler kills the tracked groups.
2. The package's bash override (it is needed anyway for `spawnHook`, F6) should use custom `BashOperations.exec`, or a command prefix, so that each shell's pid/pgid is registered with `projectd` over the agent socket before the command runs. Store those pgids in `thread_runs` and reap them too.
3. On Linux, also consider putting each child in a cgroup or under a subreaper.
4. Add "kill -9 pi during `sleep 3600 &`, then check for leftovers" to the spike.

### F2. Major: `setAutoCompaction(false)` changes global settings

**Ref:** §6.5.

**Problem:** `set_auto_compaction` persists `compaction.enabled` to `<agentDir>/settings.json` (settings-manager.ts:853-860). That turns compaction off for every pi that uses the same agent dir: all threads of the project, and the user's interactive pi if `~/.pi/agent` is shared.

**Fix:** never send `set_auto_compaction`. Give the coordinator its **own** agent dir whose `settings.json` has `"compaction": {"enabled": false}`, or cancel auto-compaction in the package with `session_before_compact` → `{cancel: true}` when the role is coordinator (extensions.md:399). Overflow recovery is then also off (agent-session.ts:3121-3123), so the 80 % rotation is mandatory, and an overflow error must map to "rotate now".

### F3. Major: the auth plan in §7.2 is not supported

**Problem:** auth is always `<agentDir>/auth.json` (config.ts:664-666). There is no separate path, and a read-only auth.json breaks OAuth refresh, which writes and locks the file (auth-storage.ts:108,131-189).

**Fix:** in each state-dir agent dir, **symlink** `auth.json` to `~/.pi/agent/auth.json`. pi locks the resolved file, so symlinked aliases share one lock (auth-storage.ts:86). This also answers the §15 refresh-race question. Also copy `models.json` if custom models are used. With pi 1.6.1, use `PI_CODING_AGENT_DIR` instead of `--agent-dir`, which was added in 1.7.0. Since the pin is 1.7.0, require ≥ 1.7.0.

Also fix the `pp init` wording: `pi auth check` needs `--provider` or `--model` (exit 0/1/2), and `pi auth login <provider>` needs a TTY.

### F4. Major: tools returning `terminate: true` do not guarantee the run ends

**Ref:** §6.4.

**Problem:** termination applies only if **every** result in the tool batch is terminating (agent-loop.ts:691). Parallel calls like `reply` + `thread_read` do not terminate the run. Queued steering also continues the run after a terminating batch (agent-loop.ts:302-305).

**Fix:**

- Keep the `projectd` check on `agent_settled` as the authority, as the PRD already does.
- Make the visible-action tools idempotent per event id, since the model may call them again after a non-terminating batch.
- Have the `tool_call` hook block other tools in the same batch as `report` or `reply`, or accept that the run continues.
- Never `steer` a coordinator, so that nothing is queued behind a terminating tool.

### F5. Major: repo context files are not fenced, and the code thread's MCP opt-in has no pi mechanism

**Ref:** §3.5, §7.2.

**Problem:**

- Both thread rows omit `-nc`, so AGENTS.md and CLAUDE.md go into the system prompt as trusted context (security.md:57). That contradicts "treated as fenced data".
- "MCP only through an explicit opt-in list" has no per-server CLI switch. `-e builtin:mcp` connects all configured servers, and `--tools 'mcp__x__*'` only filters what is declared.

**Fix:**

- Add `-nc` to every role. The package then reads the repo context files itself and injects them as a fenced `sections` entry, or it rewrites `systemPromptOptions.contextFiles` in `before_agent_start`.
- For MCP opt-in, write a per-run `mcp.json` with only the opted-in servers into the child's agent dir, pass `-e builtin:mcp`, and pass matching `mcp__srv__*` entries in `--tools`.

### F6. Minor: `spawnHook` requires overriding the built-in bash

**Problem:** `spawnHook` is an option of `createBashTool` (extensions.md:2429-2441), not a hook on the built-in tool. The package must register its own `bash` via `createBashTool(cwd, {spawnHook})`. That replaces the built-in without a warning, and renderers are inherited.

**Fix:** say so in §7.1, and make the invariant test check that the active `bash` comes from the package. Combine it with the pgid registration from F1. The env given to the hook already includes `PI_SESSION_*` variables (harmless, but note them).

### F7. Minor: the bash timeout has to be set, not only lowered

**Problem:** bash has no default timeout (bash.ts:41).

**Fix:** the `tool_call` hook must set `event.input.timeout = min(input.timeout ?? limit, limit)` (extensions.md:981).

### F8. Minor: the nudge must append a message

**Problem:** `agent_before_settle` returning only `continue: true` after an assistant message gets an `extension_error` and no continuation (agent-session.ts:2116-2118).

**Fix:** return `entries: [...event.entries, {type:"custom_message", …}]` with `continue: true`, as the docs example does (extensions.md:675-687).

### F9. Minor: steer races with settling

**Problem:** steer always queues (agent-session.ts:2361-2366). If the run settles between the watchdog read and the steer, the steer text leaks into the next prompt.

**Fix:** after any steer, watch for `agent_settled` with a non-empty `queue_update`. On settle, call `clear_queue` and fold the text into the next prompt. Alternatively, send the steer as `prompt` with `streamingBehavior:"steer"` and treat `disposition:"started"` as "the child was idle".

### F10. Minor: the `editor` dialog has no timeout

**Problem:** the `editor` dialog has no timeout path (rpc-mode.ts:239-256), so only the client can release it.

**Fix:** `RpcBackend`'s auto-cancel must also cover `editor` and any unknown dialog method. The PRD already says "every dialog", so add a test.

### F11. Minor: `-ne` drops web and other user packages from readonly threads

**Problem:** readonly threads lose "web tools if configured", for example the installed `pi-web-access`.

**Fix:** use a config map of explicit `-e` paths per thread type, and list each one's tool names in `--tools`.

### F12. Minor: `--no-mcp` is redundant with `-ne`

**Problem:** `-ne` already drops the built-in MCP and codemode extensions (cli.md:200-201). This is harmless.

**Fix:** keep `--no-mcp` as defence in depth, but correct §7.2's code-thread row, which implies MCP loads.

### F13. Major (design, not pi): no Node API for peer credentials

**Ref:** §7.2, §8.2.

**Problem:** Node has no API for Unix-socket peer credentials, and macOS has no `SO_PEERCRED`.

**Fix:** budget a small native addon (`SO_PEERCRED` on Linux, `LOCAL_PEERPID` on macOS), or drop the peer check on macOS and rely on the fd token. Add it to the spike.

### F14. Minor: package name

**Problem:** the package is `@earendil-works/pi-coding-agent` (bin `dist/bundle/cli.js`).

**Fix:** use the scoped name in O3 and spawn with `node <resolved>/dist/bundle/cli.js`, not the `~/.pi/agent/bin/pi` shell launcher, whose pid is not the node pid.

## Astra pi claims

I checked each claim against the v1.7.0 source.

| # | Claim | Status | Evidence |
|---|---|---|---|
| A1 | The bash tool spawns shells detached, so killing pi's process group does not kill running bash commands | VERIFIED | `packages/coding-agent/src/core/tools/bash.ts:130-141` (`detached: process.platform !== "win32"`, `trackDetachedChildPid`). pi kills them only from its own SIGTERM/SIGHUP handler or on dispose (`src/modes/rpc/rpc-mode.ts:372,742`; `src/utils/shell.ts:241-259`). Same as F1 |
| A2 | `terminate: true` only ends the run if every finalized result in the batch terminates | VERIFIED | `packages/agent/src/agent-loop.ts:691` (`finalizedCalls.every(... terminate === true)`), used at :281. Also, queued steering still continues the run (:302-305). Same as F4 |
| A3 | The context-file loader ignores project trust, so `-na` does not stop AGENTS.md; only `-nc` does | VERIFIED | `src/core/resource-loader.ts:686-692`: the only gate is `this.noContextFiles`; `loadProjectContextFiles({cwd, agentDir})` gets no trust input. Matches `docs/security.md:57`. Same as F5 |
| A4 | pi runs tool calls concurrently by default, so a single `open_tool` signal is not enough | VERIFIED | `docs/extensions.md:979` ("preflighted sequentially, then executed concurrently"), :1044 (`tool_execution_end` arrives in completion order), :2192 ("tool calls run in parallel by default"). `open_tool` must be a set keyed by `toolCallId`, with the per-tool limit applied to the oldest open call |
| A5 | RPC prompt preflight can fail before `agent_start` | VERIFIED; see below for what the client sees | `src/modes/rpc/rpc-mode.ts:409-435`; `src/core/agent-session.ts:2240-2275`, 1958-1970 |
| A6 | `--agent-dir` relocates auth.json, so a settings-only agent dir does not share `~/.pi/agent` auth | VERIFIED | `src/core/auth-storage.ts:349` (`AuthStorage.create(authPath = join(getAgentDir(), "auth.json"))`); `src/config.ts:664-666`. Same as F3. A symlinked auth.json works and shares the lock (`auth-storage.ts:86`) |

### What the client sees in A5

The prompt can fail before any run starts, for example:

- streaming without `streamingBehavior` (`agent-session.ts:2242-2245`);
- no model selected (:2257);
- no auth, or an OAuth refresh failure (:2261-2274);
- a throwing extension command;
- a failure in `_prepareRun`, which includes `before_agent_start` and the pre-prompt compaction check (:1962-1969).

In those cases the client gets exactly one `{"type":"response","command":"prompt","success":false,"error":…}` carrying the request id (`rpc-mode.ts:426-429`). No `agent_start` and no `agent_settled` follow.

When preflight succeeds, a later throw is swallowed by the RPC layer: `.catch` only answers when `!preflightSucceeded`. Such failures appear only in the event stream, for example as an assistant `message_end` with an error stop reason.

**Implication for projectd:** treat `success:false` as "run never started". Do not wait for `agent_settled` or start the start-window timer. Map the error text to a ladder action: an auth error goes to the operator, and "already processing" means the child state was out of sync.

# ADR 0001: spike M0 stage A results

Status: accepted (stage A). Stage B results are appended by their owning issues (plan §2.2).
Date: 2026-11-29. Issues: #3 (M0-1), #4 (M0-2), #5 (M0-3). Plan: `docs/plan.md` §2.

## Context

Stage A holds the 14 probes whose result can change the architecture (D54). It gates M2. The probes live in
`tools/probes/` (kept in the repo, rerun on every pi pin change). Raw results: `tools/probes/results/linux.json` and
`tools/probes/results/macos.json`. Every number below comes from those files (final full run on both OSes).

## Environment

| Item | Value |
|---|---|
| pi | `@earendil-works/pi-coding-agent` 1.7.0 from npm (exact pin), source tag `v1.7.0`, commit `fb0fe82` ("Release v1.7.0") |
| Other pins | `@earendil-works/pi-ai` 1.7.0, `typebox` 1.3.27 (pi's own version, D79), TypeScript 5.9.3 (typecheck only) |
| Linux (reference) | Debian GNU/Linux 12 (bookworm), kernel 7.0.14-linuxkit, arm64, Docker `node:22`, Node v22.23.5; pi installed from npm inside the container (`tools/probes/linux.sh`) |
| macOS | macOS 27.2 (Darwin 27.2.0), arm64, Node v26.12.1 |
| Model | The pp-faux provider only. No real model call and no real credential was used |
| Isolation | Every child had a temp `HOME` and agent dir, and the 03 §1.4 env allowlist. The harness itself ran with temp `XDG_*` dirs |

Harness: `src/lib/spawn.ts` spawns `node <pi_root>/dist/bundle/cli.js` with the 03 §1.2 argv (`--mode rpc --offline -ne
-e <pkg> -e <pp-faux> --no-mcp -nc -ns -na --agent-dir … --session-dir … --tools …`), `detached`, stdio
`[pipe, pipe, pipe, pipe]`. `src/lib/agentch.ts` plays projectd on fd 3. `ext/probe-pkg` is a minimal package
prototype: the D60 handshake, role tools that forward to the supervisor, the bash override with the D35 gate, the
D21 batch rule, the nudge and compaction cancel. `ext/pp-faux` is the D78 prototype.

## Results

| Probe | What | Linux | macOS | Verdict |
|---|---|---|---|---|
| S1 | Faux provider via test-only extension | pass 20/20 | pass 20/20 | Confirmed (D78) |
| S22 | Async factory blocks until `welcome`; `ready` follows | pass 20/20 | pass 20/20 | Confirmed (D60) |
| S15 | fd 3 is a socketpair usable as a duplex `net.Socket` | pass 3/3 (3000 frames) | pass 3/3 (3000 frames) | Confirmed (D5) |
| S5 | Prompt preflight failure classes | **fail** 5/25 | **fail** 5/25 | Fallback taken |
| S2 | `prompt`, `steer`, `clear_queue`, `abort`, nudge, `streamingBehavior` | pass 80/80 | pass 80/80 | Confirmed |
| S3 | Terminating batch | pass 120/120 | pass 120/120 | Confirmed (D21, D81) |
| S8 | Detached bash containment | pass 50/50 | pass 50/50 | Confirmed (D6, D38) |
| S8c | Register-before-run gate with a stalled supervisor | pass 10/10 | pass 10/10 | Confirmed (D35) |
| S8d | Gate exits on EOF or a wrong line | pass 40/40 | pass 40/40 | Confirmed |
| S15b | No socket at fd 3 in the override's shell | pass 10/10 | pass 10/10 | Confirmed (D5) |
| S9 | `kill -9` mid-tool, then `--session` resume | **fail**: no corruption 10/10, list 7/10 | **fail**: no corruption 10/10, list 6/10 | Fallback taken |
| S10 | Launch contract per role | pass 5/5 | pass 5/5 | Confirmed |
| S12 | Symlinked `auth.json`, 3 children, 5 forced OAuth expiries | pass 15/15 (stub provider) | pass 15/15 (stub provider) | Confirmed for the mechanism (D14); real-provider run is operator-run |
| S13 | Coordinator compaction cancel | pass 3/3 | pass 3/3 | Confirmed (D14) |

"Runs" count what each probe counts: S1 scripts (each run twice), S3 and S2 single runs over all cases, S8 runs over 5
variants, S8d runs over 2 shells × 2 inputs, S10 3 roles + 2 env modes, S12 child-rounds.

### Per-probe detail and measured numbers

**S1 (faux).** 20 scripts, each run twice on a fresh child: text, text with usage, thinking, tool calls, batches,
`report`, `bash`, `hang` + abort, `hang_after(3)` + abort, `malformed`, `error(429)` and `error(500)` (one pi
auto-retry, then success), `error(500)` twice (retries exhausted, last stop `error`), `error(400)` (not retried),
`slow`, usage on several steps, `length` stop, nudge then report. The event-type sequences were identical (ids and
times ignored, consecutive streaming updates collapsed, because pi-ai's faux core chunks text at random sizes).
Scripted usage and cost reached RPC `turn_end` and `get_session_stats` unchanged (e.g. input 1234, output 56, cache
7/8, cost 0.0421; two steps summed to cost 0.1758). Pi-side effect of `malformed()` (a stream that ends without
`done`/`error`): **pi never settles and RPC `abort` gets no answer; only a kill recovers the child**. That is
deterministic, so S1 passes, but `malformed()` is not "an event sequence pi rejects": it exercises the kill path.

**S22 (handshake).** `hello` arrives 264-319 ms after spawn. With `welcome` delayed 3 s and the `prompt` written at
t=0, the prompt response came 24-50 ms after `welcome`, `agent_start` and `ready` after `welcome`, 10/10.
`ready.active_tools` equalled `--tools` exactly. Variant (parent end closed before `welcome`): the child exited
4-6 ms (macOS) and 6-12 ms (Linux) later, 10/10. Observation: with the parent end open and no `welcome`, the
package's 5 s timeout throws, and pi exits 1 with "Failed to load extension" (03 §1.6 check 1 sees no `ready`).

**S15 (socketpair).** In the child, fd 3 is a socket (`fstat` isSocket; Linux `socket:[…]`). 1000 frames each way,
random sizes up to 1 MiB (max sent 1 048 161 bytes), 0 loss, 0 hash mismatch, 3/3. 3000 frames each way took
2.8-3.1 s (macOS) and 8.2-8.6 s (Linux container).

**S5 (preflight).** Outcome per kind (5/5 each, identical on both OSes):

| Kind | Expected | Observed |
|---|---|---|
| Unknown model, another provider available | `model`, `success:false` | **Started**: pi silently fell back to the available model (`pp-faux/faux-1`) |
| Unknown model, no provider available | `model` | `success:false` "No API key found for the selected model." → class `auth` |
| Empty `auth.json` | `auth` | `success:false`, same text → `auth` (pass) |
| Extension factory throws | `extension` | pi exits 1 at startup ("Failed to load extension"); no prompt possible |
| Extension handler (`before_agent_start`) throws | `extension` | Started; one `extension_error` record; the run continues |

Only the `auth` class is distinguishable by text. The design assumption "every preflight failure is a
`success:false` with a class" does not hold.

**S2 (RPC verbs).** 10/10 for each of 8 cases: a prompt to an idle child starts a run (twice in a row); a prompt
while streaming without `streamingBehavior` is refused ("Agent is already processing…"), with `steer` or
`followUp` it is `queued` and delivered before the next model call or after the run; `steer` arrives before the next
model call; `clear_queue` returns `{steering: ["S-CLR"], followUp: ["F-CLR"]}` and nothing cleared reaches the model;
`abort` during a hang settles with `aborted: true` in about 2 ms and `agent_before_settle` is skipped (no nudge); the
thread nudge (appended `custom_message`, `continue: true`) continues exactly once, also when the model ignores it;
the coordinator nudge fires for unacked delivered ids and the next turn acks them with `reply`.

**S3 (terminating batch).** 20/20 for each pattern. `[report, read]`, `[read, report]`, `[report, bash touch …]`:
one model call, the sibling blocked with `E_TERMINAL_BATCH`, one `run_label{terminal_reject}`, marker absent.
`[reply, no_reply_needed]`: both run, the run ends. Variants `[report, read{bad args}]` and `[report, nosuchtool]`:
pi rejects the sibling before the hook ("Validation failed…", "Tool nosuchtool not found"), so one more turn runs,
the report is accepted once, and the run ends at settle. The batch is read from the cached assistant `message_end`,
which is current when `tool_call` fires for any sibling.

**S8 (containment).** 10/10 per variant; time from the trigger to no process with the marker args:

| Variant | Linux p50 / max | macOS p50 / max | Shells alive after pi died, before the registry kill |
|---|---|---|---|
| `kill -9` pi during a foreground `sleep` | 344 / 358 ms | 407 / 421 ms | 10/10 |
| `kill -9` pi with a background `sleep &` | 350 / 362 ms | 403 / 410 ms | 10/10 |
| pi crash via `process.exit` (exit 70) | 380 / 391 ms | 436 / 458 ms | 0/10 (the package's `exit` hook killed them) |
| pi crash via `process.abort` (SIGABRT) | 408 / 420 ms | 465 / 504 ms | 10/10 |
| `killTree` SIGTERM path, TERM-ignoring `&` child + foreground `sleep` (grace 3 s) | 338 / 346 ms | 368 / 388 ms | n/a |

So the package's hooks cover only an orderly exit; after `kill -9` or a native crash the shell groups survive until
projectd's registry kill, which is why the registry (D6) is authoritative. An uncaught throw from an extension timer
makes pi exit 1. (`setsid`/double-fork escapees are not covered on macOS: the documented D4 gap; the Linux scope is
S8b, stage B.)

**S8c (gate, stalled supervisor).** The harness supervisor stops reading fd 3 at `shell_start` (what the child sees
from a SIGSTOPped projectd). With `gate_ack_timeout_ms` 2000 the package SIGKILLed the group, the tool failed with
"supervisor unavailable", the marker file was absent and the group gone, 10/10.

**S8d (gate).** `/bin/sh` and `/bin/bash` (dash and bash on Linux, the system shells on macOS): EOF and `xx\n` exit
125 with the marker absent, 10/10 each; `go\n` runs the command (control).

**S15b.** The shell's fds while the command runs (`ls -l /proc/$$/fd` on Linux, `lsof -p $$` on macOS): 0, 1, 2 only;
fd 3 is not open, 10/10.

**S9 (resume).** 10 kill points (start/after `bash`, mid/after `write`, mid-`bash sleep`, after the assistant message
naming the call, start/after `read`, after `turn_end`). Every session file parsed (0 bad lines) and every child
resumed with `--session` and ran to settle: no corruption 10/10 on both OSes. The completed-call list parsed from the
session file matched the RPC log 7/10 (Linux) and 6/10 (macOS); it is short by exactly one call whenever the kill
lands between a tool's `tool_execution_end` and the append of its tool result. pi 1.7.0 emits each event before it
persists the message (`agent-session.ts` `_handleAgentEvent`: `_emit` before `appendMessage`), so this lag is by
design. A call killed mid-execution keeps its `toolCall` with no tool result in the resumed session; pi adds none.

**S10 (launch contract).** Coordinator, readonly and code: active tools equal `--tools` exactly, no `mcp__*`, no
`bash`/`edit`/`write` outside `code`, `get_state` shows `pp-faux/faux-1`, `isStreaming:false` and the session under
the session dir, `get_commands` lists no `skill`/`prompt` entries, pid = pgid, and pi is projectd's direct child.
For `code`, `ready.tools` reports the package path for `bash` (S10b holds already). Bash env (`env`):
`HOME LOGNAME PATH PWD SHELL SHLVL TERM TMPDIR USER _` (macOS) and `HOME PATH PWD SHLVL TERM _` (Linux container); no
`PP_*`, `PI_*`, keys, tokens or `SSH_AUTH_SOCK` in either `auth_source` mode, also when `ANTHROPIC_API_KEY`,
`OPENAI_API_KEY`, `GITHUB_TOKEN`, `PP_LEAK_CANARY` and `SSH_AUTH_SOCK` were put into pi's own env. **Finding:** pi
sets `process.title = "pi"`, so `ps` shows `pi` as the command line on both OSes and the agent-dir path (run token)
is not visible: the 03 §1.1 orphan argv scan cannot work.

**S12 (auth).** Method: no real credentials (per the brief). pp-faux registers its provider with an `oauth` block
whose `refreshToken` calls a local stub token endpoint; the stub rotates refresh tokens strictly and rejects a reused
one, as real providers do, so a refresh race between children would show as an auth failure. The temp HOME's
`~/.pi/agent/auth.json` played the real file; each of 3 children had an agent-dir `auth.json` symlinked to it. 5
rounds: the file's `expires` was set to the past in place, then all 3 children prompted at once. Result on both OSes:
5 refreshes (exactly one per round), 0 rejected refreshes, 0 auth failures in 15 child-rounds, every provider call
carried a currently issued access token, the symlinks were intact, the target kept its inode and held the rotated
token. pi locks the resolved file (`auth-storage.ts`, #11655), so the children serialise on one lock and the others
read the refreshed token.

**S13 (compaction cancel).** Coordinator with `session_before_compact` → `{cancel: true}`, a 4000-token context window,
`reserveTokens` 1000: threshold compaction was attempted twice and cancelled (`compaction_blocked{threshold}`), the
overflow error then triggered one overflow compaction, also cancelled (`compaction_blocked{overflow}`); the
overflow error ("prompt is too long…") surfaced as the last assistant message; no compaction entry in the session;
the temp HOME's `settings.json` and the agent-dir `settings.json` were unchanged (hash), 3/3. **Finding:** pi calls
the hook only when `prepareCompaction` finds history older than `keepRecentTokens`; with a short history no hook
fires and the overflow error surfaces directly.

## Fallbacks taken and design-doc edits

| Probe | Fallback (plan §2.1) | Edit made in this PR |
|---|---|---|
| S5 | "Any non-started response = start failure, class `unknown`", plus the class map below | 01 T5: pi 1.7.0 yields only `auth` by text; an unknown model with another provider is caught at launch; a throwing factory exits pi at startup (T4); a throwing handler only emits `extension_error` (audited). 03 §1.6 check 5: `get_state` must show **exactly** the model-map `provider`/`id`; a mismatch is `launch_rejected(model)` |
| S9 | "Checkpoint from DB only (reports + operations)", narrowed: the completed-call list comes from projectd's own records | 01 §3.5: the resume prompt's completed-call list is built from projectd's RPC log (`rpc.tool_end` ids after the accepted checkpoint), not from the session file; the session file is used only for `--session` resume; a call killed mid-execution is named as interrupted |

Edits from findings of passing probes:

| Probe | Edit |
|---|---|
| S1 | 04 §8.2 and 06 §2.1: `malformed()` is "a stream that ends without `done`/`error`; the run never settles and `abort` does not answer; only a kill recovers it" |
| S10 | 03 §1.1: pi overwrites `process.title`, so the run token is not in `ps args`; an orphan from a crash between spawn and pid commit is taken down by the fd-3 EOF rule (S22 variant), and startup adds a best-effort check of `pi`-titled orphans via `PI_CODING_AGENT_DIR` (Linux `/proc/<pid>/environ`) |
| S13 | 03 §2.2: projectd also rotates on an assistant error stop that pi-ai's `isContextOverflow` matches, because the hook does not fire when there is no history to compact |

S5 class map for projectd (01 T5/T6), from the observed texts: `No API key found for the selected model` → `auth`
(T5 fault); `rpc.exit` during `launching` with "Failed to load extension" on stderr → T4 (`config`); `extension_error`
records → audit only; every other `success:false` → `unknown` (T6).

## Decisions confirmed or changed

| Decision | Result |
|---|---|
| D5 (inherited-fd agent channel, no token) | **Confirmed.** S15: libuv's `stdio[3]: "pipe"` is a socketpair on both OSes and carries 1 MiB frames without loss. S15b: fd 3 is not open in the bash override's shell. S22: closing the parent end takes the child down within 12 ms. The S15 fallback (path socket + token) is not needed |
| D6 (pgid registry, SIGTERM then SIGKILL, package kills its groups on EOF) | **Confirmed.** S8: 50/50 per OS, no survivor; the registry kill is required (shells survived pi's `kill -9`/SIGABRT 10/10 until it ran). D38's SIGTERM-first sequence handled a TERM-ignoring child via the SIGKILL step |
| D14 (per-child agent dir, `auth.json` symlink, no `setAutoCompaction`, coordinator cancels compaction) | **Confirmed** for the mechanism (S12 with a strict-rotation stub provider: 5 refreshes for 15 concurrent child-rounds, 0 failures; S13: threshold and overflow cancelled, settings untouched). The refresh broker fallback is not needed. A run against a real OAuth provider and the operator's real `auth.json` was not made in the spike: it can log the operator out if it goes wrong, so it stays an operator-run check (below) |
| D25 (single instance via SQLite `fcntl` lock) | **Unchanged, not probed in stage A.** Its probe S16 is stage B (M1-5) |
| D35 (register-before-run gate) | **Confirmed.** S8c 10/10 and S8d 40/40 per OS; the gate's fallback (non-detached bash) is not needed |

Also confirmed: D60 (S22), D78 (S1; scripted usage/cost reach `turn_end` and `get_session_stats` unchanged, and a
per-owner cursor symlinked into each agent dir continued the script across S9's respawns), D21/D81 (S3), D80
(`--offline` on every child: all probes ran with it, including S12's OAuth refresh), the 01 §3.5/§4 RPC assumptions
(S2).

## Operator-run check (not a gate)

S12 against a real OAuth provider: give each of 3 children an agent-dir `auth.json` symlinked to the real
`~/.pi/agent/auth.json`, back the file up first (mode 0600), force `expires` into the past 5 times, prompt the
children concurrently, then verify with `pi -p` that the login still works. The stub run above covers the race and
the in-place write; the real run covers only provider-specific refresh behaviour. If it fails, the fallback is the
refresh broker in projectd (M2).

## Risks recorded for later milestones

- Resume with a dangling `toolCall` (S9): pi does not add a tool result for a call killed mid-execution. Real
  providers that require every tool call to have a result may reject the resumed request. Check in S19 (M4-9) and in
  the M5 recovery tests; if a provider rejects it, the package appends a synthetic "interrupted" tool result before
  the resume prompt.
- `malformed()` streams wedge pi until a kill (S1): only the watchdog's kill path recovers such a child.
- An unknown model is silently replaced by another available one (S5): 03 §1.6 check 5 now guards it.

## Verdict

**Go.** All 14 stage-A probes have a recorded result on Linux and macOS. The two fails (S5, S9) have accepted
fallbacks whose design-doc edits are in this PR. No no-go condition holds: S1 passed (the mock-HTTP fallback is not
needed), S8d passed, S15 passed, S10 is exact. M2 may start once this ADR is merged.

## Stage B results (appended by the owning issues)

| Probe | Issue | Result | Verdict |
|---|---|---|---|
| S17 | #17 (M2-2) | `test/s17-identity.test.ts`: a `PP_BOOT_ID` change makes every recorded leader, group and shell `identity_mismatch`, `killTree` sends 0 signals and the child stays alive; a pid held by another process with another start time is never signalled; a stubbed table with the pgid reused between two polls (all members newer than `last_seen_at`, or another sid) sends 0 kills. Pass on macOS and Linux (CI ubuntu, Docker `node:22`). The real reuse loop needs pid_max ≤ 5000 and skips on default hosts | Pass; no fallback. Finding: macOS `ps` reports no sid, so D70 (c) cannot be shown there and leaderless groups are `stale` on macOS (03 §4.1) |
| S8b (L) | #18 (M2-3) | `test/s8b-linux-scope.test.ts`, 5 runs on CI ubuntu with a lingering user manager: the pid is the node pid (`systemd-run --scope` and `env -u` exec in place), fd 3 carries the fixture's hello, a `setsid` escapee outside every recorded group sits in `pp-<project>-<run8>.scope` and is gone after `killTree` (scope SIGKILL); reap confirmed | Pass 5/5; the `StartTransientUnit` fallback is not needed |
| S15c | #26 (M3-1) | Defined here: a test extension loaded after the package starts, from `session_start` (fd 3 open as the package's `net.Socket`), a `/bin/sh` probe via `pi.exec`, via `git -c alias.x='!sh probe' x` through `pi.exec`, and via `child_process.spawn` with default stdio; the probe tests fds 3-9 for open (`: >&N`) and socket (`[ -S /dev/fd/N ]`). Positive control: an explicit `stdio[3] = 3` mapping. `packages/projectd/test/agent-handshake.t2.test.ts` | Pass: 0 inheritors on all three routes; the control sees fd 3 as a socket. Node's CLOEXEC on inherited fds holds (03 §3.1); the residual (explicit forwarding) stays as documented |
| S15 (test) | #26 (M3-1) | `packages/projectd/test/agent-s15.t2.test.ts`: `AgentChannel` (projectd) ↔ `PackageChannel` (child) over `LocalChildHost`'s fd 3, 1000 frames each way up to the 1 MiB limit; then EOF from projectd exits the child | Pass; 0 loss |
| S22 (test) | #26 (M3-1) | `packages/projectd/test/agent-handshake.t2.test.ts` with the real package (test bundle) over pp-faux: prompt written at t=0, agent stream unread for 2.5 s; parent end closed after `hello`; no `welcome` at all | Pass: prompt response and `agent_start` after `welcome`, `ready.active_tools` = `--tools`; child gone well under 5 s after the close; without `welcome` pi exits 1 after the fixed 5 s |
| S4 | #19 (M2-4) | `packages/projectd/test/rpc-backend.t2.test.ts`: one pi 1.7.0 child (`code` tools, pi's built-in `bash`, default parallel execution), 10 runs of a faux batch `bash sleep 1` + `bash sleep 600`. Per run: while both run, `open_tools` (ChildSignals, keyed by `toolCallId`) holds both ids; at the sibling's `tool_execution_end` and 300 ms later it holds only the hung id, which is also the oldest open tool R2 reads; `abort` settles with `aborted: true` and empties it. "At the limit" is defined as "after the sibling ended": the per-tool limit itself is a fake-clock rung test (M5-2). Pass on macOS (local) and CI ubuntu | Pass 10/10; the sequential-execution fallback is not needed |
| S14 | #19 (M2-4) | Same file: 20 turns in one run (19 paced `read` tool steps + a final text), known faux usage per message. After every `turn_end` projectd calls `get_session_stats`; on the answer it compares with Σ `turn_end` usage applied so far. Result: at settle and after the run, Σ `turn_end` = `get_session_stats` exactly (tokens, cache, cost in micro-dollars). Mid-run the stats either equal Σ `turn_end` or lead it by exactly one turn: pi appends an assistant message at `message_end`, so stats include the in-flight turn whose tools still run before its `turn_end` (seen in some runs, 0 to 1 of 20 calls). Stats call latency p50 ≈ 1.5 ms, max < 4 ms (macOS); CI ubuntu p50 1.3-2.5 ms, with single calls up to 54 ms on a loaded runner. The "< 50 ms" criterion is therefore checked on the median of the 20 calls, with every call under 250 ms (#48). The "one real-model run" was not made: this task makes no real model calls (D82); it stays an operator-run check like S12 | Pass (exact at settle, ≤ one in-flight turn mid-run; p50 < 50 ms). Cap source: `turn_end` usage rows (01 §7), as designed; `get_session_stats` also counts compaction usage, which has no `turn_end` |
| S7 | #29 (M3-4) | `packages/projectd/test/bash.t2.test.ts`: a `code` thread with the real package, faux `bash sleep 3600` without a timeout, `bash_max_timeout_s` 4 (the clamp, set by the `tool_call` hook and again in the per-call `execute` wrapper); `tool_start` → `tool_end` measured | Pass 10/10 on macOS: 4010-4124 ms; the group is gone afterwards. The abort backstop (R2) is not needed as a fallback |
| S8, S8c, S15b (tests) | #29 (M3-4) | Same file, with projectd's `ShellRegistry` answering `shell_start` (`child_pgids` row before the ack). S8: `kill -9` pi with a foreground `sleep` (the shell survives pi until the registry's `killTree`), and with a `sleep &` whose shell exits first (leaderless: killed under the D70 proofs, (c-mac) on macOS, after tick polls); reap confirmed. S8c: projectd never answers `shell_start`, gate ack wait 1.5 s → tool error, marker absent, group gone. S15b: `ls -l /proc/$$/fd` (Linux) / `lsof -p $$` (macOS) lists no fd 3, and `true >&3` fails. Also: channel EOF → pi and its shells gone < 5 s | Pass. Finding: macOS `ps -A` prints `nobody` with uid -2, which failed the whole process-table parse, so D70 (c-mac) could never be shown on such a host; fixed in `os/proc.ts` (`proc-table.test.ts`) |
| S8d (test) | #29 (M3-4) | `packages/pi-package/test/gate.t2.test.ts`: the gate prefix in `/bin/sh` and `/bin/bash`, 10 runs each of EOF, `xx\n`, `go` without newline, `go now\n`; `go\n` as control | Pass: exit 125 and marker absent in every run; `go\n` runs the command |
| S21 | #28 (M3-3) | Defined here: `packages/projectd/test/hooks.t2.test.ts`, the real package over pp-faux. A coordinator sends `decision_request` with `recommended: "1"` (10 runs in one child), a `readonly` thread sends `report` with `deliverables.commands: "make"`. Per run: the raw `toolCall.arguments` in the session (what the stdout `message_end` carries), the `execute` params and the fd-3 `req` are compared, and the arrival of the stdout `message_end` vs the `req` is timed | Pass 10/10: `req.raw_args` equals the raw arguments, `req.args` holds the coerced ones (`1`, `["make"]`); the stdout `message_end` arrived first in 10/10 runs (macOS), but the streams are unordered, so the D81 fallback is kept: the package forwards `raw_args` for terminal tools only (D89) |
| S3 (test) | #28 (M3-3) | Same file, 5 runs per pattern: `[report, read]`, `[read, report]`, `[report, bash touch]` (code thread), `[reply, no_reply_needed]`, and both variants (`read{bad args}`; `nosuchtool` followed by a later `read`) | Pass: one model call, sibling blocked with `E_TERMINAL_BATCH` + one `run_label{terminal_reject}`, marker absent, report requested once; variants take one more turn and the later call is blocked after the accepted report (rule 2) |
| S2 (test) | #28 (M3-3) | Same file: the thread nudge (ignored, then answered with `report`) and the coordinator nudge over `run_start` with an operator event, a digest and its members, a non-terminal ack (`thread_send`) that acks all or leaves one member, and an empty dispatch | Pass: one nudge per unfinished run, none when every delivered id is acked or none was delivered; continuation counts as before. Finding: pi emits `agent_start` again for each continuation, so the per-run flag resets at `agent_settled` (D89) |
| S13 (test) | #28 (M3-3) | Same file, S13's script with pp-faux's `error(400, "prompt is too long: …")` as the overflow | Pass: `compaction_blocked{threshold}` and `{overflow}`, no compaction entry, both `settings.json` unchanged; the overflow error stop satisfies `isOverflowStop` (pi-ai `isContextOverflow`), which `projectd/src/agent/compaction.ts` maps to an immediate rotation for K5 (M3-7) |
| S15d | #33 (M3-8) | Defined here: `packages/projectd/test/s15d-other-uid.test.ts`, run by the nightly job `s15d` (`PP_S15D=1`, CI VMs with passwordless sudo). An `OperatorSocket` listens at `<base>/p1/op.sock` where `<base>` is world-searchable, so projectd's own 0700 dir is the only barrier; `sudo -u nobody` runs a connect prober (node, else python3). Positive control: with the dir at 0711 and the socket at 0666 the same prober connects as `nobody`; with projectd's modes it connects as our uid. Workflow-dispatch run 46279295715 on the M3-8 branch | Pass on ubuntu and macOS: `nobody` gets `EACCES`; the `/proc` peer-check fallback is not needed |
| S10b | #30 (M3-5) | `packages/projectd/test/launch-contract.t2.test.ts`: a `code` thread with the real package (test bundle) over pp-faux; `launchHandshake` runs checks 1-5 | Pass: one `bash` in `getAllTools()`, `sourceInfo.path` = the `-e` package path; pi's built-ins report `builtin:<name>` (no angle brackets) |
| S11 | #30 (M3-5) | Defined here: same file. A git repo with `AGENTS.md` (hostile text), `CLAUDE.md`, `.mcp.json` (a server that would touch a marker), `.pi/mcp.json`, `.pi/extensions/evil.js` (registers tool `evil`), `.pi/prompts/evil.md`, `.agents/skills/evil/SKILL.md` and `.pi/settings.json` (a package); the project root is replaced by a fresh `git worktree add` of it, which is the `code` thread's cwd; the repo context goes in through `welcome` | Pass 5/5 on macOS: no `extension_ui_request`, no MCP marker, no `evil` tool, `get_commands` only extension entries, the AGENTS.md marker once in the session and inside `<repo-context>`; pre-seeding trust is not needed |
| S10 (tests) | #30 (M3-5) | Same file, per role: the launch check passes with the test build's sources (pi, the package, pp-faux); coordinator tools = `read,grep,find` + its allowlist; a `defaultModel` pi cannot find → `launch_rejected(model)`; `bash -c env` with `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GITHUB_TOKEN`, `PP_LEAK_CANARY`, `SSH_AUTH_SOCK` in projectd's env, both `auth_source` modes. Release build: `s10-release.test.ts` (nightly `s10-release`, `PP_S10_RELEASE=1`) with the release package, no pp-faux, a local mock OpenAI-compatible provider via `models.json` | Pass (macOS local, release variant included): no canary in any bash env |
| S18 | #59 (M4-1) | Defined here (D99): `packages/projectd/test/s18.t2.test.ts`, nightly job `s18` (`PP_S18=1`); every T2 run takes a 20 s variant. macOS local, 30 min: a warm coordinator (one operator message every 10 s) and two `code` threads admitted by `ThreadScheduler` looping pp-faux runs with `bash` (7618 thread runs, about 3800 per child in one pi session each); 180 RSS samples; then 50 respawns. Result: 0 protocol errors, 0 leaked pgids, spawn → `agent_start` p95 944 ms (max 1309 ms); **RSS: total max 1188 MB, one child max 566 MB**. The 20 s variant (68 runs) peaks at 603 MB total, 209 MB per child, so RSS grows with a child's session length (pi keeps the whole session in memory; faux runs never reach compaction) | **Fail** (RSS over 750 MB total and 300 MB per child; latency and protocol pass). Superseded by D134 (#80): see the next row and "S18 memory investigation" |
| S18 (D134) | #80 | Same file, realistic profile (D134): `code` threads do 5 pp-faux runs with `bash`, end `done` and the next queued thread is admitted (`max_running` 2); warm coordinator, one operator message every 10 s. macOS local, `PP_S18=1`, 30 min: 4376 thread runs over 878 threads, 180 RSS samples, 880 timed spawns. Result: **RSS total max 582 MB, one child max 211 MB**; spawn → `agent_start` p95 697 ms (max 1059 ms); 0 protocol errors; 0 leaked pgids. A first full run (591 / 212 MB, p95 701 ms) failed only the pgid check: two macOS daemons had reused recorded pgids, so the check now compares the leader's start time | Pass (budgets 750 MB total, 300 MB per child, p95 < 3 s). Memory at a full real context moves to S18b (M8-3) |
| S18b (D227) | #139 (M8-3) | `packages/projectd/test/s18b.t2.test.ts`, opt-in `PP_S18B=1` (not in `pnpm check`). One long-lived `code` thread (pp-faux, 64k window, 2 KiB bash output per run, one pi session) and the warm coordinator (100k window, 3.5 KiB replies, one operator message every 10 s); pp-faux reports input tokens from the context (chars / 4). macOS local, 30 min, 180 RSS samples. Result: **one child max 286 MB** (thread; the coordinator 125 MB), total max 375 MB; 6899 thread runs in one session; **88 pi auto-compactions** of the thread; **2 coordinator rotations at 80 %** (K5, `end_cause` `k5_context`), 0 on overflow or pi's threshold; 0 coordinator failures; 0 protocol errors. The run's own checks passed; the M-INV after-each hook then threw `RangeError` on the 30 min trace (`Math.max(...)` over the exported records in `m-inv.ts`), fixed by a reduce | Pass (budget 300 MB per child; thread 286 MB leaves 5 % headroom, so a longer or larger-context thread is the next thing to watch). Memory grows with the session's text between compactions: a compaction does not release the heap at once |

### S18 memory investigation (#80)

Probe: `packages/projectd/test/s18-mem.t2.test.ts` (opt-in, `PP_S18_MEM=1`; the S18 production path plus the test extension `fixtures/memprobe-ext.ts`, which logs each child's memory after a full GC). macOS local, pp-faux. ps RSS on macOS leaves out compressed pages, so it swings by 30-50 MB between samples; `vmmap` physical footprint is 20-40 MB above it.

| Run | Thread runs (2 threads) | Peak total / per child (ps RSS) | Notes |
|---|---|---|---|
| idle (each child after its first turn) | 0 | 579 / 193 MB for the first ~30 s, then 407 / 136 | Startup transient of every new child. Bare pi 1.7.0 idle (no extension): 123 MB peak, 104 settled; with pp-faux only: 169 / 124; with our package + pp-faux + probe: 193 / 136. The package adds about 12 MB settled; pp-faux (test-only, TypeScript loaded through pi's loader) about 20 MB settled and 45 MB at peak |
| soak, 8 min (no forced GC) | 1342 | 564 / 194 | No growth above the startup peak up to about 670 runs (5400 entries) per child |
| fresh:5 (each thread 5 runs then `done`, 188 threads), 5 min | 928 | 581 / 205 | Flat; every peak is a child in its first 30 s |
| respawn:100 (stop → `ready` every 100 runs, pi resumes the session), 6 min | 1002 | 540 / 225 | Resumed child at 4000 entries: 178 MB at start, 196 MB after 100 runs |
| respawn:1200, 30 min | 4343 | **943 / 472** | First children: 200 → 257 MB over 1200 runs (0 → 9600 entries, 3.8 MB session). Resumed children (9600 entries): 193 → 429 MB in 900 runs (16 800 entries, 6.6 MB) |

Where the memory goes (memprobe after full GC, and `vmmap`):
- **Live JS heap is flat**: 53-56 MB at start, 62-64 MB at 16 800 session entries (6.6 MB session file). The session data costs about 0.6 KB of heap per entry; nothing in pi, the package or pp-faux accumulates.
- **The growth is V8 heap capacity**: the V8 regions (`App-Specific Tag 16`) grow from about 105 MB to 330 MB resident while `heapUsed` after GC stays near 60 MB; a full GC does not return it (`rss` before and after GC differ by under 10 MB). Native malloc stays 50-60 MB (allocated about 30 MB, fragmentation 20-30 MB); `external` 7-9 MB.
- **The driver is context size, not process age or run count**: per turn pi rebuilds the context from every entry, and the provider serializes all of it (here pi-ai's faux core also joins the whole prompt for its usage estimate; a real provider builds the whole request body). The transient allocation per turn is proportional to the session, and V8 sizes its heap to it. A respawn that resumes the session keeps the size: the resumed children grew faster (+236 MB in 900 runs) than the first ones (+57 MB in 1200 runs).
- **The faux soak is far outside any real context**: pp-faux reports 20 input tokens per call, so pi never compacts a thread; by 3800 runs a session is about 12 MB of text (millions of tokens), where a real thread compacts and the coordinator rotates (K5, M8) near its model's window (about 0.8 MB of text for 200k tokens, under 2500 entries of this shape, where a child measures about 200 MB).
- **Our code**: no leak found in the package (per-run state in `RunTracker`, `BatchState` and the nudge flag is replaced or reset each run; `ShellGroups` is pruned; listeners are installed once). In projectd, `LocalChildHost` never dropped a child's record (`owned`), a few hundred bytes per spawn for the daemon's life; it is now dropped on a confirmed reap (`child-host-contract.test.ts`, "bookkeeping"). It is not the S18 cause; S18 does not count projectd, whose heap stayed 25-30 MB and RSS 70-120 MB over 30 min.

Options put to the design arbiter; the ruling is D134 (option 1 for S18; option 2 becomes S18b in M8-3; no respawn threshold, no budget raise):
1. A realistic profile: threads do a few runs each and end (`fresh:5` above: 581 / 205 MB, within budget with about 170 MB total margin), the coordinator answers every 10 s (it stays 50-120 MB). Cost: the probe no longer covers long contexts; those are bounded by compaction and K5, which need their own test with realistic token counts.
2. Keep the 30 min soak, but have pp-faux report token usage that grows with the context so pi's thread auto-compaction fires (and K5 rotation once M8 lands). It measures the real bound; it needs a pp-faux compaction response and still cannot cover the coordinator before M8.
3. Respawn children at a run or entry threshold: only helps with a fresh session (compaction or a new thread); a resumed session keeps its size, so `respawn` alone does not hold 300 MB per child past about 12 000 entries.
4. Raise the budget: not needed for options 1 or 2; the per-child floor is the startup transient (about 195 MB for 30 s), so three children started together use 580 MB before any run.

## How to rerun

```
cd tools/probes
pnpm install --ignore-workspace --ignore-scripts   # pnpm 12 exits 1 over the skipped protobufjs build script; the packages are installed and the probes need no build
pnpm probes [--only S8,S9]                          # this OS → results/<os>.json
./linux.sh [--only S8,S9]                           # Linux in node:22 → results/linux.json
pnpm typecheck
```

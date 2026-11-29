> Probe evidence for D129 P1/P2, run against pi 1.7.0.
> Date: 2026-11-29.

# Chat-mode feasibility probe (pi 1.7.0, D129 P1/P2)

Source: `scratchpad/pi-mono/packages/coding-agent` (v1.7.0). Binary: `~/.pi/agent/bin/pi` (1.7.0).
Experiments: `scratchpad/chatprobe/` (extension `ext/chat-mode.ts`, expect scripts `runA.exp`/`runB.exp`,
outputs `A/`, `B/`, `C/`). Every run used a temp `HOME` and `PI_CODING_AGENT_DIR`/`--agent-dir`, `--offline`,
`--no-session`; no auth.json content, no real provider. The streaming run used the repo's `pp-faux` extension
(script `[{kind:"hang_after",n:2}]`), so no network call was possible.

Verdict: **feasible, all five questions yes**, with the caveats listed below.

## 1. Intercept typed lines before the model — YES

- API: `pi.on("input", (event, ctx) => InputEventResult)`, types at `src/core/extensions/types.ts:1200-1216`.
  `InputEvent { text, images?, source: "interactive"|"rpc"|"extension", streamingBehavior?: "steer"|"followUp" }`.
  Result `{action:"continue"} | {action:"transform", text, images?} | {action:"handled"}`.
- Runner: `src/core/extensions/runner.ts:1537` `emitInput`: transforms chain, `handled` short-circuits.
- Session: `AgentSession._preparePrompt` (`src/core/agent-session.ts:2216-2276`) calls `_runInputHandlers`
  (`:2126`) FIRST, before template/skill expansion, before streaming queueing, and before the model/auth
  validation. `handled` returns `undefined` → no run, no LLM call, nothing queued.
- Interactive path: editor `onSubmit` (`src/modes/interactive/interactive-mode.ts:3413`) → idle: main loop
  `session.prompt(userInput)` (`:1385`); streaming: `session.prompt(text, {streamingBehavior:"steer"})` (`:3596`);
  Alt+Enter: `followUp` (`:4773`). All three reach the `input` event.
- Evidence A (idle, no model configured): typed `hello world` → log `input source=interactive sb=undefined
  ... on=true`; extension returned `handled`; no error, no run. After `/pp off`, `second line` → `continue` →
  pi showed `Error: No API key found for the selected model` (it tried and failed at validation, no call).
- Evidence B (while a pp-faux turn streamed): `typed while streaming` → `input source=interactive sb=steer`,
  `handled`; `faux-calls.jsonl` shows exactly one provider call (the pre-mode `model line`), so nothing was
  steered or followed up into the model.
- `before_agent_start` exists too but runs only once a run starts; it is the wrong hook for this.
- Caveats (text that does NOT reach `input`): built-in slash commands handled in `onSubmit` (`/model`,
  `/compact`, `/login`, `/resume`, `/quit`, ...); `!cmd` / `!!cmd` local bash (`:3554`), which still runs even
  with `--no-tools`; extension commands (`/pp ...`) run via `_tryExecuteExtensionCommand` before `input`
  (`agent-session.ts:2185`), which is what we want for `/pp on|off`; input typed during compaction is queued
  (`queueCompactionMessage`) and reaches `input` only when the queue is flushed. `/skill:x` and `/template`
  text DOES reach `input` (before expansion), so the handler must decide what to do with slash text.
- A handled line is not echoed as a user message by pi: the extension must render the operator's line
  itself (the probe echoed it as a `pp-post` entry). Editor history still records it.

## 2. Persistent mode indicator — YES

- `ctx.ui.setStatus(key, text|undefined)` (`types.ts:186`) puts text in the footer status line; also
  `ctx.ui.setWidget` (`:208`, above/below editor), `setFooter` (`:221`), `setHeader`, `setTitle`,
  `setWorkingMessage`, and `setEditorComponent` (custom editor, `:304`).
- Evidence A: `PP CHAT MODE` rendered in the footer from `session_start`; `/pp off` cleared it.

## 3. Live display-only posts from a background timer — YES (P1 passes)

- `pi.appendEntry(customType, data)` (`types.ts:1804`, runtime `agent-session.ts:3577`) writes a `custom`
  session entry and emits `entry_appended`; interactive mode handles it (`interactive-mode.ts:3662`) via
  `addCustomEntryToChat` (`:4079`) + `ui.requestRender()`. Needs `pi.registerEntryRenderer(customType, fn)`
  (`types.ts:1778`), otherwise the entry is stored but not drawn. While streaming the component is spliced
  in ABOVE the streaming assistant message (`:4090-4095`).
- Model context: `sessionEntryToContextMessages` (`src/core/session-manager.ts:439-465`) returns `[]` for
  `type:"custom"`. Evidence B: the provider call carried only the user text; three ticks preceded it.
- Evidence: a `setInterval` in the extension (outside any handler) appended `tick n` every 1.5 s. A: ticks
  1-12 rendered live while idle. B: ticks 4-11 rendered live during the streaming turn (`streaming=true`),
  then ticks after `escape` abort rendered while idle again.
- Note: `session.sendMessage` / custom_message entries DO enter context (`session-manager.ts:453`); use
  `appendEntry` for display-only posts. Entries persist in the session file (use `--no-session` if unwanted).

## 4. Start with the mode on; dedicated `pp chat` window — YES

- `pi.registerFlag("pp-chat", {type:"boolean"})` + `pi.getFlag("pp-chat")` (`types.ts:1746-1762`); unknown CLI
  flags are kept in `parsed.unknownFlags` (`src/cli/args.ts:296-304`) and handed to extensions
  (`src/main.ts:832`). Evidence A: `pi -e chat-mode.ts --pp-chat` → `mode=true` at `session_start`, status
  shown before any input. An env var read by the extension (e.g. `PP_CHAT=1`) also works (plain
  `process.env`).
- No model / no auth: the TUI starts fine (Evidence A: empty temp agent dir, only a warning
  "No models available"). Model/auth checks happen only in `_preparePrompt` after `input`, so a fully
  handled chat mode never needs a model. Leaks (mode off, `/compact`, etc.) fail with "No API key", not a
  call. Recommended launch: `pi --agent-dir <temp, no auth.json> -e <pp ext> --pp-chat --no-tools
  --no-session --offline` (optionally `-ne` to drop the builtin `llama`/`mcp` extensions; explicit `-e` still
  loads). `--no-tools` does not block `!cmd` local bash; block it with a custom editor or accept it.
- Gotcha for automated tests: driving the TUI in a pty requires draining output continuously, otherwise
  pi blocks on stdout writes and timers stop (seen in the first expect run).

## 5. `pi install` loads only the `pi.extensions` manifest entries — YES (P2 passes)

- `collectPackageResources` (`src/core/package-manager.ts:2449-2500`): if the package.json `pi` object has
  any resource field (`hasManifestResourceFields`, `:733`), only `manifest[type]` entries are added for
  every type (types not listed load nothing); convention dirs (`extensions/`, `skills/`, `prompts/`,
  `themes/`) are scanned only when no resource field exists. npm (`:1533`), git (`:1547`) and local
  (`:1590`) sources all use this collector.
- Evidence C: package with `"pi":{"extensions":["./src/main.ts"]}` plus decoy `src/helper.ts`,
  `extensions/stray.ts` and `skills/sk/SKILL.md`; `pi install <path>` then `pi --mode rpc`: only
  `loaded src/main` logged; `get_commands` listed no `skill:sk`. Tested with a local path (offline);
  npm installs go through the same function.
- Side notes: a failed extension load is fatal at startup in RPC mode (seen with a broken decoy); `-e npm:x`
  without a version refreshes `@latest` on every load unless offline (`package-manager.ts:1515-1524`), so pin
  versions.

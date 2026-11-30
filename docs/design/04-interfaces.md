# Design 04: interfaces, wire protocols, CLI, config, errors, operations (normative)

Status: rev 3 design, 2026-11-29. Binding: `design/00-decisions.md` D1-D81 (D23 pending; Fable rulings folded in as rev 3.1, issue-hunt choices D60-D81 as rev 3.2), reconciled by
`design/05-reconciliation.md`. Owns theme L of `reviews/00-consolidated.md` (P52, P53, P55-P60, P66) and the watchdog part
of P23. State enums and event names are `01-runtime.md`'s; tables, operation identity and transactions are
`02-store.md`'s; launch contract, agent-channel transport, authorization matrix and `ChildHost` semantics are
`03-process-security.md`'s. This file adds signatures, schemas and formats only and redefines none of them. Eval
requirements come from `06-evals.md` §7 (R-E1..R-E13). "MUST" items are testable.

## 0. Conventions and glossary (P60)

- Wire names are `snake_case` everywhere (`source_event_id`, never `sourceEventId`). Times on the wire are UTC epoch ms
  (`*_at`); durations in config are strings `^\d+(ms|s|m|h|d)$`, sizes `^\d+(B|KiB|MiB|GiB)$`; money in config is USD (float), stored as micros.
- Ids: ULIDs (`events`, `messages`, `operations`, `decisions`, `thread_runs` = `run_id` = run token), thread ids `t<seq>`.
  The CLI accepts any unique prefix of ≥ 6 characters of a ULID, and `t<seq>` or `<seq>` for threads.

| Term | Means | Table / lifecycle |
|---|---|---|
| event | anything that prompts a child (inbox); kinds in 01 §5.4 | `events` (02 §1.1), `queued → delivered → acked`, `dead` after 5 attributable failed dispatches (D43, D61) |
| hint | projectd note about a thread, never delivered alone | an `events` row (`kind='hint'`) that is a `digest_members` member of the digest (D75) |
| digest | the one coordinator event batching hints | `events(kind='digest')` + `digest_members` |
| ticket | a thread's question to the coordinator (`ask_coordinator`) | `tickets`, obligation |
| timer | a `wake_me` | `timers`, obligation |
| card | a decision shown to the operator | `decisions`, `open → resolved \| cancelled` |
| report | a thread's run-end statement | `reports`; checkpoint = last accepted row |
| operator post | anything projectd or the coordinator shows the operator | `messages(dir='out')` (+ push `outbox`) |
| catch-up summary | operator-facing batch (not the digest) | `messages(kind='catch_up')` |
| run / child run | one pi prompt / one pi process | `dispatches` / `thread_runs` (01 §0, 02 header) |
| context compaction | pi shrinking a session | spans (`rpc.span_*`); never "memory compaction", which does not exist in v1 |

`messages.kind` values (02's CHECK copies them): inbound `chat | command`; outbound coordinator `outcome | info |
question | ack` (= `reply.kind`, R-E11), projectd `notice | catch_up | ack | card` (`card`: a card's creation or
reminder, with `decision_id`, D65). `author` tells the coordinator's `ack` from projectd's.

## 1. Role tools (P53)

### 1.1 Common contract

- Each tool is registered by the package with the TypeBox schema below and forwards `req{tool_call_id, m, args}` on the
  agent stream (§2). projectd re-validates `args` with the same schema (strict: `additionalProperties: false`) and,
  for terminal tools, against the raw `toolCall` from `message_end` (03 §2.4). Authorization is 03 §2.3 by the
  stream's bound `(role, thread_type)`; a call outside the matrix → `E_NOT_ALLOWED`.
- Result frame `r` = the tool's result object plus `replayed: boolean` (02 §2 identical repeat). Error frame
  `e = {code, message, retryable, details?}` (§7.1); the package turns it into a pi tool error whose text is
  `"<code>: <message>"` so the model can correct itself.
- The per-role allowlist is one table, `ROLE_TOOLS` in `@pp/protocol` (from 03 §2.3); projectd builds `--tools` and
  `welcome.tool_names` from it. The package registers exactly the `welcome.tool_names`; a name outside its role's
  column fails the extension load (03 §1.6 check 1, `launch_rejected`). A result that fails its schema in the package
  reaches the model as `E_INTERNAL` and does not touch the unacked set.
- Calls are accepted only while the child's `run_state = streaming` for the current `run_gen`, and not after an
  accepted terminal tool (`E_STALE_RUN`, 01 §3.4). Read tools write no `operations` row and are not identity-bound.
- `event_ids` (acks) are accepted on `reply decision_request no_reply_needed thread_start thread_send
  thread_restart thread_cancel` only, for ids delivered in this dispatch (`E_NOT_DELIVERED`, 01 §4). An
  `origin=operator` id is acked **only** by `reply` or `decision_request`; any other tool whose `event_ids` lists one
  is rejected whole with `E_NEEDS_REPLY` and acks nothing (D17, Fable FB1).
- Every ack-taking tool's result carries `unacked: string[]`, the ids delivered in this run and still unacked; with
  the `run_start{delivered}` frame (§2) this drives the package nudge (03 §2.2).
- Terminal tools return `terminate: true`, must be alone in their batch (coordinator terminals may share one; D21).
  Watchdog: every role tool is exempt from the per-tool rung (01 §3.1, D81).
- Limits a schema cannot express (byte lengths: `report.summary` ≤ 1024 bytes) are checked by the handler before the
  transaction (`E_TOO_LARGE`); a store constraint error is `E_INTERNAL` (02 §1.4, D81).

### 1.2 Tool table (23 tools)

C = coordinator, R = thread `readonly`, K = thread `code`. Identity fields are 02 §2's; "txn" names a row of 02 §7.1.

| Tool | Roles | Term. | Identity fields | Txn (02 §7.1) | Tool-specific errors |
|---|---|---|---|---|---|
| `reply` | C | yes | all args | `reply` | `E_NOT_DELIVERED`, `E_TOO_LARGE`, `E_UNSETTLED`, `E_SCHEMA` (a bad `outcomes` mark) |
| `no_reply_needed` | C | yes | none (one per scope) | DB tool call | `E_NEEDS_REPLY`, `E_NOT_DELIVERED`, `E_UNSETTLED` |
| `decision_request` | C | yes | `question` | Card created (+ T22/T23 obligation when `thread_id` is set; ticket link, D65) | `E_NOT_FOUND` (thread), `E_STATE` (terminal thread), `E_SCHEMA` (option bounds), `E_NO_TICKET` (`ticket_id` not an open ticket of that thread), `E_NOT_DELIVERED` |
| `decision_close` | C | no | `decision_id` | T-decision | `E_NOT_ALLOWED` (projectd card), `E_INVALID_SOURCE`, `E_STATE` (not open) |
| `thread_start` | C | no | normalised `title` | `thread_start` (DB; the worktree is created by projectd afterwards, D68) | `E_NEEDS_REPLY`, `E_OVER_LIMIT` (`starts_per_24h`), `E_NOT_ALLOWED` (model), `E_STATE` (`follows` not `done`/`failed`) |
| `thread_send` | C | no | all args | DB tool call + T-satisfy | `E_NEEDS_REPLY`, `E_STATE` (D11, T28), `E_OVER_LIMIT` (T29), `E_NO_TICKET` |
| `thread_read` | C | no | — (read) | — | `E_NOT_FOUND` |
| `thread_list` | C | no | — (read) | — | — |
| `thread_restart` | C | no | `thread_id` | DB tool call (T17 / T25 card) | `E_NEEDS_REPLY`, `E_STATE` |
| `thread_cancel` | C | no | `thread_id` | DB tool call + `stop_run` step 1 + Snapshot | `E_NEEDS_REPLY`, `E_STATE` (terminal) |
| `thread_close` | C | no | `thread_id` | DB tool call + Snapshot / remove worktree | `E_STATE` (not terminal or child running) |
| `memory_get` | C R K | no | — (read) | — | — |
| `memory_set` | C | no | `key`, `expected_revision` | DB tool call | `E_RESERVED`, `E_SECRET`, `E_CAP`, `E_STALE_REVISION`, `E_INVALID_SOURCE` |
| `memory_delete` | C | no | `key`, `expected_revision` | DB tool call | `E_RESERVED`, `E_STALE_REVISION`, `E_NOT_FOUND` |
| `files_list` | C R K | no | — (read) | — | `E_PATH` |
| `files_read` | C R K | no | — (read) | — | `E_PATH`, `E_NOT_FOUND`, `E_TOO_LARGE` (`offset` past the end, D103) |
| `files_put` | R K | no | `path` + content sha256 | `files_put` | `E_PATH`, `E_TOO_LARGE` (> 512 KiB decoded, D104), `E_CAP` (`files.quota_bytes` per thread dir) |
| `wake_me` | C R K | no | `target` or `"none"` (an open timer with that target is re-armed, D76) | DB tool call | `E_SCHEMA` (> 24 h) |
| `checklist_set` | C R K | no | all args | DB tool call | `E_CAP` |
| `report` | R K | yes | none (one per scope) | T-report (outcome at T-run-end) | `E_NO_OBLIGATION`, `E_TOO_LARGE` |
| `ask_coordinator` | R K | no | `question` | DB tool call (ticket; digest flush) | — |
| `propose_fact` | R K | no | all args | DB tool call (`proposals`) | `E_RESERVED`, `E_SECRET`, `E_CAP` |
| `web_fetch` | R | no | — (read; executed by projectd, 03 §2.3, D58) | — | `E_FETCH` (network, status, timeout, redirects, content type, refused address; D109-D111), `E_SCHEMA` (scheme, credentials); an oversize page is cut and marked `truncated`, never `E_TOO_LARGE` (D109) |

Common errors for every tool: `E_SCHEMA`, `E_NOT_ALLOWED`, `E_STALE_RUN`, `E_CONFLICT`, `E_UNCERTAIN`, `E_STORE`,
`E_UNAVAILABLE` (package side). `thread_close` (01 T27, D47) is in 03 §2.3's coordinator row. `react` and
`thread_retitle` are cut (D47, Fable FB21); `web_fetch` is added for `readonly` threads (D58).

### 1.3 Schemas (TypeBox; `T` = `Type` from `typebox` 1.3.27, pi's exact version, D79; `Str(n)` = `T.String({minLength:1, maxLength:n})`)

```ts
const Ids = T.Array(T.String({ pattern: "^[0-9A-HJKMNP-TV-Z]{26}$" }), { minItems: 1, maxItems: 50 });
const Tid = T.String({ pattern: "^t[0-9]+$" });
const Title = T.String({ minLength: 3, maxLength: 60 });           // 3-6 words is guidance; length is code
// ---- coordinator visible actions (terminal) ----
// every ack-taking result below also carries unacked: string[] (§1.1)
reply            { event_ids: Ids, text: Str(4000), kind: Union("outcome","info","question","ack"),
                   refs?: { thread_ids?: Tid[], decision_ids?: string[] },
                   outcomes?: { item: Int(1..10), state: "done"|"not_done"|"dropped"|"open", note?: Str(300) }[1..10]  /* D273 */ }
                                                                                       → { message_id, unacked }
no_reply_needed  { event_ids: Ids, reason: Str(200) }  /* no origin=operator ids */    → { acked: string[], unacked }
decision_request { event_ids: Ids, question: Str(500), options: Str(120)[2..4], recommended: Int(0..3),
                   reason: Str(200), thread_id?: Tid /* set: blocks that thread; absent: blocks nothing (D10) */,
                   ticket_id?: string /* links that ticket; with thread_id alone, every open ticket (D65) */ }
                                                                                       → { decision_id, unacked }
// ---- coordinator, non-terminal ----
decision_close   { decision_id, option: Int(0..3), operator_message_id }               → { decision_id, status: "resolved" }
// thread_* event_ids: thread/projectd/timer ids only; an origin=operator id → E_NEEDS_REPLY (§1.1)
thread_start     { event_ids?: Ids, title: Title, type: Union("readonly","code"), brief: Str(8000),
                   model?: string, follows?: Tid, base?: Str(200),
                   outcomes?: Str(300)[1..10] /* the operator's stated outcomes, in their words: the request's items (D273) */ }
                   → { thread_id, state: "queued", unacked, workspace: { kind: "worktree"|"shared"|"none",
                       status: "creating"|"active" /* worktree: created by projectd after the call, D68 */, branch?,
                       base_sha?, base_dirty: boolean, dirty_count: number, includes_uncommitted: false } }  // D27
thread_send      { thread_id: Tid, text: Str(8000), ticket_id?: string, event_ids?: Ids } → { event_id, thread_state, unacked }
thread_read      { thread_id: Tid, reports?: Int(0..10) /* 3 */, include_brief?: boolean }
                   → { thread: ThreadView, reports: ReportView[], obligations: ObligationView[], workspace: WorkspaceView,
                       brief? /* include_brief, D117 */ }
thread_list      { states?: ThreadState[], limit?: Int(1..100) /* 30 */ }              → { threads: ThreadView[] }
thread_restart   { thread_id: Tid, reason: Str(300), event_ids?: Ids }                → { thread_id, state, decision_id?, unacked }
thread_cancel    { thread_id: Tid, reason: Str(300), event_ids?: Ids }                → { thread_id, state: "cancelled", unacked }
thread_close     { thread_id: Tid }                                                    → { thread_id, state: "closed", branch? }
memory_set       { key: KeyPat, value: Str(300), source_id: string, expected_revision: Int(≥0) /* 0 = new */,
                   expires_at?: number }                                               → { key, revision }
memory_delete    { key: KeyPat, expected_revision: Int(≥1), source_id: string }       → { key, deleted: true }
// ---- shared ----
memory_get       { keys?: KeyPat[≤50], prefix?: Str(64) }  → { rows: { key, value, provenance, revision, expires_at? }[] }
files_list       { thread_id?: Tid /* default own; coordinator: any */, prefix?: Str(200) }
                   → { files: { path, size, sha256, mtime }[], truncated? }           // ≤ 500 entries, D103
files_read       { path: RelPath, offset?: Int(≥0), max_bytes?: Int(1..262144) /* 65536 */ }
                   → { path, content /* inside <file-content>, D103 */, encoding: "utf8"|"base64", eof: boolean, size,
                       next_offset? /* when not eof */ }
files_put        { path: RelPath, content: Str(524288), encoding?: Union("utf8","base64") }  → { path, size, sha256 }
wake_me          { in_minutes: Int(1..1440), target?: Str(120), reason: Str(200) }
                   → { timer_id, fire_at, floored: boolean /* raised to the per-thread backoff floor, 01 P46 */,
                       replaced: boolean /* an open timer with this target was re-armed, D76 */ }
checklist_set    { items: { text: Str(200), done: boolean }[≤30] }                     → { revision }
// ---- thread ----
report           { kind: Union("waiting","done","failed","checkpoint"), summary: Str(1024) /* ≤ 1024 bytes: handler, E_TOO_LARGE */, next?: Str(500),
                   deliverables?: { files?: RelPath[], commands?: Str(200)[≤20] } }
                   → { report_id, accepted: true }                                      // head_sha recorded by projectd
ask_coordinator  { question: Str(1000), options?: Str(120)[2..4], context?: Str(2000) } → { ticket_id }
propose_fact     { key: KeyPat, value: Str(300), evidence: Str(500) }                  → { proposal_id }
// ---- thread readonly (D58) ----
web_fetch        { url: Str(2000) /* http(s) only */, max_bytes?: Int(1..262144) /* 262144 */ }
                   → { url, final_url, status, content_type, content /* inside <fetched-content>, 03 §2.3 */, truncated }
```

**Views** (in `@pp/protocol` with the tool schemas; the socket results of §3 and the `--json` output of §5 use them):

```ts
ThreadView     { thread_id: Tid, seq, title, type, state: ThreadState, state_cause?, state_since, parent_thread_id?,
                 active_ms, deadline_ms, restarts_used, extensions, cap_raises, cost_usd, created_at, terminal_at? }
ReportView     { report_id, kind, summary, next?, head_sha?, created_at }
ObligationView { kind: "ticket"|"timer"|"decision", id, status, question?, fire_at?, decision_id?, created_at }
WorkspaceView  { kind: "worktree"|"shared"|"none", status, branch?, base_sha?, base_dirty, head_sha?, snapshot_sha?,
                 pushed_sha?, snapshot_skipped?: { files, bytes } }
MessageView    { message_id, dir: "in"|"out", author: "operator"|"coordinator"|"projectd", kind, text, created_at,
                 seen_at?, event_id? /* inbound: its event */, decision_id?,
                 acks: string[] /* event ids this post acked, via events.ack_op_id = its op */,
                 in_reply_to_message_ids: string[] /* the operator messages of those events */ }
DecisionView   { decision_id, thread_id?, origin, question, options /* ≤ 5: a T18 card adds cancel, D119 */, recommended, reason, status, answer?,
                 resolved_by?, ticket_ids: string[], created_at }
StatusView     { project_id, mode: { coord_mode, capped, safe, fault_class? }, coordinator: CoordState, coordinator_model? /* D272 */, threads: { [state]: number },
                 open_cards, unseen, cost_24h_usd, reserve_24h_usd, push_failing, uncertain_ops, unkillable_runs,
                 instructions_unconfirmed?, open_requests?: { event_id, said, since, blocked_card?, items: { n, text, state, note? }[] }[] /* D273 */ }
```

`KeyPat = ^[a-z0-9][a-z0-9_./-]{0,63}$`. `RelPath` is relative, NFC, no `..`, no leading `/`, ≤ 200 chars; it resolves
under `files/<thread-id>/` (writes: own dir only; reads: own dir, coordinator any) after `realpath` (`E_PATH`
otherwise). The `RelPath` schema pattern rejects absolute paths and empty, `.` and `..` segments without look-around (so
every provider's JSON-Schema dialect accepts it); NFC and `realpath` are handler checks. A thread's path is relative to
its own dir; the coordinator, which has none, names a file `t<n>/<path>` (D103). `files_read` content is fenced with
provenance (`<file-content thread=… path=…>`, untrusted-data label, PRD F6); `files_put` details are D104. Summary: 1 KiB is the code limit, "five lines" is guidance (P66). `thread_start.model` must be in
`models.allowed.<type>`; the type default is applied when absent, an override is audited (P66). Coordinator built-ins
`read/grep/find` are rooted at the project root (cwd; 03 §1.2), no `ls` (03 is final).

## 2. Agent-channel protocol (D5, D24, P52)

- **Framing** (03 §3.2, restated, binding): 4-byte big-endian length `n`, 1 ≤ n ≤ 1 MiB, then `n` bytes UTF-8 JSON.
  Transport-independent: no fd numbers, ancillary data, socket options or EOF-as-identity. Oversize or invalid JSON
  → the receiver closes the stream; projectd then kills the child (03 §3.1).
- **Body:** `{v: 1, id: u32, t: "req"|"res"|"evt", m?: string, p?: object}`; responses `{v, id, t: "res", ok: true,
  r}` or `{v, id, t: "res", ok: false, e: {code, message, retryable, details?}}`. `id` is per sender, monotonic; a
  `res` echoes the `req` id. `v` is the protocol **major**; frames with another `v` → close.
- **Handshake (three frames, D60; this section is canonical, 03 §3.2 lists the frames).**
  1. The package factory installs its EOF handler, then sends `evt hello{proto: "1.0", pkg_version, pi_version,
     build: "release"|"test"}` (versions only; no tool is registered yet, and `getActiveTools` throws while the
     factory runs).
  2. projectd checks it (03 §1.6 check 2: major mismatch, `pkg_version` or `pi_version` mismatch, or `build` ≠
     projectd's build → `launch_rejected`, 01 T4) and replies `evt welcome{proto, role, thread_type, run_id, run_gen,
     limits, sections: {role_prompt, project_instructions, project_memory, repo_context, capabilities?}, tool_names}`. The package
     waits 5 s for it (fixed; 03 §2).
  3. The package registers the tools in `tool_names` and, from its `session_start` handler, sends `evt ready{
     active_tools, tools: [{name, source}]}` (03 §1.6 checks 3-4). Only a valid `ready` lets projectd dispatch
     (01 T3/K2).

  `welcome.limits` keys (from §6, so tests can shorten them): `req_timeout_ms` (30 000), `req_timeout_ms_by_method`
  (`{web_fetch: web_fetch.timeout + 10 s}`), `gate_ack_timeout_ms` (`bash.gate_ack_timeout`), and `bash_max_timeout_s` (`bash.max_timeout`; bash has no default timeout, D278, 03 §2.1), `shell_kill_grace_ms` (2 000), `log_max_per_run` (64), `log_max_bytes` (4096),
  `repo_context_max_bytes` (`threads.repo_context_max`), `summary_max_bytes` (1024). Minor versions are additive
  (unknown fields ignored, unknown `evt` ignored with a log line).

| Frame | Dir | t | Payload | Reply / rule |
|---|---|---|---|---|
| `hello`, `welcome`, `ready` | c→p, p→c, c→p | evt | above | once each, in this order |
| `run_start` | p→c | evt | `{run_gen, delivered: [{event_id, origin}]}` | coordinator only, before every stdin prompt write (01 §4): projectd writes the prompt only after the transport accepted the frame (`promptCoordinator`); the package tracks unacked ids from it and the `unacked` results |
| role tool `m=<tool>` | c→p | req | `{tool_call_id, args, raw_args?}` (`raw_args` from the cached `message_end`, S21 fallback; terminal tools only, D89) | `res` with §1 result; package timeout `welcome.limits.req_timeout_ms` (30 s; `web_fetch` 40 s) → `E_UNAVAILABLE` (retryable; identity makes the retry safe) |
| `shell_start` | c→p | req | `{tool_call_id, pgid, timeout_s?}` (`timeout_s`: the model's explicit timeout, already clamped to `bash.max_timeout`; its presence disarms the stuck detector for the call, D278) | `res ok` after the `child_pgids` commit; `E_STATE` while the run's `pending_action` is set (D70); none within `bash.gate_ack_timeout` (10 s) → the package SIGKILLs the group (03 §2.1, D35) |
| `shell_exit` | c→p | evt | `{pgid, code, signal?}` | no reply; row ends only on `ESRCH` (02 §3) |
| `shell_output` | c→p | evt | `{pgid, bytes}` | cumulative stdout+stderr bytes of the shell, sent at most every 15 s and only when changed (D278); no reply |
| `shell_stop` | p→c | evt | `{pgid, reason: "stuck", quiet_s?}` | the stuck detector fired (01 §3.3, D278): the package TERMs the group, 2 s, KILLs it, and fails the `bash` call with the stuck message; a frame for a group with no running call is ignored |
| `compaction_blocked` | c→p | evt | `{reason}` | 01 K5 |
| `run_label` | c→p | evt | `{kind: "nudge_fired"\|"terminal_reject"\|"fetch_to_shell", tool_call_id?, command_hash?, host?}` (`command_hash`, `host`: `fetch_to_shell` only) | audit (R-E11); the first `fetch_to_shell` of a thread also posts to the operator (D74); `host` is child text, so projectd posts it only if it is a plain host name, else "an unknown host" |
| `log` | c→p | evt | `{level, msg, attrs}` | ≤ 64 per run_gen, ≤ 4 KiB each; excess dropped with one count line |

Errors: a `req` with an unknown `m` → `E_UNKNOWN_METHOD`; a `req` from a stale run → `E_STALE_RUN`; projectd in
`safe` mode → `E_STORE` (02 §4). EOF on the child side fails in-flight tools with `E_UNAVAILABLE`, and the package
SIGKILLs its shell groups and exits within 5 s (03 §2.1, Fable FB5). There is no ping/pong in v1 (local EOF is
authoritative; a remote host would add partition handling, D24).

## 3. Operator-socket protocol (P52, D26, D31, D32 reversed, R-E8)

- **Transport:** the Unix socket of 02 §6.1 / 03 §3.3, same framing and body as §2 (one codec). It carries no fds,
  credentials or path-dependent semantics, so `ssh -L local.sock:remote op.sock` works unchanged (D23). Every path
  in a response is a server-side path, labelled `server_path`.
- **Handshake:** client `req hello{proto: "1.0", client: "pp/<ver>" (the operator pi extension sends `pp-pi/<ver>`, D129), pid}` →
  `res {proto, project_id, root, pkg_version, pi_version, build, server_time, caps: string[]}`. projectd runs the
  ancestry check (03 §3.3) on `pid` once per connection; a pid that does not exist on this host is rejected
  `E_ANCESTRY` and the connection closes (D41 deferred, Fable FB23). A pid inside a live child keeps the connection,
  but every method gated "ancestry" below answers `E_ANCESTRY` (D90). Any request before `hello`, or a major
  mismatch, is `E_PROTO` and closes the connection. There is no TTY claim and no test token (D32 reversed): release and test builds expose the same API.
- **Requests** are `req` frames; one connection may pipeline. Streaming methods (`attach.open`, `logs.tail`,
  `trace.export`) send `evt` frames tagged with the request id in `p.req`, ended by the `res`. `replies.pull` with
  `wait_ms` is a long poll: it holds its `res` until a post arrives, `wait_ms` passes or the connection ends, and
  streams nothing. The dispatch table (`projectd/src/opsock`) holds each method's params schema (`E_SCHEMA`), gate
  and handler; milestones add their methods to it.

| Method | Params | Result | Gate |
|---|---|---|---|
| `status` | `{}` | `StatusView` (§1.3): project mode/state, coordinator state, threads by state, open cards, unseen count, cost 24 h, faults, failing push, `uncertain` ops, unkillable runs, an unconfirmed `instructions.md` change (D204) | — |
| `message.send` | `{text ≤ 8000, client_msg_id}` | `{message_id, event_id, duplicate}`; stored as `messages(channel='cli', external_id=client_msg_id)` (02 §1.1 dedupe) | ancestry |
| `replies.pull` | `{cursor?, limit? ≤ 200 (100), wait_ms? ≤ 25000 (0), mark_seen? (false)}` | `{items: MessageView[], cursor, unseen}` | ancestry (D90) |
| `threads.list` / `thread.get` | `{states?, limit? ≤ 1000 (100)}` / `{thread_id, reports? ≤ 20 (3)}` | `{threads: ThreadView[]}` / `{thread: ThreadView, reports: ReportView[], obligations: ObligationView[], workspace: WorkspaceView}` | — |
| `thread.cancel` / `.close` / `.restart` | `{thread_id}` / `{thread_id, delete_branch?}` / `{thread_id}` | `{thread_id, state, branch?}` (T24, T27, T26 as the operator, D195; `restart` only for a `failed` thread) | ancestry |
| `attach.open` | `{thread_id}` | streams `evt attach.state{thread_id, state}`, then `evt attach.output{text}` (sanitized in projectd, 03 §5; D186, D187); `res {state}` on detach or when the thread ends; terminal thread → `E_STATE` with `details.state` (D188) | — |
| `attach.input` | `{thread_id, text ≤ 8000}` | `{event_id, thread_state}` (`op.attach_input`, D12, D188); terminal thread → `E_STATE` | ancestry |
| `decisions.list` / `decision.answer` | `{status?}` / `{decision_id, option: 0..4, text?}` (`text` for a re-brief or answer-by-text option, 01 §1.6) | `{decisions: DecisionView[]}` / `{status: resolved \| already_resolved \| cancelled, note}` ("already answered at T" etc., D121) | answer: ancestry |
| `memory.get` / `.set` / `.delete` | `{keys?}` / `{key, value, expected_revision, expires_at?}` / `{key, expected_revision}` | `{rows: {key, value, provenance, revision, expires_at?}[]}` / `{key, revision}` / `{key, deleted}` (D198: the role tools' write path, `source_kind=operator_cli`; `E_SECRET`, `E_CAP`, `E_STALE_REVISION`) | set/delete: ancestry (any key; reserved prefixes only here, D3) |
| `instructions.show` / `.confirm` | `{}` / `{hash}` | `{hash, text, pinned_hash, pinned_text, pending_hash, versions}` / `{hash, confirmed_at, changed}` (`messages(kind='command')` row referenced by `instruction_versions`; audit `instructions_confirmed`; hash prefix ≥ 8; stale → `E_CONFLICT`; D202-D205) | confirm: ancestry |
| `config.get` / `.set` / `.reload` | `{key?, defaults?}` / `{key, value, expected_revision}` / `{}` | `{entries: {key, value, source, reload, revision}[]}` / `{key, revision, reload}` / `{changed: string[], reload}` (`reload` = the strictest class among the keys, D196; invalid → `E_CONFIG`, old config kept) | set, reload: ancestry |
| `op.resolve` | `{op_id, outcome: "done"\|"not_done"}` | `{status}` (02 §1.5) | ancestry |
| `run.forget` | `{run_id, reason, dry_run?}` | `{run_id, run_state: "ended", thread_id?}`; a dry run answers `run_state: "ending", dry_run: true` and changes nothing (D40, D194, §5) | ancestry (`pp` checks with a dry run, then confirms interactively, D32) |
| `deliver.preview` / `deliver` | `{thread_id, remote?}` / `{thread_id, remote?, snapshot_sha}` | `{thread_id, branch, remote, base_sha, snapshot_sha, diff_stat: {files, insertions, deletions, text}, snapshot_skipped?: {files, bytes}, pushed_sha?}` / `{thread_id, branch, remote, pushed_sha, replayed}` (D39, D194, §5; `done` or `closed` code threads whose branch exists; a deliverable that moved since the preview is `E_CONFLICT`; `remote` defaults to `workspace.push_remote`, unset → `E_NOT_ALLOWED`) | deliver: ancestry |
| `logs.tail` | `{since? (wall ms), level?, follow, limit? ≤ 10000 (100), filter?: {thread_id?, run_id?}, child?: <run id>}` | streams `evt log` (a log record, or `{line}` for a child's stderr), then `{records}` (D197) | — |
| `doctor` | `{}` | checks (§5) | — |
| `trace.export` / `stats` | `{run_id?, thread_id?, since?}` (§8.3) / `{since, until}` | streams `evt trace {record}`, then `{records}` / metrics object | — |
| `daemon.stop` | `{}` | `{stopping: true}` then clean shutdown (§7.4) | ancestry |

- **Cursor pull (D26):** `cursor` is the opaque string `"m:<message ULID>"` of the last item returned. projectd is the
  only writer and assigns monotonic ULIDs inside the write transaction, seeded above the newest stored id at startup
  (D90), so `WHERE dir='out' AND id > ? ORDER BY id` is complete and gap-free.
  Without `cursor` the server starts at the oldest unseen row; an empty page returns the request's cursor, or without
  one the newest post's cursor (`null` before the first post). `mark_seen` sets `seen_at` on returned rows (global
  unseen count; each client keeps its own cursor in `$XDG_STATE_HOME/pi-projects/<project-id>/cursor`). Concurrent
  readers can show the same page; cursor updates are serialized and never move backwards. `pp inbox --all` paginates
  independently from the beginning without rewinding the shared cursor. A client that loses its cursor re-reads from
  the oldest unseen. Cursor updates use a sibling `cursor.lock` directory; if a process dies during the short update,
  subsequent writers fail after five seconds. Once all clients have stopped, remove that abandoned directory to recover.
- **Errors:** `e.code` from §7.1; protocol-level: `E_PROTO` (major mismatch: "upgrade pp"/"restart projectd"),
  `E_UNKNOWN_METHOD`, `E_ANCESTRY`, `E_SCHEMA`. Versioning as §2 (major in `v`, additive minors, `caps`
  lists optional methods). `pp` and projectd ship together; `pp doctor` warns on any `pkg_version` skew.

## 4. Seams (D24)

```ts
type Role = "coordinator" | "thread"; type ThreadType = "readonly" | "code";
interface ChildIdentity { pgid: number; leaderPid: number; leaderStart: number; osBootId: string;
  containment: "scope" | "pgid_only"; scope?: string }                       // = thread_runs + child_pgids(cgroup)
interface ShellGroup { pgid: number; leaderPid: number; leaderStart: number; osBootId: string;
  lastSeenAt?: number }   // child_pgids(shell); lastSeenAt only when D70 (a) holds (03 §4.1), else historical
interface SpawnSpec { runId: string; role: Role; threadId?: string; threadType?: ThreadType; argv: string[];
  cwd: string; env: Record<string, string>; agentDir: string; sessionDir: string }   // 03 §1.2-§1.4 built by projectd
interface ExitInfo { code: number | null; signal: string | null }
interface SpawnResult { identity: ChildIdentity; rpc: Duplex /* JSON lines */; agent: Duplex /* §2 frames */;
  stderr: Readable /* RpcBackend's stderr ring */; exited: Promise<ExitInfo> }
type SignalTarget = { kind: "leader" } | { kind: "group" } | { kind: "shell"; group: ShellGroup };
type SignalOutcome = "sent" | "gone" | "identity_mismatch" | "unverifiable";   // 03 §4.1: → exited | stale
interface ChildHost {
  spawn(spec: SpawnSpec): Promise<SpawnResult>;           // rejects SpawnError{code: "ENOENT"|"EACCES"|"EMFILE"|...}
  signal(id: ChildIdentity, sig: "SIGTERM" | "SIGKILL", target: SignalTarget): Promise<SignalOutcome>;
  killTree(id: ChildIdentity, shells: ShellGroup[], opts: { graceMs: number }): Promise<void>;  // D38, 03 §4.2 4a-4c
  reap(id: ChildIdentity, shells: ShellGroup[], opts: { timeoutMs: number }): Promise<{ confirmed: boolean;
    survivors: number[] }>;                                // resolves confirmed only per 02 §3 "confirmed reap"
  isAlive(id: ChildIdentity): Promise<boolean>;            // each tick; on macOS also a D70 (c-mac) poll
  pollGroup(group: ShellGroup): Promise<boolean>;         // tick poll of an alive shell row: non-empty; (c-mac) record
  sampleGroups(pgids: number[]): Promise<Map<number, { pids: number[]; cpuMs: number }>>;  // D278: once per tick, all open bash shells; Linux /proc, macOS one `ps`; rejects when unreadable
  forgetObservations(): void;                             // int.gap: drop every D70 (c-mac) trusted member
  describeGroup(pid: number): Promise<ShellGroup | null>; // leader start + boot id, used at shell_start
  scanOrphans(agentsDir: string): Promise<{ runId: string; identity: ChildIdentity }[]>;  // best effort, 03 §1.1
}
type WorkspaceKind = "worktree" | "shared" | "none";
interface WorkspacePlan { kind: WorkspaceKind; cwd: string; branch?: string; baseRef?: string; baseSha?: string;
  baseDirty: boolean; dirtyCount: number }                                   // D27: warn, never refuse
// Intents are what the operation row records in Txn 1 (02 §1.4); every effect takes its intent (D100).
interface CreateIntent { threadId: string; path: string; branch: string; baseSha: string }        // worktree_create
interface SnapshotIntent { threadId: string; path: string; branch: string; maxFiles: number; maxBytes: number }
interface RemoveIntent { threadId: string; path: string; branch: string; deleteBranch: boolean }  // worktree_remove
interface PushIntent { threadId: string; remote: string; branch: string; sha: string }            // branch_push
interface SnapshotResult { headSha: string; snapshotSha?: string; skipped?: { files: number; bytes: number } }
type ProbeOp = { kind: "worktree_create"; opId: string; intent: CreateIntent }
  | { kind: "worktree_snapshot"; opId: string; intent: SnapshotIntent }
  | { kind: "worktree_remove"; opId: string; intent: RemoveIntent }
  | { kind: "branch_push"; opId: string; intent: PushIntent };
interface WorkspaceProvider {
  inspect(t: { threadId: string; type: ThreadType; title: string }, base: { ref?: string; followsBranch?: string })
    : Promise<WorkspacePlan>;                              // reads only, before thread_start's Txn 1 (D68)
  prepare(intent: CreateIntent, opId: string): Promise<void>;   // worktree add; repairs a partial add (D68)
  snapshot(intent: SnapshotIntent, opId: string): Promise<SnapshotResult>;  // after int.reaped (D67); `PP-Op:` trailer
  push(intent: PushIntent, opId: string): Promise<{ pushedSha: string }>;   // plain push of `sha` (D34, D39)
  cleanup(intent: RemoveIntent, opId: string): Promise<void>;  // remove (never forced) + prune; branch kept unless asked
  probe(op: ProbeOp): Promise<"done" | "not_done" | "unknown">;  // reconcilers, 02 §4 step 6; "unknown" → uncertain
}
// The `shared` lease is not a provider method: it is the `workspaces` row taken inside the T2 admission transaction
// (`leaseShared`, D101). projectd's workspace operations (`WorkspaceService`) own the rows and the brackets.
```

Local semantics (binding, by reference): `LocalChildHost` = 03 §1.1-§1.4, §3.1, §4.0-§4.4 (identity check before
every signal; historical leaderless groups never signalled; EOF on `agent` raises `rpc.exit` after `isAlive`).
`LocalWorkspaceProvider` = 02 §5: every git call with `core.hooksPath=/dev/null` and no inherited `GIT_*` variable;
deterministic names (path, branch, `PP-Op:` trailer) make each method idempotent per `opId`; never force-push; `push` is requested only when D39 allows
it (`pp deliver`). Both are called outside transactions, bracketed by 02 §1.4
operation rows. `ChildBackend` is the RPC-level interface over a `SpawnResult` (`prompt`, `abort`, `clear_queue`,
`get_state`, `get_session_stats`, event stream); `RpcBackend` implements it for pi, `FakeBackend` for T1 (P66 naming).

## 5. `pp` CLI (P55)

Grammar: `pp [global flags] <command> [args]`. Global flags: `--project <id|path>` (default: longest-prefix lookup of
`realpath(cwd)`, 02 §6.1), `--socket <path>` (env `PP_SOCKET`; for a forwarded socket, D23), `--json`, `--no-start`
(do not start projectd on demand), `--quiet` (no warnings on stderr), `--color auto|always|never` (`auto`: a TTY and
`NO_COLOR` unset or empty), `-h/--help`, `--version`. Every command that needs projectd starts it on demand (02 §6.1) unless `--no-start`, by spawning the
`projectd` that ships beside `pp` (D115); read-only commands marked (ro) never start it (the dispatcher forces `--no-start` for them) and fall back to opening
`project.db` read-only when the socket is unreachable. A command not yet built exits 2. Verbs are a table, one file each
(`packages/cli/src/commands/<verb>.ts`, one line in `commands/index.ts`; pattern in `commands/command.ts`, D171).

| Command | Args / flags | Notes |
|---|---|---|
| `pp init` | `[path] [--model-map type=model …] [--token-cap project=N,thread=N] [--push-remote <r>] [--no-watchdog]` | registers in `index.db`, creates state dir, `instructions.md`, `config.toml`, ntfy topic; runs `pi auth check` per provider (03 §1.3); requires the token caps when a mapped model has no price (D7); warns: non-git, threat model (03 §5), no irreversible gate (D3), threads can push and publish with your credentials when asked (D274); installs the watchdog unless `--no-watchdog` |
| `pp chat` | (none) | launcher only, no UI of its own: runs pi with the chat-mode extension (D129, below); returns pi's exit code; no `pi` on PATH → `pp: pi not found on PATH`, exit 4, `E_TOOL_NOT_FOUND` (D170) |
| `pp send` | `<text…> [--wait <dur>]` | one message; `--wait` blocks until the first `MessageView` with `dir='out'` whose `acks` contains the message's event, or whose `event_id` is it (a degraded, capped or dead template, D61, D63) |
| `pp inbox` | `[--all] [--no-mark]` | pull unseen posts once |
| `pp attach` | `<thread>` | live sanitized output; typed lines → `attach.input` (D12); refuses terminal threads with the state (exit 5); Ctrl-C detaches (130) (D189) |
| `pp status` | `[--unseen]` (ro) | `--unseen` prints only the count (shell-prompt hook) |
| `pp threads` | `[--state <s>…] [--all]` (ro) | default: non-closed, newest first; a table (id, state(cause), type, cost, since, title) |
| `pp thread` | `show <t> \| cancel <t> \| close <t> [--delete-branch] \| restart <t>` | `<t>` is `t3` or `3`; `restart` per T26, `failed` threads only (D195) |
| `pp decide` | `[<card> <option>] [--text <t>]` | no args: list open cards; option = index, label or unique label prefix, card = id or unique prefix (D191); `--text` carries the re-brief text of a projectd card (01 §1.6, D66); never prompts (headless over `ssh` without `-t`); a call that loses the race prints the note and exits 5 (D192) |
| `pp memory` | `get [<key>…] \| list \| set <key> <value> [--expires <dur>] \| delete <key>` | `expected_revision` fetched and sent by `pp`; never prompts, so `ssh host pp memory set …` works headless; the only path to reserved prefixes (D198-D200) |
| `pp instructions` | `show \| edit \| confirm [<hash>]` | `edit` opens `$EDITOR` on a temp copy, then writes and confirms; `confirm` needs no TTY and pins the pending hash (D205) |
| `pp deliver` | `<thread> [--remote <r>] [--yes]` | D39, D194: prints the diff stat of `pp/<id>-<slug>` against its base, warns "snapshot skipped: N uncommitted files not included" when the cap skipped it, and asks before a plain push of a `done` code thread, or a `closed` one whose branch exists (the question is asked without a TTY too; `--yes` skips it; declined or no answer → exit 1 `E_DECLINED`); scope `sys:deliver:<tid>:<sha>`; already pushed at this sha → says so and asks nothing; the only retry path for a failed push (Fable FB25) |
| `pp run forget` | `<run> --reason <text> [--yes]` | D40, D194: only `run_state=ending` + `proc_status=unkillable` (checked by a dry run before asking); asks to confirm (D32 as reversed; `--yes` skips); one txn: `run_state='ended'` (slot), audit `run_forget`; `child_pgids` rows stay `unkillable` for `pp doctor` |
| `pp op resolve` | `<op> --done \| --not-done` | 02 §1.5 |
| `pp logs` | `[-f] [--level <l>] [--thread <t>] [--run <r>] [--since <dur>] [--child <run>]` (ro) | §7.2, D197; a stream; without projectd it reads the log files itself; `--child` is a child's stderr, sanitized as `attach` output |
| `pp doctor` | `[--fix-perms]` (ro) | D249-D250: one line per check, `--json` has `{checks: [{name, status, detail}], status}`; `--fix-perms` chmods a wrong mode of our own paths and is its only write. Checks: node/pi pin/git versions, `rg`/`fd` resolve from the agent `bin` link or `PATH` (children run `--offline`, D80), build info, `pi auth check`, socket + dir modes, lock holder, watchdog unit, outbox lag, `uncertain` ops, `stale`/`unkillable`/`leaked_pgid`, orphaned worktrees, `containment=pgid_only`, `threads.ssh_agent`, notional dollars under a subscription login (D7), unpriced models without token caps, version skew |
| `pp config` | `show [--defaults] [--source] \| get <key> \| set <key> <value> \| validate [file] \| reload \| path` | §6, D196; `show --defaults`, `validate` and `path` need no daemon; `set` takes JSON or a bare string and says when it takes effect; `validate` without a file checks the project file plus its `settings` rows |
| `pp watchdog` | `install \| uninstall \| status \| check` | §7.4; `check` is what the timer/LaunchAgent runs |
| `pp daemon` | `start \| stop \| restart \| status` | `stop` = clean shutdown (§7.4); `restart` = stop (if running) then start |
| `pp trace export` | `[--run <r> \| --thread <t> \| --since <dur>] [--format jsonl] [-o file]` (ro) | §8.3, D197; JSON lines on stdout (or the file); the three filters are alternatives |
| `pp stats` | `[--since <dur>] [--until <ts>]` (ro) | R-E12 metrics (06 §3.1), D251-D252; default the last 7 d; reads `project.db` read-only, exit 4 when there is no store yet |
| `pp eval` | `run \| compare \| report \| export` | test builds only (§8.6); release: exit 2 "test build required" |

**Operator pi extension (D129).** The operator chats from the pi they already have open, or starts one with `pp chat`. The
`pi-projects` package ships `dist/pi-operator.js` (the only `pi.extensions` manifest entry; `pi install`), which
registers two slash commands, one flag and one `input` handler, and nothing else: `/pp [@<project>] <text>` sends one `message.send` (bare `/pp` pulls
unseen posts once) and `/pp-decide <card> <option> [text]` sends `decision.answer`. It registers no tool and never
calls `sendMessage` or `sendUserMessage`, so the model cannot message the coordinator. Posts (replies, notices, cards)
arrive by a `replies.pull` long-poll that starts on the session's first `/pp` and ends on `session_shutdown`; each is
written with `pi.appendEntry` and drawn by `registerEntryRenderer`, so it stays out of the model context. The drawing is native-looking (D270): no timestamp, no speaker label, no arrow; the operator's line is styled as a pi user message, a coordinator reply as an assistant message, a projectd notice dim, a card as a distinct notice block; the footer status is the only chat-mode marker. The footer status also counts active threads and open cards (D271), `/pp threads` picks a live thread to watch read-only in a widget on a second connection (D271), and under `pp chat` pi's footer is replaced by `<project> · coordinator <model> · N active · M needs you` (D272). The project
is resolved from pi's cwd by the D115 rule; `/pp @<project>` rebinds the session. It shares `pp`'s cursor file and
on-demand start (`pp/client`), says `pp-pi/<ver>` and pi's pid in `hello`, and is never loaded into children (03 §3.3).
`pp send --wait` and `pp inbox` are the headless path. `/pp-decide` takes a card by id or unique prefix and an option by number or label; the session keeps one connection and one poller, and the cursor is `pp inbox`'s (D183).

**Chat mode.** `/pp on` and `/pp off` toggle a per-session, in-memory chat mode (off at start, never persisted); the footer shows `pp chat: <project>` through `ctx.ui.setStatus`, and `/pp on` starts the `replies.pull` long-poll like a first `/pp`. The extension registers one `pi.on("input")` handler. While the mode is on, every line with `source: "interactive"` (idle, steer or follow-up) is sent with `message.send`, echoed with `appendEntry` (pi does not echo handled lines), and answered `{action:"handled"}`, so no model call is made. The handler fails closed: if the send fails (no project, `E_ANCESTRY`, daemon down), it shows an error entry and still returns `handled`; it never returns `continue` while the mode is on. Slash-prefixed text that reaches `input` (`/skill:x`, templates) is refused with a notice and not sent. `rpc` and `extension` sources pass through. Three things pi handles before `input` are left as pi does them, and are stated in the `/pp on` notice: built-in slash commands (`/model`, `/compact`, `/quit`), `!cmd`/`!!cmd` local bash, and lines typed during compaction, which are queued and sent to the coordinator when pi flushes the queue. `/pp <text>`, bare `/pp`, `/pp @<project>` and `/pp-decide` stay and work in both modes; `on` and `off` as the sole argument are reserved words. **`pp chat`** returns as a launcher only, with no UI of its own: it makes a fresh empty temp agent dir (no `auth.json`, no models), runs `pi --agent-dir <tmp> -ne -e <this package's dist/pi-operator.js> --pp-chat --no-tools --no-session --offline` in the caller's cwd (D115) with inherited stdio, removes the dir on exit and returns pi's exit code; a missing `pi` on PATH is a one-line error from the M6-1 exit-code table. `--pp-chat` (`pi.registerFlag`) starts the mode on and makes `/pp off` refuse, so a line can never reach a model. `!cmd` is not blocked there: it is the operator's own shell in the operator's own terminal, there is no model context to leak into, and blocking would need a custom editor. **Gate.** The extension still sends pi's own pid in `hello`; D90 applies unchanged with no new method or gate, and a `pp chat` or `/pp on` under a thread's bash gets `E_ANCESTRY` on every send and pull. **Registration invariant** becomes: two commands, one flag, one `input` handler, zero tools, zero `sendMessage`/`sendUserMessage`, no context handler. This supersedes "`pp chat` is cut from v1" and "no input handlers"; one pty test returns.

**`projectd` CLI** (started by `pp`, the service unit or a test harness; not an operator command):
`projectd --project <id>` runs the daemon (02 §4 startup order; also takes `--log-level` and `--socket`, §6);
`projectd --print-defaults` prints the §6 defaults table as one flat JSON object `{"<dotted key>": default}`, sorted by
key, with `null` for a key that has no static default (required, unset or derived at load), and exits 0
(`pp config show --defaults` prints the same values); `projectd --build-info` prints
`{"build", "test_hooks", "pkg_version", "pi_version"}` and exits 0 (§8.6). Unknown flags, a missing `--project` and a
project without a state dir → exit 78.

**Exit codes:** 0 ok; 1 error (generic, `E_INTERNAL`); 2 usage error, not in a project, or unavailable in this build;
3 projectd unreachable or did not start in 10 s; 4 not found (an id, or a tool `pp` runs, `pi` for `pp chat`, is not on PATH: `E_TOOL_NOT_FOUND`); 5 rejected by state or conflict (`E_STATE`,
`E_CONFLICT`, `E_STALE_REVISION`, `E_OVER_LIMIT`); 6 permission (`E_ANCESTRY`, `E_NOT_ALLOWED`,
`E_RESERVED`); 7 timeout (`--wait`); 8 `doctor` warnings; 9 `doctor` failures; 130 interrupted. projectd itself: 0
clean, 70 internal fatal, 75 already running (02 §4), 78 config invalid, downgrade refused, a test hook in a release
build, or an unsafe operator-socket dir or socket (03 §3.3).

**Output:** human text by default (tables, relative times, no ANSI when not a TTY). `--json`: exactly one JSON object
on stdout, `{"ok": true, "data": …}` or `{"ok": false, "error": {"code", "message", "retryable"}}`; streaming commands
(`chat`, `attach`, `logs -f`, `trace export`) emit JSON lines of the same item shapes. Errors go to stderr in human mode.
The JSON shapes are the socket result objects (§3), so scripts and the eval harness share one contract.

## 6. Configuration (P56)

**Format: TOML** (parser `smol-toml`, pure JS). Reasons: hand-edited by the operator, needs comments, nested tables map
onto the key namespace; JSON has no comments and pi's JSON settings are a different file we must not share (03 §1.3).

**Files and precedence** (later wins): built-in defaults → global `$XDG_CONFIG_HOME/pi-projects/config.toml` →
project `<state-dir>/config.toml` → `settings` table (written by `pp config set`, revisioned, audited; 02 §7) → env
(only `PP_LOG_LEVEL`) → CLI flags of that invocation (`--log-level`, `--socket`). The project file lives in the
protected state dir, **never in the repo**, so a thread cannot change its own limits. No other env var sets config.
Test-only env (`PP_CLOCK`, `PP_FAULT`) is §8.

**Validation:** one TypeBox schema with these defaults, checked at projectd start (invalid → exit 78 naming file, key and
reason), on `reload` (invalid → keep the old config, `E_CONFIG`), and by `pp config validate`. Unknown keys are errors
(with a did-you-mean). The four cost caps and `threads.starts_per_24h` take a number or the literal `"none"`
(default, D275, D276): TOML has no null, and a project file must be able to undo a global cap. Cross-field rules:
`cost.operator_reserve_tokens` is required whenever `cost.project_token_cap` is a number (D72), and
defaults to 5 % of it (rounded down, at least 1); `limits.<t>.checkpoint_lead < deadline`; `cost.thread_cap ≤
cost.project_cap` only when both are numbers (D275; the old rule that an unpriced model requires token caps is gone);
`coordinator.degraded_window > 2 × limits.coordinator.run_deadline` (D279). (The old rule `bash.default_timeout ≤ limits.code.per_tool − 1m` is gone with the key, D278; the 1 min margin of R2 is fixed in code.) **Removed keys (D281):** `bash.default_timeout` (D278) and `deliver.push` (D280) are in `REMOVED_KEYS`; a file or `settings` row that still holds one loads with a warning naming the decision. A
`[limits.idle_factor]` table merges over the default field by field. Reload column: `live` = next use, `spawn` = next child,
`restart` = projectd restart. `pp config show --defaults` prints this table.

| Key | Default | Reload | Source |
|---|---|---|---|
| `limits.{readonly,code,coordinator}.start_window` | `2m` / `2m` / `2m` | live | 01 §3.2, D19 |
| `limits.{readonly,code,coordinator}.idle_base` | `10m` / `10m` / `3m` | live | 01 §3.2 |
| `limits.idle_factor` | `{off=1, minimal=1, low=1, medium=1, high=1.5, xhigh=2}` | live | 01 §3.2 |
| `limits.{readonly,code,coordinator}.per_tool` | `5m` / `20m` / `2m` | live | 01 §3.2 |
| `limits.{readonly,code,coordinator}.span` | `10m` each | live | 01 §3.2 |
| `limits.{readonly,code}.deadline` / `.checkpoint_lead` | `4h`/`10m`, `8h`/`15m` | live | 01 §3.2, D9, D277 |
| `limits.coordinator.run_deadline` | `20m` | live | 01 §3.2, D279 |
| `limits.coordinator.turns` | `60` (threads have no turn cap, D1) | live | 01 §3.2, D279 |
| `limits.no_progress_checkpoints` | `3` (consecutive `checkpoint` runs with no built-in tool call → `waiting_coordinator(no_progress)`) | live | 01 O4, D1 |
| `limits.{readonly,code}.restart_budget` / `.free_resumes` | `2` / `3` | live | 01 §3.6 |
| `limits.deadline_extension_pct` | `50` (one automatic) | live | D9 |
| `bash.stuck_after` | `10m` (sliding window; a shell with no output, no process change and little CPU for this long is stopped) | live | 01 §3.3, D278 |
| `bash.stuck_cpu` | `3s` (group CPU allowed over `stuck_after` while still quiet; to calibrate with a probe on both OSes) | live | 01 §3.3, D278 |
| `bash.max_timeout` | `2h` (cap on an explicit `timeout`; there is no default timeout) | spawn | 03 §2.1, D278 |
| `bash.gate_ack_timeout` | `10s` | spawn | D35, 03 §2.1 |
| `threads.max_running` | `10` (minimum 1) | live | 01 §0, D276 |
| `threads.starts_per_24h` | `"none"` (a count sets a rolling window; first refusal per window posts to the operator) | live | 01 T1, D52, D276 |
| `threads.ssh_agent` | `true` | spawn | D34, D274 |
| `threads.bash_env_passthrough` | `[]` | spawn | 03 §2.1, D274 |
| `threads.repo_context_max` | `32KiB` | spawn | 03 §1.5 |
| `files.quota_bytes` | `100MiB` per thread dir (`files_put` → `E_CAP`) | live | 04 §1.2 |
| `memory.proposal_ttl` | `7d` | live | 03 §6.4 |
| `models.default.{coordinator,readonly,code}` | set by `pp init` (required) | spawn | 03 §1.3 |
| `models.allowed.{readonly,code}` | `[<default>]` | live | P66 |
| `models.thinking.{coordinator,readonly,code}` | `medium` | spawn | 01 §3.2 |
| `web_fetch.max_bytes` / `.timeout` / `.max_redirects` | `256KiB` / `30s` / `5` | live | 03 §2.3, D58 |
| `auth.source` / `auth.env_keys` | `"auth.json"` / `[]` | spawn | D33 |
| `cost.project_cap` / `cost.window` | `"none"` / `24h` (a number is USD per window) | live | D7, D275 |
| `cost.thread_cap` | `"none"` (a number is USD over the whole thread life) | live | D18, D275 |
| `cost.project_token_cap` / `cost.thread_token_cap` | `"none"` (optional, also for a model with no price; `pp init --token-cap` sets both) | live | D7, D275, 01 §7 |
| `cost.operator_reserve` / `cost.warn_pct` / `cost.exit_pct` | `1.0` / `80` / `95` | live | 01 §7 |
| `cost.operator_reserve_tokens` | 5 % of `cost.project_token_cap` (derived whenever that cap is a number) | live | D72, 01 §7 |
| `coordinator.rotate_context_pct` / `.handoff_messages` | `80` / `20` | live | 01 K5, K1 |
| `coordinator.idle_stop` | `30m` | live | 01 K7, D8 |
| `coordinator.degraded_failures` / `.degraded_window` / `.backoff` | `2` / `45m` / `["1m","2m","5m","10m"]` | live | 01 §2.2 |
| `waits.coordinator_expiry` | `30m` (from delivery) | live | 01 T18 |
| `waits.reminders` | `["1h","4h","24h"]` then daily | live | 01 §1.1, 03 §6.1 |
| `waits.timer_max` / `.wake_backoff` / `.wake_escalate_after` | `24h` / `["5m","10m","20m","40m"]` per thread / `4` | live | 01 T15/T16, P46 |
| `waits.queued_reminder` | `1h` | live | 01 §1.1 |
| `digest.window` / `digest.max_hints` | `5m` / `10` | live | 01 §5.3 |
| `catch_up.silence` | `1h` | live | 01 §5.1 |
| `events.dead_after_attempts` | `5` | live | D43 |
| `faults.provider_down_children` / `.window` / `.probe_backoff` | `2` / `10m` / `["1m","2m","5m","10m"]` (the last step repeats, D64) | live | D20, 01 §2.3 |
| `faults.provider_down_consecutive` | `2` (one child, consecutive provider-error stops without progress) | live | D20, 01 §2.3 |
| `safe.crash_starts` / `safe.crash_window` | `3` / `30m` | restart | 02 §4 |
| `safe.retry` | `30s` | restart | 02 §4 store-failure write retry (D154) |
| `stop.clear_queue` / `.abort` / `.term_grace` / `.reap_confirm` / `.unkillable_after` / `.stdin_close` | `5s` / `30s` / `10s` / `5s` / `60s` / `10s` | live | 01 §3.5, D38 |
| `clock.gap_threshold` / `clock.tick` | `30s` / `30s` | restart | 01 §6 |
| `workspace.push_remote` | `"origin"` if present, else `"none"`; used by `pp deliver` and the read-only `ls-remote` at `done` (D39, D274, D280) | live | 02 §5 |
| `workspace.retention_days` | `7` (terminal thread auto-closes after this, 01 T27) | live | 02 §5 |
| `workspace.snapshot_max_files` / `.snapshot_max_bytes` | `1000` / `50MiB` | live | 02 §5 |
| `channels.ntfy.enabled` / `.url` / `.topic` / `.token_file` | `false` / `""` / generated 128-bit / `""` | live | D2, 03 §5 |
| `log.level` / `log.max_bytes` / `log.keep` / `log.child_max_bytes` / `log.rpc_retention_days` | `info` / `10MiB` / `5` / `1MiB` / `7` | live | §7.2 |
| `log.failed_agent_dir_days` | `7` (agent dir of a `failed` run kept for `pp doctor`) | live | 03 §1.3 |
| `watchdog.interval` / `watchdog.hang_after` | `60s` / `3m` | restart | §7.4 |

Fixed in code (not config): memory caps (50 rows, 300 chars, 50 open proposals, D113), frame size 1 MiB, push `outbox`
retry ladder (02 §1.3), reserved prefixes, secret-shape filter, run-forget preconditions, the package's 5 s `welcome`
wait and 5 s EOF exit, the agent-channel request timeout (30 s) and the shell kill grace (2 s) (both sent in
`welcome.limits`).

## 7. Errors, logging, supervision, packaging

### 7.1 Error codes (P57)

Shape everywhere: `{code, message, retryable, details?}`. "Retry" = may the same call succeed later unchanged.

| Code | Retry | Meaning |
|---|---|---|
| `E_SCHEMA` | no | args fail the schema or raw-args check (03 §2.4) |
| `E_NOT_ALLOWED` | no | role/type matrix, disallowed model, projectd card for `decision_close` |
| `E_STALE_RUN` | no | wrong `run_gen` or after an accepted terminal tool (01 §3.4) |
| `E_TERMINAL_BATCH` | no | prefix of the package's hook block reason for a sibling of a terminal tool, or for any call after an accepted terminal tool; projectd sees it only as `run_label{terminal_reject}` (D21, D81) |
| `E_FETCH_TO_SHELL` | no | prefix of the package's hook block reason for a `bash` command that pipes fetched text into a shell; projectd sees it only as `run_label{fetch_to_shell}` (03 §2.2, D74) |
| `E_PROTECTED_PATH` | no | prefix of the package's best-effort path guard block reason: `read`/`edit`/`write` of the state dir or `~/.pi`, or `bash` text naming `pp`, `op.sock` or the state dir (03 §2.2, D91) |
| `E_NOT_DELIVERED` / `E_NEEDS_REPLY` | no | ack outside this dispatch / an `origin=operator` id listed by a tool other than `reply` or `decision_request` (01 §4, D17) |
| `E_UNSETTLED` | no | an operator request is open with no live thread and no open card, or a `reply(kind=outcome)` left an item unmarked or a `not_done` item with nothing following it up; the message quotes the request and lists the ways to settle it (01 §4, D273) |
| `E_NO_OBLIGATION` / `E_NO_TICKET` | no | `report(waiting)` without obligation / bad `ticket_id` (01 §1.4-1.5) |
| `E_STATE` | no | transition not allowed in the current state (D11, T28, terminal) |
| `E_OVER_LIMIT` | no | deadline/thread-cost wait (T29), `threads.starts_per_24h` reached |
| `E_CAP` | no | row, size or quota cap (memory, checklist, files) |
| `E_CAPPED` | yes | project in `capped` mode (D7); admission refused |
| `E_FAULT` | yes | project fault set (01 §2.3) |
| `E_CONFLICT` / `E_UNCERTAIN` | no | same identity, other args / effect unknown (02 §2, §1.5) |
| `E_STALE_REVISION` | no | `expected_revision` mismatch (memory, config) |
| `E_RESERVED` / `E_SECRET` / `E_INVALID_SOURCE` | no | memory rules (03 §6.2-6.3) |
| `E_FETCH` | yes | `web_fetch` network error, HTTP error status or refused address (D58) |
| `E_GIT` / `E_PUSH_REJECTED` | yes / no | git failure / non-fast-forward or protected branch |
| `E_PATH` / `E_NOT_FOUND` / `E_TOO_LARGE` | no | path outside allowed dir / unknown id / over limit |
| `E_STORE` | yes | store write failed, `safe` mode (02 §4) |
| `E_UNAVAILABLE` / `E_TIMEOUT` | yes | supervisor unreachable / did not answer in time |
| `E_PROTO` / `E_UNKNOWN_METHOD` | no | protocol major mismatch / unknown method |
| `E_ANCESTRY` | no | 03 §3.3 ancestry check |
| `E_CONFIG` | no | invalid config value or test hook in a release build |
| `E_INTERNAL` | yes | bug (incl. a store constraint violation, 02 §1.4); logged with stack and correlation ids |

### 7.2 Logging and observability

- **projectd log:** JSON lines at `<state>/logs/projectd.jsonl` (02 §6.1), also to stderr when stderr is not a TTY
  (journald / launchd capture it). Record: `{ts, level, msg, component, project_id, thread_id?, run_id?, run_gen?,
  dispatch_id?, event_id?, op_id?, pid, boot_id, err?: {code, message, stack}, attrs?}`. Levels `debug | info | warn |
  error | fatal`; default `info`. Rotation by projectd itself: at `log.max_bytes` rename to `.1` … `.N`, keep
  `log.keep`; no logrotate dependency.
- **Content rule:** `info` and above never contain prompt text, tool args, file content or memory values: only ids,
  sizes, digests and codes. `debug` may hold truncated (≤ 200 chars) args with the secret-shape filter applied.
- **Per child:** `logs/child-<run_id>.stderr` (capped `log.child_max_bytes`) and `logs/rpc-<run_id>.jsonl` (one line
  per RPC record: `seq`, `ts_mono`, `ts_wall`, `dir` (`in` from pi, `out` a command projectd wrote, `exit`), `type`,
  `bytes` and, where present, the command `id`, `command`/`success` of a response, `toolCallId`, `toolName`,
  `isError`, message `role` and `stopReason`, `aborted`, a `turn_end`'s parsed `usage`, and the exit `code`/`signal`;
  never content), kept `log.rpc_retention_days`; it feeds `pp trace export` (§8.3) and is the source of the resume
  prompt's completed-call list (01 §3.5). `RpcBackend` (`projectd/src/rpc/backend.ts`) writes it, keeps the last
  64 KiB of stderr in memory (the stderr ring) and has no timers: a command settles on its response or on the child's
  exit, and every deadline (`stop.*`) is the actor's on the tick.
- **Crash ring:** the last 2000 log records (all levels, `debug` included) stay in memory and are written to
  `logs/crash-<ts>.jsonl` on `uncaughtException`, `unhandledRejection` or a `fatal` record, before exit 70.
- **Audit vs log:** decisions, state changes, memory writes and ladder steps are `audit` rows (02); the log is for
  diagnosis and may rotate away. `pp status`, `pp doctor`, `pp stats` and `pp trace export` are the observability surface.

### 7.3 Version stamps (R-E10)

At T-spawn projectd writes audit `run_stamp` (subject `run_id`) with `{pkg_version, pkg_sha, pi_version, build,
role_prompt_hash, prompt_hashes, instructions_hash, model, thinking, limits_snapshot_hash, config_revision}`
(`prompt_hashes`: sha256 per prompt file, filled by M3-9; D84); the limits snapshot is stored once per hash in `meta`
(`limits:<hash>`, canonical JSON with sorted keys). Writer: `writeRunStamp` in `projectd/src/trace/stamp.ts`. `usage` rows join to it via `dispatches → thread_runs`, which gives
model per usage row (R-E5) without a new column (each child has one model).

### 7.4 Supervision: one heartbeat watchdog (P23 part, D50)

- **One mechanism on both OSes (D50 reversed, Fable FB18).** projectd touches `<state>/heartbeat` on every on-time
  tick; `pp watchdog check` (below) is the only hang detector. There is no `systemd-notify`, no `Type=notify` and no
  `WatchdogSec`, so one code path is tested on Linux and macOS.
- **Linux (`pp watchdog install`):** `~/.config/systemd/user/pp@.service`:
  `Type=simple`, `ExecStart=<node> <pkg>/dist/projectd.js --project %i`,
  `Restart=on-failure`, `RestartSec=5`, `RestartPreventExitStatus=75 78`, `StartLimitIntervalSec=600`,
  `StartLimitBurst=5`, `TimeoutStopSec=90`, `KillMode=mixed`, plus `pp-watchdog@.timer` (`OnUnitActiveSec =
  watchdog.interval`) running `pp watchdog check --project %i`. Children run in their own scopes (03 §4.3);
  `KillMode=mixed` only matters for `pgid_only` children. `pp init` enables both; `loginctl enable-linger` is
  suggested, not run.
- **macOS:** LaunchAgent `com.pi-projects.pp.<id>.plist` (`KeepAlive: {SuccessfulExit: false}`, `ThrottleInterval
  10`) runs projectd; a second LaunchAgent `…watchdog.<id>` with `StartInterval = watchdog.interval` runs `pp watchdog
  check`.
- **`pp watchdog check`:** `status` over the socket with a 10 s timeout and the heartbeat mtime. Healthy → exit 0. If
  the socket answers nothing and the heartbeat is older than `watchdog.hang_after`, it reads the lock holder pid from
  `daemon_boots` (latest unclean row, identity-checked by pid start time), sends SIGTERM, waits 30 s, SIGKILL; the
  service manager restarts it, and `check` starts it too (D241). projectd down with an unclean boot row → start it; a clean stop is left alone (D242). The heartbeat and the action log are D243; the units and the injectable runner are D244. Every action is logged and leads to an operator notice at the
  next start (02 §4 step 10). Total outage with no service manager stays a documented gap (01 §5).
- **Clean shutdown (SIGTERM / `daemon.stop`):** stop accepting socket requests, cancel the tick, `stop_run` every
  child with `ChildHost.killTree` (D38), confirm reaps (≤ 90 s), mark `daemon_boots.clean=1`, close the lock DB last,
  exit 0. Interrupted runs resume at the next start (02 §4).

### 7.5 Packaging, install, upgrade (P59)

- **Install:** `npm i -g pi-projects`. Binaries `pp`, `projectd`. Node ≥ 22 (`engines`, checked again by `pp doctor`).
  Dependencies: `@earendil-works/pi-coding-agent` pinned **exactly** to `1.7.0` (checked at start, 03 §1.1),
  `better-sqlite3` (prebuilt binaries; the only native dependency), `smol-toml`, `typebox` pinned to pi's exact
  version (1.3.27, D79), `ulid`. The pi package (`-e <pp_pkg>`) ships inside at `dist/package/` with its own
  `package.json` `{"type": "module", "pi": {"extensions": ["./index.js"]}}`; its esbuild bundle keeps
  `@earendil-works/*` and `typebox` external, so they resolve to pi's own modules (pi's loader maps them,
  `loader.ts:44-48, 597-604`) and the package never carries a second pi API registry or `getAgentDir` (D79; CI greps
  the bundle for a pi-only symbol). projectd's bundle inlines `typebox`. System: git ≥ 2.30, `systemd-run` (Linux,
  optional), the search binaries pi's `grep`/`find` need (checked by `pp doctor`).
- **Isolation from the user's pi:** the bundled pi never reads `~/.pi/agent/settings.json`, extensions or skills; it
  shares only `auth.json` (and `models.json`) by symlink (03 §1.3). A user pi upgrade does not affect projectd.
- **Upgrade:** `npm i -g pi-projects@<v>`, then `pp daemon restart` per project (or wait for the next start; running
  projectd keeps the old code). On start: 02 §4 step 2 migrations (backup by `VACUUM INTO`, forward-only, one tx each,
  `user_version`; downgrade → exit 78). Migration hook: `migrations/NNNN-<name>.sql`, optionally with
  `NNNN-<name>.ts` exporting a synchronous `up(db)` run inside the same transaction for data fixes. `meta` stores
  package, pi and prompt versions; a change is audited and shown in the next catch-up summary. Children are never
  re-adopted (D29): threads resume with `--session` on the new pi; the coordinator rotates (D16). A pi pin change MUST
  be released only after S9 resume passes with sessions written by the previous pin; this runs as a CI job on every
  pin change (Fable FB28), not only as a release rule. Test, order and bump procedure: D257-D260. The `install-smoke` job
  runs the upgrade (`npm i -g` of the next version over a running install, then `pp daemon restart`) on both OSes;
  `packages/projectd/test/migration-fixture.test.ts` migrates the checked-in v1 fixture DB to head in `pnpm check`, so
  every new migration must keep that file migrating. Run `pp daemon restart` right after the install: children started
  by the old projectd load the new package, and its `pkg_version` must match projectd's.
- **Uninstall:** `pp watchdog uninstall --all`, `npm rm -g pi-projects`. State, worktrees and branches stay under
  `$XDG_DATA_HOME/pi-projects`; the README says how to delete them.

## 8. Eval hooks (from 06-evals §7)

### 8.1 Injectable clock (R-E1) and stable ids (R-E2)

All projectd time reads go through one `Clock {monotonicMs(), wallMs()}` from M1; no direct `Date.now`/`performance.now`
in `packages/projectd/**` outside it (lint rule; the pi package and the CLI use the real clock and take their
durations from `welcome.limits` and config). Test builds accept `PP_CLOCK=file:<path>`: the harness appends
`{"mono_ms":Δ,"wall_ms":Δ}` lines; projectd runs **one tick per line**. A line is one tick: Δ ≤ `clock.tick` and
`mono_ms = wall_ms` (lockstep), so it never trips gap detection (01 §6); a longer jump is a harness loop
(`advance("4h")` writes 480 lines). A line with unequal deltas is the way to simulate a suspend or an NTP step
(D78). The file clock starts at the real clock's values and moves only by the lines; projectd writes the number of
lines it has ticked to `<path>.ack`, so the harness can wait for them (`ClockFileWriter.settled()`); a malformed line
or a lockstep line over `clock.tick` is a harness bug and ends projectd (exit 70). Driver and writer:
`projectd/src/testing/clock-file.ts`. T2 test (M2-6): a 4 h lockstep advance runs 480 ticks and raises no `int.gap`,
one unequal line raises exactly one; with the timers (M8) it also fires the 1 h and 4 h reminders. `PP_CLOCK` reaches projectd
only; pi children and the package keep real time, so T2 shortens their timers through `welcome.limits` and short
`retry.*` values in the per-child `settings.json` (03 §1.3). Ids: every log record, trace item and socket view
carries the stable ids of §7.2; `pp eval` writes `eval_run_id`, `scenario_id`, `repeat` into `meta`.

### 8.2 Faux, chaos and fault points (R-E6, R-E7)

- **`pp-faux`** (D78; `packages/testing/pp-faux`, `@pp/faux`) is a pi extension that registers a provider with
  `pi.registerProvider(id, {api, baseUrl, apiKey, models: [{id, contextWindow, cost}], streamSimple})` (the
  pattern of pi's regression test 8964), so the per-child `settings.json` default model resolves to it and
  `get_state.model` is set. `registerFauxProvider` alone is not used: it puts a stream into pi-ai's API registry
  only. Its `streamSimple` is pp-faux's own, built on `createAssistantMessageEventStream`: it delegates normal steps to
  pi-ai's faux core (`createFauxCore`, one per call) but writes the scripted `usage` and `cost` onto the final `done`/`error` message (pi's faux replaces
  usage with an estimate and zero cost, `faux.ts:246-287, 513-524`), and implements `hang()` (rejects on
  `options.signal` abort), `hang_after(n)` (n text deltas, then no bytes until abort), `malformed()` (a stream
  that ends without a `done`/`error` event; S1: pi does not reject it, the run never settles and RPC `abort` does not
  answer, so only a kill recovers the child; it exercises the watchdog's kill path, not an error class) and `error(status)` (an `errorMessage` text that pi-ai's
  `isRetryableAssistantError` classifies as that status; S20a relies on it). Every `tool(...)` step passes an
  explicit `id`, so ids are stable for record → replay and `expect`.
- **`pp-chaos`** (D232; `packages/testing/pp-chaos`, `@pp/chaos`) injects faults into a real model's run: `hang`/`error` on
  the Nth provider request, and `hang`/`kill` on the Nth call of a tool. Both it and pp-faux are private
  workspace packages, never published; a test build adds them with `-e` when `PP_TEST_EXTENSIONS` names them (comma-separated: a known name such as
  `pp-faux` or `pp-chaos`, or an absolute path to a test fixture extension; anything else exits 78). Its plan is plain JSON,
  `{rules: [{provider: "hang"|"error", at, times?, status?} | {tool: <name>|"*", action: "hang"|"kill", at, phase?: "before"|"after"}]}`
  (`@pp/chaos/plan`). *Provider rules* cannot wrap `streamSimple` (the real provider's implementation is not reachable from an
  extension), so the extension registers only a new `baseUrl` for the active model's provider, pi's documented form for a
  proxy that keeps the upstream protocol: a local 127.0.0.1 HTTP proxy (`proxy.ts`) counts every request, answers the
  planned ones with no byte (`hang`, until the client gives up) or an HTTP error (`error`, default 503), and forwards the rest
  unchanged, credentials included, streaming the answer back. It is installed at the first event that names the model
  (`session_start`, `before_agent_start`), before the first request leaves. A provider that does not speak HTTP through
  pi's `baseUrl` (a websocket transport) is not reachable this way. *Tool rules* hook `tool_call` (`hang`: the call never
  returns until pi aborts it, which is what the per-tool rung R2 waits for; `kill`: `kill -9` of the child) and
  `tool_result` (`phase: after`: killed once the call has run, before pi records its result, so the effect exists and a
  resume must not repeat it). Counters are per owner and outlive the child, so a rule fires once, not once per respawn.
  **Placement (D232, as D78):** `PP_TEST_CHAOS_DIR=<dir>` holds one plan per owner (`coordinator.json`, `t<seq>.json`);
  before every spawn the spawn path copies it to `agents/<run>/chaos-plan.json` and links `chaos-state.json` to
  `<state>/testing/chaos/<owner>/state.json` (`stageChaosPlan`); a fired rule is appended to `chaos-log.jsonl` in the
  agent dir. A dry run on pp-faux keeps the tool rules and drops the provider rules (`withoutProviderRules`): pp-faux has no
  HTTP, and its script plays `hang()`/`error()` itself.
- **Script placement (D78, test builds only; a test-only exception to D24).** `PP_TEST_FAUX_DIR=<dir>` holds one
  script per owner: `coordinator.json`, `t<seq>.json` (registered by the harness, or by `pp eval` from a scenario).
  Before every spawn projectd copies the owner's script to `agents/<run>/faux-script.json` and links
  `agents/<run>/faux-cursor` to the per-owner cursor file `<state>/testing/faux/<owner>/cursor`. pp-faux reads the
  script from `getAgentDir()` when it loads and advances the cursor as each provider call starts (so a step that hung
  or wedged the child is consumed), so a respawn, resume or rotation continues the script where the dead child
  stopped. The copy and link are `stageFauxScript` in `@pp/faux/placement`, which the test build's spawn path (`prepareSpawn` in `projectd/src/host/spawn-spec.ts`, under `if (__PP_TEST__)`) calls; the owner is `coordinator` or `t<thread seq>`. `expect(...)` steps are a declarative JSON predicate
  DSL (`prompt_contains`, `prompt_lacks`, `prompt_lists_completed_calls`, `delivered_event_ids`, `system_prompt_contains`,
  `system_prompt_lacks`, `tool_result_contains`), never JS functions (`expectPrompt` in `@pp/faux/script`; semantics D127, D206).
  Tool-call args may use `$delivered`, `$delivered:operator`, `$delivered:other`, `$delivered.<n>` (event ids) and `$message`, `$message.<n>`
  (operator message ids, for `memory_set`'s `source_id`) in place of ids a live projectd assigns (D206).
- **Fault points (D78; the only definition: 02 §10 and 06 §2.2 cite this).** `PP_FAULT=<op>:<boundary>[@<n>][:<action>]`,
  comma-separated. `<op>` = an 02 §7.1 row kind (`dispatch`, `reply`, `thread_start`, `worktree_create`, `admit`,
  `shell_start`, `report`, `run_end`, `reap`, `files_put`, `push_send`, `snapshot`, `branch_push`, `decision`,
  `turn_end`, `tool_call` = the "DB tool call" row, D105; `satisfy` = the T-satisfy row of a due timer, D123); `<boundary>` ∈ `before_txn1 | after_txn1 | after_effect | after_txn2`; `@n` = the
  n-th occurrence (default 1). `<action>`: `kill` (default: `process.kill(process.pid, "SIGKILL")`, models kill -9;
  FS-3/4/7), `sqlite_full` (the next store write throws `SQLITE_FULL`, FS-16 and the M5 safe-mode test), `enospc` /
  `eio` (the effect at that boundary throws `ENOSPC` / `EIO`: `admit:after_txn1` covers agent- and session-dir creation,
  `worktree_create`, `snapshot` and `files_put` the rest; FS-16).
  Semantics (D141): `@n` counts one point and fires once; a duplicate point and `@n` is an error; `enospc` / `eio` throw
  at the boundary; `sqlite_full` fails the next `Txns` transaction with `SQLITE_FULL`. Wiring (D140): `Txns` fires the
  boundaries of every `tx` / `external` / `txn2` call; the site table is `FAULT_SITES` in `projectd/src/fault/spec.ts`.
  A release projectd exits 78 when `PP_FAULT` or `PP_BOOT_ID` is set (D142).
- **`PP_BOOT_ID=<str>`** (test builds) overrides the boot-id helper, so T2 can simulate a reboot for FS-7 and S17
  with `LocalChildHost`.
- **`PP_TEST_FETCH_LOOPBACK=1`** (test builds) lets `web_fetch` also connect to 127.0.0.1, so an eval scenario serves its
  page locally (D207); the address policy stays a constructor dependency (D110) and a release projectd exits 78 when it is set.

### 8.3 Trace export (R-E3)

`pp trace export` / `trace.export` emits JSON lines, ordered by `(time_unix_nano, seq)`:
`{schema_version: 1, seq, time_unix_nano, name, project_id, thread_id?, run_id?, run_gen?, dispatch_id?, event_id?,
op_id?, attributes}`. `name` values: `rpc.<type>` (from `logs/rpc-*.jsonl`), `state.thread`, `state.run`,
`state.coordinator` (`{from, to, cause}`), `wd.<rung>`, `op.<tool>` (`{status, class, replayed}`), `event.<status>`,
`message.out` (`{kind}`), `outbox.<status>`, `usage` (`{input_tokens, output_tokens, cache_tokens, cost_micros,
model}`), `audit.<action>`. Field names follow OTLP log conventions (`time_unix_nano`, `attributes`). The per-kind
attribute list, the tie order within a millisecond and the audit conventions behind `state.*`, `wd.*` and replayed
`op.*` are 02's event-schema appendix (02 §12, R-E4, D84); a breaking change bumps `schema_version`. `seq` is the
record's position in the export and `time_unix_nano` a decimal string (OTLP/JSON 64-bit encoding). Implemented by
`exportTrace` in `projectd/src/trace/export.ts`; the `pp trace export` verb and the `trace.export` method call it (M6-6).

### 8.4 Headless operator API (R-E8)

§3 is the documented API. The harness uses the same client library as `pp` (`pp/client`), without a TTY. Release and
test builds expose the same operator API: there is no TTY gate and no test token (D32 reversed, Fable FB17); ancestry
still applies.

### 8.5 Usage, labels, determinism, commands (R-E5, R-E9..R-E13)

Usage: one row per `turn_end` (01 §7), model via §7.3. Labels (R-E11): `messages.kind` = `reply.kind`; `run_label`
frames; dispatch `outcome`; audit `terminal_reject`, `nudge_fired`, `thread_start` vs direct answer derived from the
run's ops. Determinism (R-E13): every limit, `threads.max_running` and `digest.window` are project config (§6).
`pp stats` (release) computes 06 §3.1 code metrics over a window, text or `--json`. `pp eval run <scenario|--suite s>
[--repeats k]`, `compare --base <sha> --cand <sha> --suite <s> --repeats k`, `report`, `export <trial>` (test build):
a throwaway project and state dir per trial, torn down after, artefact bundle (store, session files, trace) kept.
Before `pp eval` exists (M2-M5), T2 tests create projects with the test-build helper
`createTestProject(dir, config)` (`projectd/src/testing`): registry row, state dir, `config.toml` with a faux model
map. Implemented as `createTestProject(dir, {projectId?, model?, toml?, lockstepClock?})` in
`projectd/src/testing/project.ts`: HOME and the XDG dirs under `dir` (the HOME's `~/.pi/agent/auth.json` is an empty
`{}`), a plain project root (`vcs = 'none'`), model `pp-faux/faux-1` for every role plus the token caps an unpriced
model needs (D7), and an `env` with `PP_TEST_FAUX_DIR`, `PP_TEST_EXTENSIONS=pp-faux` (plus `pp-chaos` and `PP_TEST_CHAOS_DIR` with `chaos: true`) and, with `lockstepClock`,
`PP_CLOCK=file:<dir>/clock.jsonl`. T2 children are spawned through the same path as production (`prepareSpawn` →
`LocalChildHost` → `RpcBackend`); the T2 runner is `pnpm test:t2` (`scripts/run-t2.mjs`).

### 8.6 Test hooks are impossible in a release install

- One compile-time constant `__PP_TEST__`, set by the bundler (`esbuild --define:__PP_TEST__=false` for release).
  Every hook (`PP_CLOCK` file driver, `PP_FAULT`, `PP_TEST_EXTENSIONS`, `PP_TEST_FAUX_DIR`, `PP_TEST_CHAOS_DIR`, `PP_BOOT_ID`, `PP_TEST_FETCH_LOOPBACK`, `pp eval`) lives under
  `src/testing/**` and is imported only inside `if (__PP_TEST__)`, so dead-code elimination removes it from the
  release bundle. Nothing is gated on an env var alone.
- The published package is built only by the release job; `src/`, `testing/`, `pp-faux`, `pp-chaos` are not in
  `files`. The release build reports `build: "release"` in `hello`, `welcome`, `projectd --build-info` and `pp doctor`.
- In release, projectd still checks for `PP_CLOCK`, `PP_FAULT`, `PP_TEST_EXTENSIONS`, `PP_TEST_FAUX_DIR`, `PP_TEST_CHAOS_DIR`, `PP_BOOT_ID`, `PP_TEST_FETCH_LOOPBACK`
  in its env and exits 78
  (`E_CONFIG` "test hook set in a release build") instead of silently ignoring them.
- **Proof, run on the packed tarball in CI (release blocker):** (1) the file list from `npm pack --dry-run` contains no
  `testing/`, `pp-faux`, `pp-chaos`; (2) the bundle contains 0 occurrences of the sentinel `__pp_test_sentinel__`
  (present in every testing module); (3) a smoke test installs the tarball, sets each test env var and asserts exit
  78, and runs `pp eval` and asserts exit 2; (4) `projectd
  --build-info` prints `{"build":"release","test_hooks":false}`.
- **Implementation (M9-4, D245-D248).** `pnpm check:pack` (`scripts/check-pack.mjs`; run by the CI `pack` job, not by `pnpm check`) does (1) and (2)
  on `npm pack` of `packages/pi-projects`, then runs `scripts/smoke-install.mjs`, which installs the tarball with
  `npm i -g --prefix <temp>` and does (3) and (4) on the installed `pp` and `projectd`, asserts the installed pi and
  pi-ai are exactly the pin, and runs `pp init` and `pp status`. A faux loop cannot run on a release build (D53), so
  the same script also installs a **test-build tarball** (same layout, `__PP_TEST__=true`, pp-faux at
  `dist/testing/pp-faux.js`) and runs `pp init`, `pp send --wait` answered by a real pi coordinator over pp-faux, and
  `pp daemon stop`. CI packs both once and runs the script alone on fresh `ubuntu-latest` and `macos-latest` runners
  (no repo `node_modules`). No step publishes or tags.

## 9. Resolved issues

| P-ID | Resolution | Where |
|---|---|---|
| P52 | Resolved: agent-channel and operator-socket framing, frame types, handshake, versioning (major in `v`, additive minors, `caps`), error shape; envelope fields are 02's `events` (origin enum, trust, dedupe) | §2, §3 |
| P53 | Resolved: 23 role tools (22 after the D47 cuts, plus `web_fetch`, D58) with schemas, results, errors, roles, terminal flag, identity fields, transaction | §1 |
| P55 | Resolved: 22 commands with flags, exit codes, human/`--json` output; chat view (pinned input line, long-poll); attach to a terminal thread refused; behaviour when projectd is down (start on demand, `--no-start`, read-only fallback) | §5 |
| P56 | Resolved: TOML, file locations, precedence, validation, defaults table, `pp config show --defaults` | §6 |
| P57 | Resolved: error catalogue with retryability; JSON logs with correlation ids; `pp logs`; crash ring | §7.1, §7.2 |
| P58 | Resolved here for the hooks (clock, faux, chaos, fault points, trace, headless API, release proof); test tiers T1-T5 and the pass bar (Must metrics) are 06-evals §2, §3; the "verified by" column and G → requirement trace go to prd rev 3 / plan | §8, 06 |
| P59 | Resolved: Node floor, native deps, pinned pi, isolation from the user's pi, upgrade with migration hook, uninstall | §7.5 |
| P60 | Resolved: glossary with table and lifecycle per term; "context compaction" only | §0 |
| P66 | Resolved: 1 KiB code limit + five lines guidance; model default enforced, override audited; coordinator reads rooted at project root, no `ls` (03 final); `ChildBackend`/`RpcBackend`/`FakeBackend` naming. Prd wording items (§3.8 heading, "peer credentials (platform-specific)") go to prd rev 3 | §1.3, §4 |
| P23 (watchdog) | Resolved (D50 reversed): one heartbeat file + `pp watchdog check` on both OSes; Linux `Type=simple` unit + user timer; macOS LaunchAgents; no `systemd-notify` | §7.4 |

**Decisions made here (for the orchestrator):** (1) TOML config; project file in the state dir, not the repo. (2)
`thread_close` added as a coordinator tool (01 T27 needs it; 03 §2.3 lacked it). (3) `reply.kind = outcome | info |
question | ack` fills `messages.kind`. (4) Operator socket reuses the agent-channel framing. (5) Watchdog: one heartbeat checker on both OSes (D50 as reversed by Fable FB18). (6) Version stamps as audit `run_stamp` (no DDL change).
(7) No `ping`/`pong` on the agent stream in v1 (D24 as amended). (8) Test hooks gated by the compile-time `__PP_TEST__` flag with
a tarball proof. (9) Node ≥ 22. (10) `threads.starts_per_24h`, a rolling window, unset (`none`) by default (D52 as amended, D276). (11) D41's
remote-pid branch is not built until D23 is accepted.

**Inputs for other docs:** 02 should list the `messages.kind` values of §0 in its DDL comment and own the R-E4
event-schema appendix that §8.3 cites; prd rev 3 takes the P66 wording items and the G → requirement trace (P58).

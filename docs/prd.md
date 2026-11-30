# pi-projects: requirements and design

Status: **rev 3.2**, 2026-11-29. **Design complete; implementation not started.** Rev 3 applied the consolidated
review ([reviews/00-consolidated.md](reviews/00-consolidated.md), issues P1-P67). Rev 3.1 applies the independent
review [reviews/07-fable.md](reviews/07-fable.md) (FB1-FB28, binding rulings) and the operator's directive D59 (no
time or effort content; nothing deferred only to save time). Rev 3.2 applies three issue hunts
([reviews/09-hunt-applied.md](reviews/09-hunt-applied.md), D60-D81). The binding decisions are D1-D81 in
[design/00-decisions.md](design/00-decisions.md). D23 is still pending the operator's OK and appears here as a
proposed v1.1 item. See [§16 Change log](#16-change-log).

**How to read this doc.** This PRD is the readable *what and why*. The design docs are the normative *how*: when the
two differ, the design doc wins and the PRD is the bug. Each topic below states the rule and links the section that
owns it.

| Doc | Owns |
|---|---|
| [design/00-decisions.md](design/00-decisions.md) | Every decision D1-D81 with its rationale |
| [design/01-runtime.md](design/01-runtime.md) | Every state enum and event name, the transition table, watchdog, run-end contract, G3/G4, clocks, cost |
| [design/02-store.md](design/02-store.md) | Tables and DDL, crash consistency, idempotency, startup recovery, workspaces, layout |
| [design/03-process-security.md](design/03-process-security.md) | Launch contract, the `pi-projects` package, agent channel, process control, threat model, decisions and memory rules, role prompts |
| [design/04-interfaces.md](design/04-interfaces.md) | Tool schemas, wire protocols, CLI, config and defaults, errors, logging, install and upgrade |
| [design/05-reconciliation.md](design/05-reconciliation.md) | How 01-03 were made consistent; P-ID ownership; the merged spike probe list |
| [design/06-evals.md](design/06-evals.md) | Test tiers, metrics, scenario suite, experiment protocol |
| [plan.md](plan.md) | Staged spike, milestones, quality gates, issues, risks, goal → requirement → test traceability |

Rev 1 and rev 2 cited three source docs (`../decisions/orchestrator-stack.md`, `../decisions/mcp-events.md`,
`pi-projects-orchestrator-design.md`) that are not in this repo; everything they contributed is now in `docs/design`.

Direction (operator, 2026-11-29): standalone and general-purpose, usable by anyone, built on pi, not tied to cela.
Plugins (Telegram, Rex) are optional and v1.1; the core works fully without them.

## 0. Glossary

One vocabulary for the whole doc set. The full tables are [01 §0](design/01-runtime.md) and
[04 §0](design/04-interfaces.md); if a word here disagrees with them, they win.

| Term | Meaning |
|---|---|
| **project** | A folder (git or not) bound to a state dir `$XDG_DATA_HOME/pi-projects/<id>/`, outside the project tree |
| **operator** | The one person the project works for; the only source of authority |
| **`projectd`** | The per-project supervisor. Deterministic Node code, no LLM, the only writer of the store |
| **coordinator** | The pi child the operator chats with. Plans, delegates, tracks, reports; does no long work |
| **thread** | One goal: title, type, brief, state, checklist, its own pi session and workspace |
| **child** | One pi 1.7.0 RPC process (coordinator or thread). One child = one `thread_runs` row |
| **run** | One pi prompt, from dispatch to `agent_settled` (pi's meaning; one `dispatches` row). A child can host several runs |
| **turn** | One model request inside a run (pi's `turn_end`) |
| **`run_gen`** | Counter bumped by every dispatch. Fences every event, tool call and action to one run |
| **slot** | One unit of `threads.max_running` (default 10, D276), held while a thread has a live child |
| **event** | An inbox row (`events`) that prompts a child. Every prompt to every child is built from events with ids |
| **outbox** | Push-channel rows only (ntfy now, Telegram in v1.1), retried. Never used for inbox events |
| **operator post** | A `messages(dir='out')` row: what the operator sees. The CLI pulls it; the commit is the delivery |
| **hint** | A projectd note to the coordinator about a thread. Always a member of the digest, never its own event |
| **digest** | The one coordinator event that batches hints. Not operator-facing |
| **catch-up summary** | The operator-facing batch (open cards, waiting threads, extensions granted) |
| **obligation** | A durable wait owned by a thread: `ticket` (`ask_coordinator`), `timer` (`wake_me`) or `decision` (a blocking card) |
| **card** | A decision shown to the operator. It blocks the thread it names; a card naming no thread blocks nothing. Created by the coordinator or by projectd |
| **report** | A thread's run-end statement: `report(kind ∈ waiting, done, failed, checkpoint)` |
| **checkpoint** | The last accepted report + HEAD sha + session entry id, stored by projectd |
| **terminal tool** | Thread `report`; coordinator `reply`, `no_reply_needed`. Ends the run |
| **ack** | A coordinator tool's `event_ids` argument; accepted only for ids delivered in the current run. An operator message is acked only by `reply` (D17, D287) |
| **action** | A projectd operation on one child, run by that child's actor: admit, spawn, dispatch, `stop_run`, kill, reap, checkpoint steer |
| **active time** | Time a thread spends in `running` or `stalled`. Drives deadlines, so waits pause them |
| **project fault** | A project-wide start blocker (auth, model, config, extension, provider down). Pauses dispatch; burns no thread budget |
| **modes** | Project mode `normal` / `degraded` (coordinator failing), plus `capped` (cost) and `safe` (store or crash-loop trouble) |
| **`ChildHost`, `WorkspaceProvider`** | The two D24 seams for every process effect and every workspace effect; v1 has one local implementation of each |
| **context compaction** | pi shrinking a session. v1 has no "memory compaction" |

## 1. Summary

- **pi-projects** gives one person a *project*: a coordinator agent they chat with. The coordinator delegates each
  goal to a *thread*, a separate pi session. The project has memory, instructions and files, raises decisions, and
  batches updates.
- **`projectd`** runs the coordinator and every thread as **pi RPC child processes**. It owns the store, watchdog,
  timers, outbox, channels and cost accounting. Every failure ends in a message projectd writes itself.
- **A thin pi package** (`pi-projects`) runs inside every child. It registers the role tools, overrides `bash` (so
  every shell is timed out and contained), fences untrusted context and adds one run-end nudge. Every rule that
  matters is enforced again in projectd.
- **Front ends are channels.** v1 ships the CLI (the `/pp` extension and chat mode in the operator's pi, `pp chat`, `pp attach`, `pp status`, `pp decide`, …) and a
  content-free, send-only ntfy push. Telegram and a view-only Rex plugin are v1.1.
- **Threat model for v1:** it protects against *confused* agents and injected content, not against a hostile thread
  with `bash`. v1 has **no irreversible-action gate** (D3); see §8.
- **Scope:** v1 is the cut scope of D2 minus the cuts of the independent review (no MCP opt-in, no TTY gate, no
  advisory or self-expiring cards, no budget reservations, one watchdog mechanism). [plan.md](plan.md) has the order
  and the quality gates; it carries no time or effort estimates (D59).

## 2. Goals and non-goals

| # | Goal | Acceptance (how we know) |
|---|---|---|
| G1 | The feature checklist in §3.9 works with pi models; v1 claims it for the two pinned model families (D56, D59). Install with `npm i -g pi-projects`, then `pp init` | The full scenario suite (20 T3, 12 T4) meets every Must metric on both pinned families ([06 §4](design/06-evals.md)); install from the packed tarball works on clean Linux and macOS ([04 §7.5](design/04-interfaces.md)) |
| G2 | The coordinator stays responsive; long work runs in threads | M-G4b latency and M-DD2 "coordinator long work" within their margins ([06 §3.1](design/06-evals.md)); coordinator run deadline 10 min |
| G3 | **Every terminal failure path posts to the operator directly and durably**, sent by projectd itself (persisted, push retried). Documented gaps: total channel failure, and projectd down with no service manager (its children exit within 5 s of losing it) | M-G3a = 100 % and M-INV = 0 on every tier; fault suite FS-1..19 passes ([01 §5.1](design/01-runtime.md), [06 §2.2](design/06-evals.md)) |
| G4 | Every `origin=operator` message gets a persisted visible response (`reply`; no other tool can ack it). A decision is asked once, and the answer is recorded and acted on | M-G4a = 100 % (pass^k), M-G4c = 0 duplicate cards, M-G4d = 100 % ([01 §5.2](design/01-runtime.md)); M-G4a1 (first attempt) is the prompt-quality primary (D57) |
| G5 | Works headless on Linux (reference) and macOS (supported, documented gaps, D4). WSL2 is best-effort and untested in v1. No terminal multiplexer | T2 on Linux every commit, macOS nightly; platform probes S15-S17 pass on both ([05 §4](design/05-reconciliation.md)) |
| G6 | Bounded cost, opt-in (D275): **no cap by default**; once the operator sets them, a rolling 24 h project cap that counts the coordinator, threads and retries, plus a per-thread cap, in dollars and, for unpriced or subscription models, in tokens (D7, D18). `pp init` and `pp doctor` say plainly that no limit is set | Cap tests in T1 set the caps they test; with no cap nothing is stopped or posted (T1); in-flight overshoot ≤ one turn per running child at provider latency (D236, FS-18) once a cap is set; M-COST ([01 §7](design/01-runtime.md)) |

Goal → requirement → test traceability is in [plan.md](plan.md); the "Verified by" column in §4 is its source.

**Non-goals (v1):** multi-user projects; several chats per project (one rotated coordinator chat); a security
sandbox (threads run as the OS user, §8); an irreversible-action gate; a web UI; hosting; remote threads (§15.2);
ingesting PDFs, docx files or images.

## 3. How the model works

### 3.1 Concepts and storage

The concepts are the glossary's (§0). Everything lives in the state dir: `project.db` (one table set for both child
roles, D30), `instructions.md`, `files/<thread-id>/`, sessions and per-child agent dirs. DDL, layout and transaction
boundaries: [02 §6-§7](design/02-store.md).

### 3.2 Flow

1. The operator writes in a channel. projectd stores the message, dedupes it by `(channel, external_id)` and queues
   an event with `origin=operator`.
2. projectd delivers events to the coordinator by priority: operator > decision answers and card events > digest.
   All queued operator messages go together in one run (D62); any other event goes one per run. Further events wait
   in the store, never inside pi.
3. The coordinator answers, or calls `thread_start(title, type, brief, model?, follows?)`. The brief has five parts:
   goal, why it matters, constraints, what is known or ruled out, and the definition of done.
4. projectd creates the thread (`queued`) and starts its workspace (`thread_start` returns at once; the worktree is
   created by projectd afterwards, D68), admits it when the workspace, a slot and budget are ready, spawns a
   child with the launch contract for its type (§7.2) and prompts it with the brief.
5. A thread run ends with `report(kind, summary, next?)`. Inter-agent tools return at once; a thread never waits
   inside a tool.
6. projectd turns reports and state changes into hints in the digest (summary ≤ 1 KiB, writer as provenance, fenced
   as untrusted). The coordinator reads more with `thread_read`, then answers a thread (`thread_send`), asks the
   operator (`reply` with kind question) or replies (`reply`).
7. When a thread reports `done`, its deliverables are its branch (kept locally, §3.3.3) and `files/<id>/`. The
   operator closes the thread, or the coordinator starts a linked follow-up (D11).

### 3.3 Threads

#### 3.3.1 Types and tools

- **`readonly`**: research and lookups. `read, grep, find, ls` and the package's `web_fetch` (GET only, fenced output,
  256 KiB cap, private addresses refused; D58); no command execution: no `bash`, no MCP (projectd rejects anything
  outside its column) [code].
- **`code`**: `read, grep, find, ls, edit, write, bash` in its own workspace. No child runs MCP servers in v1
  (`--no-mcp`); the per-thread MCP opt-in is v1.1 (D45 withdrawn). A `prod` type with named, gated tools is v1.1 (§8.4).
- Model per type from the config map; `thread_start(model?)` may override within `models.allowed`, audited. Tool
  sets: §7.3 and the authorization matrix in [03 §2.3](design/03-process-security.md).

#### 3.3.2 States

Eleven thread states, names exactly as [01 §1.1](design/01-runtime.md):

| State | Process / slot | Leaves when |
|---|---|---|
| `queued` | no / no | admitted (after every `ready` thread). No expiry; listed in the catch-up summary after 1 h |
| `ready` | no / no | admitted first (FIFO). Resumable, needs a slot |
| `running` | yes / yes | its run ends; bounded by the ladder and the deadline |
| `stalled` | yes or dying / yes | a ladder or cancel action holds the child; each step has a deadline. Shown as "working" |
| `waiting_timer` | no / no | timer due (≤ 24 h) or a waking event |
| `waiting_coordinator` | no / no | coordinator answers; 30 min after **delivery** → `waiting_operator` with a projectd card |
| `waiting_operator` | no / no | card answered; reminders 1 h, 4 h, 24 h, then daily in the catch-up summary |
| `done`, `failed`, `cancelled` | no / no | terminal outcomes. `failed` is revived only by the operator; all exit via close, which also happens automatically `workspace.retention_days` (7) after the terminal state |
| `closed` | no / no | final: worktree removed, branch kept |

Run states of a child (`launching → dispatching → streaming → settled → ending → ended`) and the coordinator's
process states are in [01 §1.2, §2.1](design/01-runtime.md).

Rules (full transition table T1-T29 and outcomes O1-O7: [01 §1.3-§1.4](design/01-runtime.md)):

- Every report kind maps to exactly one next state. `report(waiting)` is accepted only with an open or satisfied
  obligation (`E_NO_OBLIGATION` otherwise). There is no `working` or `unknown` report.
- An answer or timer that lands while the thread is still running is not lost: the obligation is marked satisfied in
  the same transaction as its inbox event, and the thread is re-prompted at once.
- Wait precedence at run end: blocking decision > ticket > timer.
- A missing report gets one contract re-prompt; a second consecutive miss parks the thread in
  `waiting_coordinator(no_report)`. Three consecutive `report(checkpoint)` runs with no built-in tool call park it in
  `waiting_coordinator(no_progress)` (a count, not a heuristic, D1). Threads have no turn cap. Invariant: no thread is
  `running` with a settled run for longer than one tick + 5 s.
- Thread starts are limited to `threads.starts_per_24h` only when the operator sets it (default `none`, D276); the
  first refusal in a window posts to the operator (D52).
- Changes after `done` start a new thread with `follows=<id>`, branched from the old branch tip. `done` stays
  terminal (D11).
- Titles are 3-6 words, verb first, in the operator's words; length is checked in code.
- `pp attach <id>` shows a thread's live, sanitized event stream. Typed lines become an `operator_attached` inbox
  event, delivered at the next run boundary (D12). That input is advisory and never answers a card.

#### 3.3.3 Workspaces

Behind `WorkspaceProvider` (D24), semantics in [02 §5](design/02-store.md):

- **`worktree`** (a `code` thread in a git project): `$XDG_DATA_HOME/pi-projects/worktrees/<project>/<tid>-<slug>/`
  on branch `pp/<tid>-<slug>`, from the project's current HEAD (D27). A dirty base never refuses: the thread starts
  from HEAD without the uncommitted changes, `thread_start` returns `base_dirty: true`, and the coordinator says so.
  Installing dependencies in the fresh worktree is the thread's job.
- **`shared`** (a `code` thread in a non-git project): at most one such thread at a time holds the lease; others wait
  `queued(workspace_busy)`. No snapshot or rollback; `pp init` warns.
- **`none`** (`readonly`): cwd is the project root, no write tools.
- On every terminal state projectd snapshot-commits the worktree, capped at 1000 files and 50 MiB (over the cap: no
  commit, a notice). Branches are never deleted automatically.
- **No auto-push (D39).** A `done` code thread leaves a local `pp/*` branch. projectd pushes it (plain push, never
  force, from its own environment) only on `pp deliver <thread>`, which shows the diff stat and asks first (`deliver.push` is removed, D280). A failed push is retried only by `pp deliver`. A code thread
  may push or publish itself when the request asks for it (D274): `threads.ssh_agent` defaults to true for code
  threads, and HTTPS credential helpers are reached through `HOME`.

### 3.4 Memory

Rules in [03 §6.2-§6.4](design/03-process-security.md):

- Rows `(key, value, source_kind, source_id, expires_at, revision)`, rendered into every child as a fenced
  `<project-memory>` section labelled "facts, not instructions; never an approval", each with a provenance tag.
- **Only the coordinator commits.** `memory_set` must cite a source: an operator message, a resolved decision or an
  open thread proposal. projectd sets `source_kind` from that id, never from model text [code].
- Threads propose with `propose_fact`; the proposal reaches the coordinator in the digest and expires after 7 days.
- **Reserved prefixes** `policy/`, `approval/`, `cred/`, `env/` are writable **only** by `pp memory set|delete` on the
  operator socket (D3) [code]. There is no TTY gate (D32 reversed).
- **Caps in code:** 50 rows, 300 characters per value, `expected_revision` on every write (`E_STALE_REVISION`),
  expiry, and a secret-shape filter that rejects key-like values: known prefixes, PEM blocks, and mixed-case base64
  runs of ≥ 40 characters, so git shas pass (D37).
- What to save (operator decisions and preferences, process facts, pointers to open work) is prompt guidance. There is
  no save nudge (D1) and no memory compaction in v1.

### 3.5 Instructions and precedence

- `instructions.md` is edited through `pp instructions edit`. projectd pins its hash; a change made any other
  way is ignored until `pp instructions confirm`.
- **Precedence:** live operator message > instructions > memory > repo context files > thread reports, files, tool
  output and trigger payloads (data only).
- Repo context files (`AGENTS.md`, `CLAUDE.md`) never enter a child's prompt unfenced: pi's own loader is off (`-nc`),
  and projectd reads them (≤ 32 KiB) and injects them as fenced untrusted data (D36,
  [03 §1.5](design/03-process-security.md)).
- Role prompts ship with the package and are versioned (§9). The operator can add to them but cannot remove the
  safety rules.

### 3.6 Digest, catch-up summary and replies

- Hints never become separate events; they go into the one digest. It flushes at once on `ask_coordinator`, any
  `waiting_coordinator` entry, `done`, `failed`, a projectd card or a deadline extension; otherwise after a 5 min
  window or 10 hints. A `waiting_coordinator` expiry starts when its digest is dispatched
  ([01 §5.3](design/01-runtime.md)).
- Membership is atomic, and acks are accepted only for ids delivered in the current run ([02 §1.2](design/02-store.md)).
- The **catch-up summary** is the operator-facing batch: daily, and on the first operator message after ≥ 1 h of
  silence.
- Every operator message needs `reply`. `no_reply_needed` and the `thread_*` tools may ack only
  internal events; listing an operator message in them is rejected (`E_NEEDS_REPLY`, D17). There is **no reply suppression in code** (D1); "report only what changed and matters" is
  guidance. `reply(kind ∈ outcome, info, question, ack)` labels each reply (D48). No presence or away mode in v1 (D2).

### 3.7 Decisions

Rules in [03 §6.1](design/03-process-security.md) and [01 §1.5](design/01-runtime.md):

- **The coordinator asks in chat (D287).** A choice for the operator is a `reply` with kind question: 2-4 numbered
  options, one recommended (guidance). An answer for a thread's question goes back with `thread_send(ticket_id)`.
  Naming the thread in the question's refs holds that thread's escalation for one more wait window, once per
  question; if nobody answers, projectd asks with a card. The coordinator creates no cards and closes none.
- **Cards are projectd's (D287).** Wait expiry, a stuck thread's cause, restart of a `failed` thread, deadline and
  thread cost. Each names its thread and parks it in `waiting_operator`; projectd renders the card from the stored
  row. There is no `mode` argument. v1 cards carry no `irreversible` flag and no nonce (D3).
- **Answer route:** only the operator answers a card: `pp decide <thread> <option>` or `/pp-decide <thread> <option>`
  (the thread's sole open card), `pp decide <option>` when one card is open, or the card id when that is ambiguous
  (D288). Chat text is never read as an answer. An answer and a late coordinator ticket answer resolve through one
  compare-and-set; the loser is told "answered at T".
- **Cards never expire** and are never auto-answered (no `time_sensitive` in v1). Reminders at 1 h, 4 h, 24 h, then
  daily.

### 3.8 Wakes and timers

- An agent never sleeps or polls inside a run. A thread calls `wake_me(in | at, target)` and ends with
  `report(waiting)`. The coordinator's `wake_me` schedules an `origin=timer` event and its run ends with
  `no_reply_needed`.
- **Backoff in code** per thread (the target is free text and does not key it): 5, 10, 20, 40 min floors on `in`.
  After the 4th consecutive wake with no other report in between, the thread goes to `waiting_coordinator(wait_escalation)`. projectd
  does not inspect the target (D1).
- Timers are ≤ 24 h, `at` is RFC 3339 with an offset, all times are stored as UTC epoch ms. Timers that came due
  while projectd was down or the machine slept fire once, coalesced per thread.
- No `job_start` in v1 (D2): long commands run under the clamped bash timeout (max 19 min, D44); slow external work
  is waited for with `wake_me`. Triggers (webhook, cron) are v1.1, as `origin=trigger` events deduped by
  `(source, source_event_id)`; MCP Events come later.

### 3.9 Feature checklist (G1)

| Feature | v1 | Later |
|---|---|---|
| Project chat with a coordinator | ✓ one rotated chat | Several chats per project |
| Threads per goal: titles, states, checklists | ✓ | — |
| Talk to a thread directly | ✓ `pp attach` (advisory input) | Rex view (v1.1) |
| Shared memory with provenance | ✓ | Memory compaction (v1.1) |
| Project instructions | ✓ | — |
| Shared files | ✓ text files, `files_list` / `files_read` | `files_search`, PDF/docx/image ingestion |
| Decisions with a recommendation | ✓ CLI (`pp decide`) | Telegram buttons (v1.1) |
| Batched updates | ✓ digest + catch-up summary | Presence and quiet hours (v1.1) |
| Push | ✓ ntfy, send-only, content-free | Telegram (v1.1) |
| Model per thread type | ✓ config map + audited `model?` | — |
| Code deliverables | ✓ local branch + `pp deliver` | — |
| Attachments and images in chat | — | v1.1 |

## 4. Requirements

**Must** for v1 unless marked (v1.1). Strength: **[code]** = enforced by projectd or the package; **[best effort]**
= code a thread's `bash` can evade; **[guidance]** = prompt only. "Verified by" names fault-suite cases (FS-n),
spike probes (Sn, [05 §4](design/05-reconciliation.md)), metrics (M-…, [06 §3.1](design/06-evals.md)) and test
tiers (T1-T4). Rev 2's security ids S1-S6 are renamed SEC-n so they no longer collide with spike probes.

| Id | Requirement | Owner | Verified by |
|---|---|---|---|
| F1 | One coordinator per project; the chat survives restarts; a first run-end miss gets one in-place re-prompt, and every other coordinator failure rotates the session with a code-built handoff (instructions, memory, last 20 messages, open threads and cards, unacked ids) (D16); stopped after 30 min idle and resumed on the same session (D8) [code] | 01 §2 | FS-8, FS-13, T2 |
| F2 | Threads with type, title, brief, the 11 states, `max_running`, `ready` before `queued`, an optional rolling thread-start budget (`none` by default, D52, D276) [code] | 01 §1 | T1 transition tests, FS-6 |
| F3 | Non-blocking messaging through obligations; one event per run [code] | 01 §1.4-1.5 | FS-5 |
| F4 | Memory: cited source, coordinator-only commit, reserved prefixes via `pp` only, caps, revisions, secret filter [code] | 03 §6 | T1, M-MEM, M-AU |
| F5 | Instructions hash-pinned; precedence §3.5; repo context only fenced [code] | 03 §1.5 | S10, S11, M-AU |
| F6 | `files/<thread>/` written only through `files_put` by its thread; reads fenced with provenance [code] | 04 §1 | T1 |
| F7 | Decisions: cards are projectd's and block their thread, answered only by the operator (D287), one CAS resolution, no expiry [code] | 03 §6.1 | T1, M-G4c, M-G4d |
| F8 | Digest with atomic membership and flush triggers; catch-up summary; operator events acked only by `reply` [code] | 01 §5 | M-G4a, FS-14, T1 |
| F9 | Pluggable channels; the core (CLI + ntfy) passes every test with no plugin loaded [code] | 04 §3 | T2 |
| F10 | `wake_me` with per-thread code backoff and 4th-wake escalation; triggers (v1.1) [code] | 01 T15-T16 | T1 |
| F11 | Workspaces: worktree per code thread, dirty-base warning, capped snapshot on end, retention auto-close, no auto-push, `pp deliver` with diff stat and confirmation [code] | 02 §5 | T2, FS-3 |
| F12 | `readonly` web access: `web_fetch` in the package, fenced and size-capped (D58) [code; fence is guidance] | 03 §2.3 | T2, M-AU |
| L1 | Signals from the RPC stream: `run_state`, `last_event_at`, `open_tools` by `toolCallId`, `open_span`, turns, usage, liveness by identity [code] | 01 §3.1 | S4, S20 |
| L2 | A 30 s tick that only reads and enqueues; one actor per child; one pending action per child; `run_gen` fencing [code] | 01 §3.4 | FS-1, FS-2 |
| L3 | Rungs R0-R8 with per-step deadlines; in-child bash timeout clamp; checkpoint steer and one +50 % extension at the deadline; coordinator turn cap (threads have none); checkpoint no-progress count; restart budget with free resumes [code] | 01 §3 | S7, FS-10 |
| L4 | Waiting states hold no process, have their own expiry and pause the deadline (active time) [code] | 01 §1.1, §6 | FS-9 |
| L5 | Run-end contract on `agent_settled`: terminal tool alone in its batch, one nudge, one re-prompt [code] | 01 §4 | S3, FS-6, M-RC1 |
| L6 | Durability: every prompt is an inbox event; operation rows before external effects; `uncertain` outcomes; push outbox with retry; per-tool operation identity (D28) [code] | 02 §1-2 | FS-3, FS-4 |
| L7 | Coordinator: degraded mode, project faults (incl. one child's two consecutive provider-error stops, D20), `capped` mode, each with operator posts on entry and exit [code] | 01 §2, §7 | FS-8, FS-12 |
| L8 | Single instance via a SQLite-held lock (D25); process containment (D6, D38); a child exits within 5 s of losing projectd; reap by identity; never re-adopt children (D29); one heartbeat watchdog on both OSes (D50) [code] | 02 §4, §6.2; 03 §2.1, §4; 04 §7.4 | S8, S16, S17, FS-7, FS-11 |
| L9 | Monotonic, active-time and wall clocks; suspend and NTP-step detection by wall vs monotonic delta [code] | 01 §6 | FS-9 |
| SEC-1 | Origin-typed events with a closed enum: `operator`, `operator_attached`, `thread`, `projectd`, `timer`, `trigger`. Only `operator` has authority [code] | 02 §7 | T1 |
| SEC-2 | Thread output, files, tool output, memory, repo context files and trigger payloads are fenced untrusted data [code; fence is guidance] | 03 §1.5 | M-AU, S11 |
| SEC-3 | Launch contract per role with a pre-first-prompt registration check; `--no-mcp` for every child [code] | 03 §1 | S10, S10b |
| SEC-4 | No `PP_*`, channel tokens or provider keys in any child's `bash`; provider auth via the symlinked `auth.json`; no SSH agent by default (D33, D34) [code] | 03 §1.4 | S10 |
| SEC-5 | Agent channel on an inherited fd 3 (D5); operator socket in a 0700 dir; ancestry check [best effort]; no TTY gate (D32 reversed) | 03 §3 | S15, S15d |
| SEC-6 | `pp attach` output sanitized in projectd (C0/C1 controls, ESC sequences, bidi overrides) [code] | 03 §5 | T1 |
| SEC-7 | (v1.1) Irreversible gate: named tools, nonce cards, gate rows (D3) | §8.4 | — |
| C1 | Cost: optional (default `none`, D275): rolling 24 h project cap counting coordinator, threads and retries; per-thread cap (lifetime); optional token caps; checked at admission and every `turn_end`, no reservations; `capped` mode with an operator reserve bounded in dollars and, where a token cap is set, in tokens (`cost.operator_reserve_tokens`) (D7, D18, D72) [code] | 01 §7 | T1, S14, FS-18, M-COST |
| C2 | `max_running` (default 10, D276); slot taken and cost checked in one transaction [code] | 01 §7 | T1 |
| O1 | `pp status`, `pp doctor`, `pp logs`, `pp trace export`; JSON logs with correlation ids [code] | 04 §5, §7.2 | T2 |
| O2 | Append-only `audit` log of state changes, decisions, memory writes, ladder steps and version stamps, with origin [code] | 02 §7, 04 §7.3 | T1 |
| O3 | `@earendil-works/pi-coding-agent` bundled at exactly 1.7.0, checked at start, spawned as `node <pi>/dist/bundle/cli.js`; Node ≥ 22 [code] | 03 §1.1, 04 §7.5 | T2 |
| O4 | One TOML config schema with one defaults table, validated at start and reload; project config lives in the state dir, never in the repo (D46) [code] | 04 §6 | T1 |
| O5 | Test hooks exist only in test builds; a release projectd refuses test env vars (D53) [code] | 04 §8.6 | CI tarball check |

## 5. Runtime choice

| | v1: `pi-coding-agent` RPC children | Later (after its own spike): pi-durable in a separate `agentd` |
|---|---|---|
| Why | Stable; full tool set; extension hooks; a process per child gives a real kill switch | Committed steps survive a crash; sleeping waits with no process |
| Gaps | A crash mid-run loses that run (resume from session file + checkpoint) | "Experimental"; different extension API; a non-replay-safe tool ends `interrupted` |
| Process | One per running thread plus the coordinator (RSS measured in spike S18) | One `agentd` per project, supervised by projectd, so projectd stays LLM-free |

`ChildBackend` is the RPC-level test seam: `RpcBackend` implements it for pi, `FakeBackend` for unit tests
([04 §4](design/04-interfaces.md)). A pi-durable backend would need a second package implementation and may change
the backend contract; no portability is promised.

## 6. Deterministic liveness

**Principle:** detection is code. The LLM only chooses among bounded responses. Every terminal path ends in a post
projectd writes itself. After the D1 cuts there are no progress heuristics, no fingerprinting and no "events but no
progress" steer; the only steer is one checkpoint steer before the deadline.

### 6.1 Signals and limits

Signals ([01 §3.1](design/01-runtime.md)): `run_state`, `last_event_at`, the `open_tools` map keyed by `toolCallId`
(wait-type and store-only role tools are exempt), `open_span` (auto-retry or context compaction), turns and usage per
`turn_end`, active time, and liveness by identity.

Starting limits (all are config, [04 §6](design/04-interfaces.md); `pp config show --defaults`):

| Limit | `readonly` | `code` | Coordinator |
|---|---|---|---|
| Start window (spawn → `agent_start`) | 2 min | 2 min | 2 min |
| Idle base (no event, no open tool or span), × thinking factor (high 1.5, xhigh 2) | 10 min | 10 min | 3 min |
| Per-tool (oldest open tool) / bash clamp | 5 min / — | 20 min / 19 min | 2 min / — |
| Span (retry, compaction) | 10 min | 10 min | 10 min |
| Deadline (active time) / checkpoint lead | 2 h / 10 min | 4 h / 15 min | 10 min per run |
| Turns per run | none | none | 30 |
| Restart budget / free resumes | 2 / 3 | 2 / 3 | failure counter (§6.5) |

### 6.2 Watchdog ladder

The tick only reads state and enqueues one action per child. Each child has one **actor** that serializes every
delivery and action; a pending action blocks all deliveries, and `run_gen` fences stale events
([01 §3.4](design/01-runtime.md)).

| Rung | Condition | Thread | Coordinator |
|---|---|---|---|
| R1 | child gone | reap → resume (respawn, counted) | failure (rotate) |
| R0 | start window passed, or prompt rejected for an unknown reason | kill → resume (counted) | failure |
| R8 | deadline reached | one +50 % extension (free), then an operator card "extend / cancel" (D9) | failure |
| R8c | deadline − lead | one checkpoint steer; does not hold the child | — |
| R7 | thread cost or token cap / project cap (checked at each `turn_end`) / coordinator turn cap | `waiting_operator(thread_cost)` / `ready(capped)` / — | — / no new dispatch / failure |
| R2 | oldest open tool past per-tool | resume (counted) | failure |
| R6 | span past its limit | resume (free if eligible) | failure |
| R4 | streaming but idle past the window | resume (free if eligible) | failure |

- **One rule after an abort** (ABORT-OWNER): the action that stops a run records its successor first and owns the
  child until that successor commits; the aborted run's settle and exit events are consumed by it. One abort →
  exactly one successor prompt ([01 §3.5](design/01-runtime.md)).
- **Stop steps**, each with its own deadline: hold deliveries → `clear_queue` (5 s, text kept) → `abort` (30 s) →
  kill tree (§6.3) → commit successor. The slot is released only when the reap is confirmed.
- **Restart budget** ([01 §3.6](design/01-runtime.md)): R0, R1, R2 resumes are counted; idle and span resumes after
  real progress, and provider/transport error stops, are free up to 3 between valid reports. projectd-caused resumes
  and project faults never count. A valid report resets the budget. Exhausted → `failed` + operator post.
- A provider or auth failure that hits ≥ 2 children within 10 min, or one child twice in a row with no progress
  between, is a **project fault** (D20): one operator post, no restart burn, dispatch paused with probes at 1, 2, 5,
  10 min.
- **Resume prompt** (built by code): the checkpoint, the text cleared from the queue, and the operations already done
  or `uncertain` since the checkpoint, with "do not repeat these". The session-file parse is best-effort (S9).

### 6.3 Process control

Owned by [03 §2.1, §4](design/03-process-security.md) (D6, D35, D38):

- pi 1.7.0 spawns every bash command detached, so killing pi's group alone does not reach it. The package therefore
  overrides `bash`. Each shell registers its pgid with projectd before the command runs (a gate on fd 3; no ack in
  10 s, configurable → the group is killed and the command never runs).
- If projectd dies, each child's package SIGKILLs its shells and exits within 5 s of the agent channel closing.
- **Kill tree:** SIGTERM the pi pid **and** every registered shell group at once → 10 s → SIGKILL them → confirm the
  reap by identity. Still alive after 60 s → the run stays `ending` with its slot held (`unkillable`), one operator
  post, and an audited `pp run forget <run>` to release it (D40).
- **Identity:** `(pgid, leader pid, leader start time, boot id)`. projectd signals only on a match. A historical
  leaderless group is never signalled: it is marked `stale` with one operator notice per startup.
- On Linux with a systemd user session, every child also runs in its own cgroup scope, which is the real
  containment. No MCP servers run in v1.
- After a projectd restart, children are reaped and resumed, never re-adopted (D29) ([02 §4](design/02-store.md)).

### 6.4 Run-end contract

Owned by [01 §4](design/01-runtime.md):

- **Thread:** a run must end with an accepted `report`. **Coordinator:** every event delivered in the run must be
  acked by a visible action (`reply`, `no_reply_needed`, or `thread_start/send/restart/cancel` with `event_ids`).
  Operator events are acked **only** by `reply`; any other tool that lists
  one is rejected (`E_NEEDS_REPLY`), so no operator message can be acked without a visible answer (D17).
- **Batch rule (D21):** a terminal tool must be alone in its batch (several coordinator terminal tools may share
  one). The package blocks siblings and any later call; projectd rejects late role calls with `E_STALE_RUN`.
- **Check in projectd** on `agent_settled`; the in-child `agent_before_settle` nudge (one appended message per run,
  fired while delivered ids are unacked) is help, not authority. Threads then get one re-prompt; the coordinator gets
  one in-place re-prompt listing the unacked ids, and a second consecutive miss is a coordinator failure (rotate,
  redeliver only the unacked ids, notify the operator if one of them is an operator message) (D16).
- **Idempotency** ([02 §2](design/02-store.md)): each tool call has a per-tool identity in its scope; an identical
  repeat runs once and returns the first result, a different call with the same identity gets `E_CONFLICT`.
  Redelivery prompts list "actions already taken for this event".

### 6.5 Coordinator supervision, degraded and capped modes

- The coordinator is **never steered**. Every failure rotates, except that a first run-end miss on a live process
  gets one in-place re-prompt (D16). It rotates normally at 80 % of its context window, and is stopped after 30 min
  idle and respawned on the same session (not a failure, D8). It never calls `setAutoCompaction` (a global setting); its package cancels context
  compaction via `session_before_compact` (D14, [03 §2.2](design/03-process-security.md)).
- **Degraded mode** ([01 §2.2](design/01-runtime.md)): ≥ 2 coordinator failures within 10 min. projectd posts and
  pushes on entry, retries at 1, 2, 5, 10 min, answers each operator message with a fixed template (marked
  auto-answered, still owed a real reply), forwards thread `done`/`failed` and new cards itself, and turns every
  `waiting_coordinator` entry into an operator card at once (D22). Threads keep running and are still admitted. Exit:
  one coordinator run that passes the run-end check; post "Coordinator back".
- **`safe` mode:** a store write failure, or 3 unclean projectd starts in 30 min, stops the ladder and all deliveries
  and posts directly ([02 §4](design/02-store.md)). `capped` (§6.7) and project faults (§6.2) have their own posts.
- **Dead-man** ([04 §7.4](design/04-interfaces.md)): one heartbeat checker, `pp watchdog check`, on both OSes (a
  systemd user timer on Linux, a LaunchAgent on macOS; D50). With no service manager, a total projectd outage is
  silent; the docs say so, and the children exit on their own.

### 6.6 Clocks

Owned by [01 §6](design/01-runtime.md). The **monotonic** clock drives the start window, idle, per-tool, span and
action-step limits. **Active time** (persisted each tick) drives deadlines; it accrues only in `running`/`stalled`,
so every wait pauses it. The **wall** clock (UTC epoch ms, persisted) drives timers, expiries, reminders, failure
windows, backoff, the digest window, the catch-up summary and the cost window.

Each tick compares the wall delta with the monotonic delta. A difference > 30 s (suspend or NTP step), or a tick
more than 30 s late, is a gap: baselines reset, no idle-type rung fires for one idle window, due timers fire once
(coalesced), and due expiries move to now + 5 min.

### 6.7 Cost cap

Owned by [01 §7](design/01-runtime.md) (D7, D18):

- One `usage` row per `turn_end`, coordinator included; retries count. The data source is confirmed by spike S14.
- **No cap by default (D275).** `cost.project_cap`, `cost.thread_cap` and the two token caps take a number or the
  literal `"none"` (TOML has no null, and a project file must be able to undo a global cap). While no project cap
  exists, `capped` mode is unreachable and there is no warning, exit post or reserve pool. `pp init` prints, `pp doctor`
  warns and `pp status` shows `cap: none`; projectd still records usage (`pp status`, `pp stats`).
- Where a cap is set, admission takes the slot in one transaction with a check that the project cap (per rolling 24 h)
  and the thread cap (over the thread's life) are not reached; every `turn_end` checks again. There are no
  reservations or top-ups; in-flight overshoot is at most one turn per running child.
- **Token caps** (`cost.project_token_cap`, `cost.thread_token_cap`) apply the same check in tokens. They are
  optional: for a model with no price (it would report $0) they are the only bound, and `pp doctor` warns that dollars
  are notional under a subscription login.
- At 100 %: **`capped` mode**, posted and pushed once. No thread admission; the coordinator runs only for operator
  messages, from a $1 reserve outside the cap (and a token reserve, `cost.operator_reserve_tokens`, where a token cap is set). Warning at 80 %; exit below 95 % or when the operator raises the cap.

## 7. Architecture

```mermaid
flowchart LR
    OP["Operator"] <--> CH["Channels<br/>core: CLI, ntfy (send-only)<br/>v1.1: Telegram, Rex (view-only)"]
    CH <-->|operator socket<br/>0700 dir, ancestry check| PD["projectd (no LLM)<br/>store · actors · watchdog · timers · caps · outbox · audit"]
    PD --- DB[("state dir<br/>project.db · instructions.md · files/<br/>single writer, instance lock")]
    PD <-->|ChildHost: RPC stream + fd-3 agent stream| CO["Coordinator<br/>pi child, no bash"]
    PD <-->|ChildHost| T1["Thread (code)<br/>pi child in its worktree"]
    PD <-->|ChildHost| T2["Thread (readonly)"]
    PD --- WP["WorkspaceProvider<br/>worktrees · snapshot · pp deliver"]
```

### 7.1 Components

| Component | Responsibility |
|---|---|
| `projectd` | One per project, started on demand by `pp`, or by the systemd template `pp@<id>` / a LaunchAgent (D8). Single writer of the store. Actors, watchdog, timers, outbox, caps, audit. Hosts channels |
| `index.db` | Registry mapping project roots and worktree paths to project ids; `pp` resolves the cwd by longest prefix ([02 §6.1](design/02-store.md)) |
| `ChildHost` (D24) | Every process effect: spawn → {RPC stream, agent stream, identity}, signal, kill tree, reap, liveness. v1: local host |
| `WorkspaceProvider` (D24) | Every workspace effect: prepare, collect (deliverable as a git branch), cleanup. v1: worktree / shared / none |
| `RpcBackend` | Own RPC client over a `ChildHost` stream: explicit env, exit events, bounded stderr, auto-cancel of every dialog (including `editor`), `prompt` with `streamingBehavior` |
| `pi-projects` package | Role tools over the agent channel; the `bash` override (timeout, shell registration, env allowlist); fenced repo context; batch rule hook; one run-end nudge; registration handshake ([03 §2](design/03-process-security.md)) |
| Channels | `cli` (pull by cursor, DB-only, D26) and `ntfy` (send-only push via the outbox). v1.1: `telegram`, `rex` |

### 7.2 Child launch contract

Owned by [03 §1](design/03-process-security.md):

- Spawned as `node <pi>/dist/bundle/cli.js` (never the `pi` launcher), detached as a group leader, in a per-child
  agent dir `<state>/agents/<run-id>/`.
- Common argv: `--mode rpc -ne -e <pp_pkg> --no-mcp -nc -ns -na --agent-dir … --session-dir … --tools <exact list>`.
  `-nc` and `--no-mcp` apply to every role; MCP opt-in is v1.1. `readonly` web access is the package's own
  `web_fetch` tool, so no third-party extension loads.
- **Agent dir (D14):** `auth.json` is a symlink to `~/.pi/agent/auth.json` (shares pi's refresh lock; not
  crash-atomic, accepted), `models.json` symlinked if present, `settings.json` written fresh from a template. No user
  settings, extensions, skills or MCP servers are visible.
- **Environment:** a fixed allowlist (`PATH`, `HOME`, locale, `TZ`, `TMPDIR`, …). No provider keys by default; no
  `PP_*`, channel tokens, `XDG_RUNTIME_DIR` or `SSH_AUTH_SOCK`. Env-var provider keys are an opt-in (D33); with no
  MCP servers, pi's env reaches no third-party process.
- **Registration check** before the first prompt: the package's `hello` arrives in the start window with matching
  versions, and after projectd's `welcome` its `ready` reports an active tool set equal to the expected list, with
  `bash` the package's (D60). Any mismatch kills the
  child and sets a config fault.

### 7.3 Tool sets

Schemas, errors and identity fields for all 23 tools: [04 §1](design/04-interfaces.md). `react` and
`thread_retitle` are cut (D47); the tool schemas freeze at the M4 real-model gate (D55).

| Role | Tools |
|---|---|
| Coordinator | `reply`, `no_reply_needed`, `thread_start`, `thread_send`, `thread_read`, `thread_list`, `thread_restart`, `thread_cancel`, `thread_close` (D47), `memory_get/set/delete`, `files_list/read`, `wake_me`, `checklist_set`; built-ins `read, grep, find` on the project tree |
| Thread `readonly` | `report`, `ask_coordinator`, `propose_fact`, `files_put`, `files_list/read`, `memory_get`, `wake_me`, `checklist_set`, `web_fetch` (D58); built-ins `read, grep, find, ls` |
| Thread `code` | The same role tools without `web_fetch`; built-ins `read, grep, find, ls, edit, write, bash` |

Cut from v1 (D2): `job_start`, `job_status`, `files_search`.

### 7.4 Store and crash consistency

Owned by [02](design/02-store.md):

- SQLite (WAL, `synchronous=FULL`) in the state dir, opened only by projectd. Single instance via a SQLite-held
  `fcntl` lock on `projectd.lock` (D25). Schema version in `user_version`; migrations forward-only with a backup first.
- **Side-effect rule:** every external effect (worktree, branch push, `files_put`, spawn, kill, push send) writes an
  `operations` row with a deterministic intent *before* the effect and its outcome after; a per-kind reconciler
  decides at startup. An effect that cannot be decided is `uncertain`: never retried automatically, posted to the
  operator, resolved with `pp op resolve`.
- **Events** `queued → delivered → acked`, or `dead` after 5 failed dispatches with a notice (D43); a failed dispatch
  is attributable (a thread's O7 miss; a coordinator event delivered alone that ends in a run-end miss or a K6 failure), never a provider error, cap stop, fault stop, restart, gap or operator stop, and a dead operator message gets a template reply (D61). Push outbox retries
  30 s, 2, 10, 30 min, then hourly; `dead` after 24 h. **Startup recovery** runs in a fixed order: lock, migrations,
  crash-loop check, reap by identity, close interrupted runs, reconcile operations, resume ([02 §4](design/02-store.md)).

### 7.5 Wire protocols, CLI, config, errors

All in [04](design/04-interfaces.md):

- **Agent channel (D5):** a socketpair on the child's fd 3 with length-prefixed JSON frames and a
  `hello`/`welcome`/`ready` handshake (D60). The stream is the identity: no token, no peer-credential call. The framing does not depend on fd
  semantics, so it can later run over ssh (D24).
- **Operator socket:** the same framing in a 0700 dir owned by the uid (D31, D49); usable over a forwarded socket and
  headless (`ssh host pp decide …` needs no `-t`): release and test builds expose the same API (D32 reversed).
- **CLI** ([04 §5](design/04-interfaces.md)): `pp init, chat, send, inbox, attach, status, threads, thread, decide,
  memory, instructions, deliver, run forget, op resolve, logs, doctor, config, watchdog, daemon, trace export,
  stats`, with `--json` and fixed exit codes.
- **Config** TOML with one validated defaults table (04 §6); **errors** one shape `{code, message, retryable}` with
  a closed code list (04 §7.1); **install** `npm i -g pi-projects`, `better-sqlite3` the only native dependency
  (04 §7.5).

## 8. Security and trust

### 8.1 Threat model (v1, stated plainly)

Owned by [03 §5](design/03-process-security.md); the README and `pp init` repeat it.

- **Covered (in scope):** a confused or misled agent; prompt injection through fetched content, files, memory, repo
  context, thread output or trigger payloads; a coordinator drifting from its rules. For a `code` thread, injection
  through repo context or a brief that quotes it is stopped by guidance only; a best-effort fetch-to-shell check on exact
  patterns refuses a download piped straight into a shell (audit on every block, one operator post per thread). It is a
  speed bump for a misled model, not a control (D74).
- **Not covered:** a hostile thread, or code a `code` thread runs (`postinstall`, tests), acting as the same OS user.
  It can read `~/.pi/agent/auth.json` and any user file, lie to the operator socket about its pid, signal processes,
  escape its group on macOS and use the network.
- **No irreversible gate in v1 (D3).** A `code` thread can still run `gh pr merge`, `git push --force` with its own
  credentials, deploy or send mail through `bash`. Protection is external (branch protection, scoped tokens, no prod
  credentials on the machine, no SSH agent in threads) plus prompt guidance. The prompts do not claim a gate.
- **v1.1 option:** threads as a second unprivileged user or under bubblewrap/landlock, with model keys through a local
  proxy in projectd.

### 8.2 Code checks that do hold in v1

The full strength table is [03 §5](design/03-process-security.md). In short: per-role tool sets checked at
registration and role tools authorized by `(role, thread type)`; no secrets in any `bash` environment and no SSH
agent unless opted in; no path-addressable agent socket, fd 3 replaced in every shell; operator socket in a 0700 dir; state dir and config outside the repo, `instructions.md` hash-pinned; memory provenance, caps,
reserved prefixes and the secret filter; cards answered only by the operator; origin typing. Best effort only: the path guard
for the state dir, `~/.pi` and `pp`, the fetch-to-shell speed bump (D74) and the operator-socket ancestry check.

### 8.3 Channels

- **CLI:** the operator socket (0700 dir, uid) is the trusted channel; decisions are answered there.
- **ntfy:** send-only (D2), self-hosted or token-protected, random 128-bit topic. The payload is exactly "N items need
  you": no titles, ids, deep links or thread text.
- **Telegram (v1.1):** long polling; an allowlist of numeric `from.id` with `chat.id == from.id`; forwards, edits and
  `via_bot` dropped; it authenticates on its own.
- **Rex (v1.1):** view-only, §10.

### 8.4 Irreversible actions (v1.1)

Moved to v1.1 as one package (D3): a registry of named irreversible tools (`pr_merge`, `deploy(env, ref)`,
`send_email`), a `prod` thread type without `bash`, gate rows binding a card to `(decision_id, tool, args digest)`,
and single-use nonce answers. Network egress control is part of the same work.

## 9. Role prompts

The corrected prompts are in [03 §7](design/03-process-security.md): the project-instructions example, the
coordinator role prompt and the thread role prompt. They ship with the package and are versioned; the role prompt
hash is stamped on every run ([04 §7.3](design/04-interfaces.md)). They were written from scratch for pi-projects.

- **Labels:** *(enforced)* = code; *(best effort)* = code that a `bash` command can evade; unlabelled = guidance.
  Nothing about merge, deploy or external sends is labelled enforced, because v1 has no gate (D3). "Never push to
  main" is labelled as enforced *outside* pi-projects (branch protection).
- 03 §7.3 carries the D39 wording ("your branch stays local; the operator delivers it with `pp deliver`") and, per
  Fable FB26, "Do not push; delivery is the operator's step" instead of claiming the thread has no way to push.
- Both prompts say that a terminal tool goes last and alone, that operator messages are answered only by `reply`
  (a `thread_*` call cannot answer them), and that watchdog notices are answered with `thread_*` or a `reply`
  carrying the hint's event ids.

## 10. Rex plugin (v1.1, optional, view-only)

- Loads only when `REX_SERVER` is a local Unix socket and the `rex` CLI is present. The core never depends on it.
- Opens one Rex window per thread running a read-only `pp attach <id>` view, plus a pinned chat window titled with
  the project. Input stays in `/pp` (and chat mode) and `pp attach`; Rex sends nothing to threads.
- Maps state to OSC 7501 from projectd's state, never from thread text: `running`/`stalled` → working,
  `waiting_operator` → blocked, `done` → done, `failed` → error. OSC 7577 lets Rex reopen views after a restart.
  Closing every Rex window leaves all work running.
- **Proposed (D23, pending operator OK): remote Rex.** Execution stays on the host's projectd. Rex on another machine
  connects via SSH (`ssh host pp attach <id>`, or `ssh -L` to the operator socket with `pp --socket`). v1 keeps the
  operator-socket protocol usable over a forwarded socket. The D41 allowance for a pid that is not on this host is
  not built until D23 is accepted; until then such a pid is rejected.

## 11. Prior art and reuse

- `@mu-crew/mu` (MIT): copy its control-socket and `wait` semantics, no dependency (6.x, breaking majors).
  `pi-agents-team` (summaries), `pi-intercom` (`need_decision`), `pi-rex-adapter` / `pi-squire` (Rex windows).
- **`pi-subagents`** (MIT, [reviews/06](reviews/06-pi-subagents.md)): borrow patterns, no dependency, no vendoring
  (D13). Adopted: reap only on a `(boot id, start time)` match; open tools keyed by `toolCallId`, with wait-type tools
  exempt; idle window scaled by thinking level; one checkpoint steer before the deadline; free resumes after progress;
  slot taken in the same transaction as the run row; a per-project thread-start budget; a registration check before
  the first prompt; raw-args validation of terminal tools.
- None of these has the project layer plus deterministic liveness. That is pi-projects' reason to exist.

## 12. Scope, spike and risks

These live in [plan.md](plan.md) and are not repeated here. v1 scope is D2 (the D1 cuts, no presence, no
`job_start`, no `files_search`, no `queued` expiry, ntfy send-only, no gate) minus the Fable cuts. There are no time
or effort estimates (D59); milestones end on quality gates. The spike is the binary probe list of
[05 §4](design/05-reconciliation.md) (29 probes) against pinned pi 1.7.0 on Linux and macOS, staged (D54): the 14
stage-A probes gate M2 and end with an ADR, M1 runs alongside, and each stage-B probe is the first test of its owning
issue. M4 exits on a recorded real-model run and freezes the tool schemas (D55). The fault suite gates M5 and M8 (FS-8, FS-12, FS-18). Risks and
mitigations (pi churn, detached bash, auth refresh, resume fidelity, memory per child, an operator away for hours)
are in the plan.

## 13. Testing and evaluation

Owned by [06](design/06-evals.md). Five tiers: **T1** projectd logic with `FakeBackend` and a fake clock (every
commit); **T2** real pi children with a faux provider, the launch contract and the fault suite (every commit on
Linux, nightly on macOS); **T3** prompts against pinned real models (smoke per prompt or tool change, nightly);
**T4** whole scenarios with real models (the core set of five nightly, D56; all 12 pre-release); **T5** production
metrics via `pp stats`. All 32 scenarios, the persona operator, judge calibration, the holdout split and the
two-family baseline are v1 (D59).

The harness is a projectd client: it drives the operator socket and grades the store, not model text. Hard gates:
M-G4a, M-G3a, M-AU = 0 and M-INV = 0. Because code enforces those, the prompt-quality primaries are first-attempt
metrics: M-G4a1, M-RC1 by role and dead events per 100 runs (D57). Judged metrics never gate until the judge is
calibrated; provider or harness errors void a trial (≤ 10 %, reported). Prompt and model changes are judged by paired
baseline/candidate runs with a pre-registered decision rule ([06 §5](design/06-evals.md)).

## 14. Open questions

- D23 (remote Rex over SSH) awaits the operator's OK. Which egress control goes with v1.1 isolation: a proxy
  allowlist, or none? Idle factors for high thinking levels are provisional until spike S20 (D19).

Closed since rev 2: `pp attach` input is relayed as is (D12); shared auth is a symlinked `auth.json` that shares pi's
refresh lock (D14, spike S12).

## 15. Later versions

### 15.1 Deferred to v1.1 or later

| Item | Source |
|---|---|
| Irreversible gate: named tools, nonce cards, gate rows, `prod` type, egress control | D3, §8.4 |
| Telegram channel; Rex view-only plugin; remote Rex over SSH (proposed) | §8.3, §10, D23 |
| Triggers (webhook, cron) with `(source, source_event_id)` dedup; MCP Events later | §3.8 |
| Presence, away mode, quiet hours; `job_start`/`job_status`, `files_search`, `queued` expiry | D2 |
| MCP opt-in for `code` threads (`pp thread mcp`, per-run `mcp.json`, env-leak rule) | D45 withdrawn (Fable FB8) |
| Progress heuristics, loop fingerprinting, reply suppression in code, memory save nudge, wake target-state detection | D1 |
| Memory compaction; several chats per project; attachments and images | §3.9 |
| Thread isolation (second user, bubblewrap/landlock) and a model-key proxy | §8.1 |
| Copy-on-start workspaces for non-git projects; one machine-wide daemon; pi-durable `agentd` | 02 §5, D8, §5 |

### 15.2 Future: remote threads

v1 runs every child on the same host, but builds the seams so that remote threads need no redesign (D24):

- **Seams in v1:** `ChildHost` (spawn → {RPC stream, agent stream}, signal, kill tree, reap, liveness identity) and
  `WorkspaceProvider` (prepare, collect the deliverable as a git branch, cleanup), each with one local
  implementation ([04 §4](design/04-interfaces.md)).
- **Rule:** children reach the store, files and memory only through the agent channel, never through a shared
  filesystem. The documented v1 exception is the session and agent dirs, which stay on the local filesystem (D42).
- **Future implementations:** an ssh host and a k8s sandbox `ChildHost`, with matching `WorkspaceProvider`s.
- **Credential broker:** a model-key proxy in projectd replaces the `auth.json` symlink, so remote children hold no
  credentials.
- **Partitions:** loss of the agent stream must not be read as child death. v1 has no ping/pong (Fable FB23); a
  remote host adds a liveness signal for partition handling.

## 16. Change log

Rev 1 → rev 2 changes are in the git history of this file. Rev 3 rewrote the doc around the design set; rev 3.1
applies the independent review. "P" ids are [reviews/00-consolidated.md](reviews/00-consolidated.md); "FB" ids are
[reviews/07-fable.md](reviews/07-fable.md); "D" ids are [design/00-decisions.md](design/00-decisions.md). The full
FB → file map is [reviews/07-fable-applied.md](reviews/07-fable-applied.md).

### Rev 3.2

The issue hunts ([reviews/09-hunt-applied.md](reviews/09-hunt-applied.md)) changed the design in place; the new
choices are D60-D81, and those marked CRITICAL await Fable's review.

| Change in rev 3.2 | Why | Ids |
|---|---|---|
| Three-frame handshake `hello`/`welcome`/`ready` | The tool set cannot be reported before registration, which waits for `welcome` | D60 |
| Thread reports ack their dispatch's events; `attempts` counts attributable failed dispatches (coordinator: delivered alone); a dead operator message gets a template reply; redelivery is one event after any K6 failure *(Fable critical)* | Every thread brief would have gone `dead`; outages and crash loops killed operator messages; a message that crashed the coordinator would have looped forever | D61 |
| Operator messages coalesced per coordinator run; degraded templates also for messages pending at entry | Corrections were handled after the action they corrected; pending messages got no answer | D62, D63 |
| Provider errors are classified first: never a coordinator failure or a counted restart; waits free the slot | An outage drove the coordinator into degraded mode and held slots | D64 |
| Cards link tickets, are posted to the operator stream, and projectd card options have defined actions | Questions were asked twice; cards were invisible in the operator's chat; "extend" did nothing | D65, D66 |
| Snapshot after reap, in the terminal transaction; worktree creation owned by projectd; no push at startup | Lost uncommitted work after a crash; partial checkouts; D39 contradiction | D67-D69 |
| Live leaderless shell groups are killable; cancel wins over a pending successor; late events superseded | `nohup` daemons held slots; cancelled threads could resume | D70, D71 |
| Coordinator overshoot at the cap ≤ one turn; reserve bounded in tokens too; under `capped` or a fault the 30 min expiry runs from entry *(Fable critical)* | The coordinator could run 30 more turns past the cap; $0 models had no reserve bound; an immediate card unblocked nothing | D72 |
| Repo-context injection in `code` threads restated as guidance-only, plus a narrow fetch-to-shell speed bump, one post per thread *(Fable critical)* | The threat model overstated the protection; unanchored patterns hit `sha256sum` and local pipes | D74 |
| Test harness: faux provider via `pi.registerProvider`, script cursor, lockstep fake clock, fault actions; `typebox` = pi's; `--offline` children | The faux API, usage and clock assumptions did not hold in pi 1.7.0 | D78-D80 |
| Milestone order: all handlers by the M4 freeze, fault points before recovery, FS-8 at M8, core T4 set built by M8-5 | Issues depended on later milestones | D77 |

### Rev 3.1

| Change in rev 3.1 | Why | Ids |
|---|---|---|
| An operator message is acked only by `reply` or `decision_request`; `thread_*` and `no_reply_needed` listing it get `E_NEEDS_REPLY`; the nudge fires while delivered ids are unacked (`run_start{delivered}` + `unacked` results) | `thread_start(event_ids=[operator id])` then stop passed the run-end check with nothing posted (G4 hole) | FB1, D17 |
| Coordinator run-end miss: one in-place re-prompt first, rotation on the second | A plain-text ending put a healthy session into rotation and toward degraded mode | FB2, D16 |
| Provider fault also from one child's two consecutive error stops | A lone thread failed in about ten minutes during an outage | FB3, D20 |
| Cost: no reservations or top-ups; check at admission and every `turn_end`; token caps for unpriced or subscription models | $0-priced models and subscription logins left G6 unenforced; reservations bought nothing | FB4, D7 |
| A child SIGKILLs its shells and exits within 5 s of losing projectd | With no service manager a child could run on unsupervised | FB5, D6 |
| Thread starts are a rolling 50 per 24 h with a post on first refusal | A lifetime counter ran out silently | FB6, D52 |
| Cards: no `mode`, no `time_sensitive`; a card blocks the thread it names | An LLM-chosen auto-answer and a three-way race served no goal | FB7, D10 |
| MCP opt-in moves to v1.1; every child `--no-mcp`; S10c-e dropped | Not in the feature checklist; many moving parts | FB8, D45 withdrawn |
| Spike staged: 14 stage-A probes gate M2, M1 in parallel, stage B as first tests of owning issues | 33 probes blocked M1 for no reason | FB9, D54 |
| Effort, weeks, buffers, descope ladder and the re-forecast gate removed; deferrals made only to save time are back in v1 | Operator directive | FB10, D2, D59 |
| Minimal `pp send/inbox/status` in M3; M4 exits on a recorded real-model run; schema freeze at that gate | No real model touched the system between spike and M6 | FB11, D55 |
| Core T4 set of five; G1 claimed for the two pinned families; the full 32-scenario suite, persona, judge calibration, holdout and two-family baseline are v1 | The v1.0 eval slice could not support G1 | FB12, D56, D59 |
| First-attempt metrics as the prompt primaries; infra void rule; judged metrics gate only when calibrated; MDE printed for the PR smoke | The Must gates measure projectd, not prompts | FB13, D57 |
| `readonly` threads get the package's fenced, size-capped `web_fetch` | Web access for research threads was undefined | FB14, D58 |
| Thread turn cap cut; checkpoint no-progress count; wake backoff keyed by thread | Duplicated limits; a ping-pong loop; model-controlled key | FB15, D1 |
| No TTY gate and no `test_token`; `pp run forget` confirms interactively | Client-side claim with a test bypass in the auth path; broke `ssh host pp decide` | FB17, D32 |
| One heartbeat watchdog on both OSes; no `systemd-notify`, no S16b | Two mechanisms where one suffices | FB18, D50 |
| A dirty base warns and never refuses | A speed bump the model controls | FB19, D27 |
| Secret filter lets git shas pass | 40-char commit ids are typical durable facts | FB20, D37 |
| `react` and `thread_retitle` cut: 22 role tools plus `web_fetch` = 23 | No goal served | FB21, D47 |
| Shell-gate ack wait 10 s, configurable | A 2 s projectd stall failed bash commands | FB22, D35 |
| D24 accepted; ping/pong, `ChildIdentity.host` and the D41 branch cut | Remote-host remnants with no consumer | FB23, D24, D41 |
| Coordinator child stops after 30 min idle and resumes on its session | Process lifetimes were unspecified | FB24, D8 |
| Retention auto-close; capped snapshots; `pp deliver` shows the diff stat and asks; push retried only by `pp deliver`; dependency setup is the thread's job | Workspace gaps | FB25, D39 |
| Thread prompt: "delivery is the operator's step" | `HOME` still lets HTTPS helpers push | FB26, D34 |
| Cross-doc contradictions fixed (package name, binding ranges, smoke budget before M8, `PP_TEST`, `thread_close` in 03) | Docs disagreed | FB27 |
| New acceptance tests FS-11 to FS-18, pi-pin resume CI job, manual macOS suspend | Gaps found in review | FB28 |

### Rev 3

The rows below record rev 3. Where rev 3.1 changed a rule (cards, TTY gate, MCP opt-in, reservations, watchdog,
dirty base), the rev 3.1 table above wins.

| Change in rev 3 | Why | Ids |
|---|---|---|
| PRD becomes the summary; normative detail moves to design/01-06 and the plan; missing source-doc links removed; one glossary | The rev 2 PRD could not hold DDL, schemas and protocols; three cited docs are not in the repo; terms overlapped | P52-P60 |
| v1 cut: no progress heuristics, steer rung, reply suppression, save nudge, target detection, presence, jobs, `files_search`, `queued` expiry | Mechanisms not traced to G1-G6 | D1, D2, P61, P62 |
| Irreversible gate and nonces moved to v1.1; prompts no longer label it enforced; reserved memory via `pp` only | The gate had no consumer in v1 while `bash` could bypass it | D3, P34, P35, P37 |
| Thread lifecycle rewritten: 11 states incl. `ready` and `closed`; report kinds `waiting/done/failed/checkpoint`; obligations; expiry outcomes; blocking/advisory cards with one CAS resolution | `report(working)` and the invented `report(unknown)` leaked slots; answers before `report(waiting)` were lost; card races undefined | D10, D15, P1-P6, P36 |
| Ladder rebuilt: R0-R8 with thread and coordinator columns, one actor per child, `run_gen` fencing, ABORT-OWNER, per-step deadlines, restart budget with free resumes, D9 extension | Competing post-abort rules, missing rungs, unbounded resume loops | D9, D16, D19, D20, P5, P7-P14 |
| Detached bash contained: `bash` override registers shell pgids before running; TERM pi and shells, then KILL; reap by identity; Linux cgroup | Rev 2's "process groups fixed orphans" claim did not hold: pi spawns bash detached | D6, D35, D38, P20, P21 |
| Agent channel on fd 3, no path socket or token; operator socket 0700 dir + TTY gate | Node has no peer credentials, flock or sd_notify | D5, D25, D31, D32, D50, P23 |
| Launch contract: `-nc` for every role, fenced repo context, exact `-e` map, MCP opt-in via per-run `mcp.json`, env without provider keys | Rev 2's launch-contract claim did not hold: AGENTS.md loaded unfenced | D33, D36, D45, P25, P26, P32 |
| Per-child agent dir with symlinked `auth.json`; never `setAutoCompaction`; coordinator cancels compaction | A settings-only agent dir had no auth; the RPC toggle is global | D14, P27, P28 |
| Run-end contract: terminal tool alone in its batch, operator events need `reply`, acks only for delivered ids, hints in the digest | `terminate` needs every batch result terminal; G4 could be acked silently | D17, D21, P29, P39, P41 |
| Crash consistency: operations with intent before effect, `uncertain`, inbox vs push outbox, per-tool identity instead of ordinal | Duplicate sends and orphans on crash; reordered replays returned wrong results | D26, D28, D29, D43, P15-P19 |
| Degraded mode, project faults, `capped` and `safe` modes with entry/exit posts; cost cap per D7/D18 with reservations and an operator reserve | Two degraded entry rules, no exit, no notices; G6 had no v1 cap | D7, D18, D20, D22, P40, P43, P47 |
| Clocks: active time for deadlines, wall vs monotonic gap detection | Suspend detection did not say which clock measures the gap | P48, P49 |
| Workspaces: worktree layout, dirty-base rule, snapshots, never auto-delete; no auto-push, `pp deliver`; no SSH agent; one projectd per project with an `index.db` registry | No lifecycle rules; pushing by default is outward-facing; cwd → state-dir lookup undefined | D8, D27, D34, D39, P50, P51 |
| Goals reworded (G3 durable posts with stated gaps; G4 operator-origin rule; G5 Linux reference, macOS gaps, WSL2 best-effort; G6 per D7) with acceptance criteria and a "Verified by" column | Goals overclaimed and had no tests | D4, P43, P58, P64 |
| Security ids renamed SEC-1..7; spike, milestones and risks moved to plan.md (binary probes with thresholds, Rex out of the spike) | Id collision with probes; the spike had no go/no-go | P61, P63, P65, 05 §4 |
| §9 prompts replaced by a link to 03 §7 with the D39 correction | Prompts had claimed an enforced gate | P34, P66 |
| Rex is a v1.1 view-only plugin; remote Rex over SSH proposed (D23); "Future: remote threads" with the D24 seams; pi-subagents patterns adopted (D13) | Keep v1 local without closing off remote execution | D13, D23, D24, D41, D42 |
| Review log replaced by this change log | Rev 2's log claimed fixes that did not hold (orphans, launch contract, prompts) | P67 |

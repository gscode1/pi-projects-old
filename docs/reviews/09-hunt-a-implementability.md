# Review 09, hunt A: implementability

Lens: can a coding agent build each plan issue (M1 onward, spike internals skipped) and its tests from the docs alone?
Inputs: `AGENT.md`, `plan.md`, `design/00-decisions.md`, `design/01`, `02`, `03`, `04`, `06` (`prd.md` and
`reviews/00-consolidated.md` §4.3 for context, because FS-1..10 are only defined there). Only real defects are listed.

Counts: **2 Blocker, 16 Major, 11 Minor** (29 findings).

| # | Sev | Area | Issues hit |
|---|---|---|---|
| HA1 | Blocker | `hello`/`welcome` order | M3-1, M3-2, M3-5, S22 |
| HA2 | Blocker | Thread inbox events are never acked | M3-6, M4-4 |
| HA3 | Major | `events.kind`/`priority`/`trust` and hints undefined | M3-6, M4-6, M3-10 |
| HA4 | Major | `workspace_path` unique index vs `shared`/`none` | M4-2 |
| HA5 | Major | M5 gate needs FS-8 (M8) | M5-6, M5 exit |
| HA6 | Major | `wake_me` built in M8, needed in M4/M5 | M4-4, M5-5, M4-9 |
| HA7 | Major | Schema freeze covers tools with no handler yet | M4-9 |
| HA8 | Major | `PP_FAULT` arrives after the issue that needs it | M5-5, M5-6 |
| HA9 | Major | No injection for disk full, SQLITE_FULL, reboot | M5-5, FS-7, FS-16 |
| HA10 | Minor | Three `PP_FAULT` syntaxes | M5-6 |
| HA11 | Major | M3 dependency and lane errors | M3-1..M3-11 |
| HA12 | Major | M2-4 lane has hidden deps | M2-4 |
| HA13 | Major | M4 dependency and lane errors | M4-3, M4-4, M4-7 |
| HA14 | Major | No owner for the projectd entry point; M1-7 needs M1-4 | M1-4..M1-7 |
| HA15 | Major | No project bootstrap before `pp init` (M6) | M3, M4, M4-9 |
| HA16 | Major | No path for faux scripts into a run | M2-5, M2-6, every T2 test |
| HA17 | Major | View types and reply-to-message link undefined | M3-8, M3-11, M4-3, M6-3 |
| HA18 | Major | Core T4 gate includes scenarios no issue builds | M8-5, "before M9" gate |
| HA19 | Major | M5/M6/M7 lanes not disjoint, inverted deps | M5-7, M6-2..M6-5, M7-3 |
| HA20 | Minor | `messages.kind` and eval SQL columns | M3-6, M6-7, M9-3 |
| HA21 | Minor | Per-tool exemption differs (01 vs 04) | M5-2 |
| HA22 | Minor | `welcome` field names and `limits` | M3-1 |
| HA23 | Minor | `report.summary` byte limit not expressible | M3-2, M4-4 |
| HA24 | Minor | Counters with no column | M5-4, M4-4, M4-6 |
| HA25 | Minor | `wake_me` vs `timers_one_open` | M8-1 |
| HA26 | Minor | `E_TERMINAL_BATCH` never produced | M3-3 |
| HA27 | Minor | Clock lint scope | M1-3, M3-4 |
| HA28 | Minor | Config values or deps missing | M1-6, M4-5, M7-1 |
| HA29 | Minor | Coordinator K1/K5 split between M3-7 and M8-3 | M3-7, M8-3 |

---

## Blockers

### HA1 (Blocker): the agent-channel handshake order contradicts itself

- **Defined:** 03 §2: the package factory "opens fd 3, awaits `welcome` (5 s, else throws ...), then registers". The
  role tools are registered only after `welcome`, because `welcome` carries `tool_names` and `sections`. S22
  (plan §2.1) probes exactly this: the factory blocks until `welcome`.
- **Contradicted:** 04 §2 Handshake: "Child first frame `evt hello{... active_tools, tools ...}`; projectd replies
  `evt welcome{...}`". 01 T3 and 03 §1.6.3 check `hello.active_tools` == the expected `--tools` set, role tools
  included.
- **Why it blocks:** if `hello` comes first, it is sent before registration, so `active_tools` cannot contain the
  role tools and check §1.6.3 always fails (T4, `launch_rejected`). If `welcome` comes first, 04's handshake and its
  version and `build` checks are in the wrong order, and nothing triggers projectd to send `welcome`. M3-1 cannot be
  written.
- **Fix:** define three frames in 04 §2. (1) The child sends `evt hello{proto, pkg_version, pi_version, build}`
  (versions only). (2) projectd checks the versions and replies `welcome`. (3) The package registers its tools and
  sends `evt ready{active_tools, tools}`. 01 T3, K2 and 03 §1.6 check `ready`, not `hello`. Rename `rpc.hello` in
  01 §0 accordingly, or keep the name for `ready`. Update S22's pass criterion.

### HA2 (Blocker): no rule acks the events delivered to a thread

- **Defined:** 02 §1.1: "A dispatch that ends without acking puts the event back to `queued` with `attempts + 1`".
  D43 and 04 §6 `events.dead_after_attempts = 5`: such an event becomes `dead`, with an operator notice.
- **Contradicted / missing:** acks exist only for the coordinator (01 §4 "Coordinator: let D = ids delivered ...";
  04 §1.1 `event_ids` only on coordinator tools). Thread tools take no `event_ids` (04 §1.3 `report`), and 01 §1.4
  O1-O7 never say what happens to the delivered thread events (brief, `thread_send`, answers, `operator_attached`,
  timers). 02 §7.1 T-run-end says "unacked → `queued`".
- **Why it blocks:** read literally, every thread brief is delivered again after each run and goes `dead` after
  5 runs. An agent has to invent the rule, and M3-6 (inbox) and M4-4 (outcomes) would each invent a different one.
- **Fix:** in 01 §1.4 and 02 §1.1: an accepted thread `report` (O1-O6) acks every event delivered in that dispatch
  (`deliveries.outcome='acked'`, `events.ack_op_id` = the report op). O7 miss 1 redelivers them in `nudge` mode.
  O7 miss 2 and resume keep them `delivered` and reuse them as the scope. Add a matching row to 02 §7.1 T-report.

---

## Store, wire and schema gaps

### HA3 (Major): event `kind`, `priority` and `trust` values are owned by nobody; hints contradict

- 02 §7 `events.kind`/`priority`: "names and order: 01-runtime". 02 §9 item 2 repeats "set by 01". 01 defines
  state-machine event names (`rpc.*`, `cmd.*`, ...) but no inbox `events.kind` enum and no priority integers. K3 only
  gives an order: "operator > decision answers/card events > digest". The kinds in use are spread across docs:
  brief, `thread_send`, answer, `operator_attached`, timer, digest, card event, projectd notice, the `continue`
  event (02 §2), the resume nudge. `trust` (`authority|advisory|data`) has no origin → trust mapping.
- Hints: 04 §0 "hint ... never its own event; a `digest_members` row". But `digest_members.event_id REFERENCES
  events(id)` and 02 §1.2 "sets each member to `in_digest`", so a hint *is* an `events` row.
- **Fix:** add an inbox-event table to 01 (or the R-E4 appendix, but it must exist before M3-6): one row per kind
  with origin, trust, priority integer, target role and who creates it. State that a hint is an `events` row
  (`kind='hint'`, origin `thread`/`projectd`) that is delivered only as a digest member. Fix 04 §0.

### HA4 (Major): `workspace_path` unique index breaks `shared` and `none` workspaces

- 02 §7: `workspaces.path NOT NULL`; `CREATE UNIQUE INDEX workspace_path ON workspaces(path) WHERE status <>
  'removed'`. 02 §5: `shared` and `none` workspaces both have cwd = the project root.
- With a row per `none` thread (04 `thread_start` returns `workspace.kind "none"`, `thread_read` returns
  `workspace`), the second `readonly` thread fails on the index. A finished `shared` thread stays non-`removed`
  (`kept`) until close, up to `workspace.retention_days` = 7. Until then the next `shared` lease insert fails, although
  `workspace_shared_lease` allows it. 02 §7.1 also never says whether `none` gets a row.
- **Fix:** scope the index to `WHERE kind = 'worktree' AND status <> 'removed'`. Say in 02 §7.1 that `none` gets a
  row at `thread_start` with status `active`. Name the `shared` status after the terminal state (`kept`).

### HA17 (Major): view types and the reply-to-message link are undefined

- 04 §1.3 `thread_read` returns `ThreadView`, `ReportView[]`, `ObligationView[]`, `workspace`, and `thread_list`
  returns `ThreadView[]`. 04 §3 `replies.pull` returns `MessageView[]`, `threads.list`/`thread.get` return "views",
  and `status` returns a field list in prose. None of these types is defined anywhere. 04 §5 says the `--json`
  shapes *are* these objects, and M6-1 tests "`--json` shape per command".
- 04 §5 `pp send --wait` "blocks for the first reply acking it", and M3-11 depends on it. A `reply` acks several
  events. `messages.event_id` is a single FK, and the ack link runs `events.ack_op_id → operations → messages.op_id`.
  `MessageView` does not say which events a reply acks.
- **Fix:** add the TypeBox view schemas to 04 §1.3 and §3 (with `MessageView.acks: event_id[]` and
  `in_reply_to_message_ids`). Put them in `packages/protocol` in M3-2.

### HA20 (Minor): `messages.kind` values and the eval SQL reference columns that do not exist

- 02 §7 comment `-- chat|notice|catch_up (align 04)`, with no CHECK. 04 §0 lists `chat | command | outcome | info |
  question | ack | notice | catch_up`, and `ack` is used by both the coordinator and projectd. 06 §3.1 M-G4a grades
  `messages(dir=in, origin=operator)`, but `messages` has `author`, not `origin`. 06 §4.4 writes an `eval_runs`
  row, but no such table exists (04 §8.1 uses `meta`).
- **Fix:** put 04's list in a CHECK in 02 §7 (`author` tells the two `ack` uses apart). Change 06 to `author`
  and to `meta` tags.

### HA22 (Minor): the `welcome` payload differs between 03 and 04

- 03 §3.2 `welcome{role, thread_type, run_token, limits, ...}`; 04 §2 `welcome{proto, role, thread_type, run_id,
  run_gen, limits, ...}`. The content of `limits` is never listed. The package needs the bash default and max
  timeout, `bash.gate_ack_timeout`, the 30 s request timeout, `log` caps and `repo_context_max`.
- **Fix:** 04 §2 is canonical (`run_id`). List the `limits` keys in 04 §2 and change 03 §3.2 to point to it.

### HA23 (Minor): the `report.summary` byte limit cannot be expressed in TypeBox

- 04 §1.3 `summary: Str(1024 bytes)`; 02 §7 `CHECK (length(CAST(summary AS BLOB)) <= 1024)`. TypeBox `maxLength`
  counts UTF-16 code units, so a 1024-character non-ASCII summary passes the schema and fails the CHECK. The failure
  is a `SQLITE_CONSTRAINT`, and 02 §4 does not say whether a constraint error is a "store failure" (→ `safe` mode)
  or a tool error.
- **Fix:** validate the byte length in the handler before the transaction (`E_TOO_LARGE`, already listed for
  `report`). State in 02 §4 that constraint errors are bugs (`E_INTERNAL`), not `safe` mode.

### HA24 (Minor): counters the runtime needs have no column

- R8c "not yet sent this deadline period" (01 §3.3) and the plan's "exactly one steer per deadline period": nothing
  is persisted, so a projectd restart sends the steer again. The thread O7 "miss 2 consecutive" streak has no column
  (`coord_miss_streak` exists only for the coordinator). The `waiting_coordinator` expiry for non-ticket causes
  (`no_report`, `no_progress`, `wait_escalation`) starts "when the digest that carries it is dispatched" (01 §5.3),
  but only `tickets.expires_at` stores an expiry.
- **Fix:** add `threads.steer_sent_period INTEGER`, `threads.report_miss_streak INTEGER` and `threads.wait_expires_at
  INTEGER` (set when the carrying digest is delivered), or state in 02 §7 which existing rows derive each one.

### HA25 (Minor): `wake_me` identity conflicts with `timers_one_open`

- 02 §2 identity for `wake_me` = `target` or `"none"`, per scope. 02 §7 `UNIQUE (owner, target_key) WHERE status =
  'open'` spans all scopes. In a new scope, a second `wake_me` with the same target while an older timer is still
  open (the thread was woken by another event) raises a raw constraint error. Nothing says whether to replace,
  refuse or return the open timer.
- **Fix:** in 02 §2 or 04 §1.2: a `wake_me` with the target of an open timer re-arms that row (new `fire_at`, same
  `timer_id`, the backoff floor still applies) and returns it with `replaced: true`.

### HA26 (Minor): `E_TERMINAL_BATCH` is never produced

- 03 §2.2 blocks siblings in the pi `tool_call` hook with the reason "not executed: the terminal call must be last
  and alone". projectd never sees those calls. 04 §7.1 lists `E_TERMINAL_BATCH` as a "hook block reason". Plan M3
  acceptance and M-RC2 count "→ `E_TERMINAL_BATCH`". D21 says "reject and nudge", while 01 §4 runs the terminal
  call and blocks only the siblings.
- **Fix:** set the hook reason to `"E_TERMINAL_BATCH: not executed: ..."` and send `run_label{kind:
  "terminal_reject"}` (04 §2) for each blocked sibling. Reword D21 to "siblings are blocked; the terminal call runs".

### HA21 (Minor): two different sets of tools are exempt from the per-tool rung

- 01 §3.1: exempt = `ask_coordinator`, `wake_me`, `report` and "coordinator role tools that only touch the store".
  So the thread's `files_put`, `propose_fact`, `files_*`, `checklist_set` and `web_fetch` are subject to R2. 04 §1.1:
  "every role tool is exempt from the per-tool rung". M5-2 cannot satisfy both.
- **Fix:** follow 04 (all role tools exempt: projectd runs them and bounds them itself, `web_fetch` 30 s and the
  package's 30 s `E_UNAVAILABLE`) and correct 01 §3.1.

---

## Test hooks and gates

### HA16 (Major): no way to get a faux script into a run

- 04 §8.2: the script is `agents/<run>/faux-script.json`, "written by the harness through `pp eval`". The agent dir
  is created by projectd at admission, named by a run id that exists only after T-admit (02 §3), and is removed after
  reap. `pp eval` is M6-7, but every T2 test from M2 on needs per-run scripts (M2-5, M2-6, M3-*, M4-*, M5 fault
  suite). Respawns, rotations and resumes each create a new run dir. No socket method, test config key or naming
  rule (per thread? per role? per n-th spawn?) maps a script to a run.
- **Fix:** add a test-only (`__PP_TEST__`) rule to 04 §8.2. `PP_TEST_FAUX_DIR=<dir>` holds `coordinator.json` and
  `t<seq>.json` (optionally `t<seq>.<run_index>.json`). projectd copies the matching file into
  `agents/<run>/faux-script.json` before each spawn. Land it in M2-5.

### HA9 (Major): the injections that several acceptance tests need do not exist

- 04 §8.2: the only `PP_FAULT` action is `process.kill(process.pid, "SIGKILL")`. The following have no mechanism:
  plan M5 "`SQLITE_FULL` injection → `safe` mode"; FS-16 "disk full outside SQLite (session dir, worktree,
  `files_put`)"; FS-7 and S17 "stale pgid ... after simulated reboot", which needs a fake `os_boot_id`, while T2 uses
  `LocalChildHost`.
- **Fix:** extend 04 §8.2 with actions: `PP_FAULT=<op>:<boundary>:<action>`, where `<action>` is `kill` (default),
  `sqlite_full`, `enospc` or `eio` (throws the matching error at that boundary). Add a test-only `PP_BOOT_ID=<str>`
  override read by the boot-id helper. List each in the 04 §8.6 release check (exit 78).

### HA10 (Minor): three syntaxes for `PP_FAULT`

- 02 §10 P58 `PP_FAULT=<op>:<boundary>`; 04 §8.2 `<op>:<boundary>[@<n>]` with a fixed op list; 06 §2.2 and R-E7
  `PP_FAULT=<point>:<tool>`; consolidated §4.3 `after_effect_before_commit:<tool>`.
- **Fix:** 04 §8.2 is canonical. Change 02 §10, 06 §2.2 and R-E7 to cite it.

### HA5 (Major): the M5 exit gate includes a case that M8 builds

- Plan §1.4 and M5: "fault suite FS-1..10 plus FS-11, FS-15 and FS-16 ... at 10/10, required in CI". FS-8 is
  "degraded entry, operator message while degraded, exit" (consolidated §4.3), and degraded mode is M8-4 (plan M8
  acceptance "FS-8 ... 10/10"). FS-5's timer half needs `wake_me` (see HA6). M5-6 lists another set again
  ("FS-1..10 and FS-11").
- **Fix:** the M5 gate becomes FS-1..7, FS-9, FS-10, FS-11, FS-15, FS-16 (with FS-5's ticket half). FS-8 and FS-5's
  timer half join the M8 gate. Make M5-6's row match. Move FS-1..10 from the review into 06 §2.2 so the normative
  suite lives in a design doc.

### HA8 (Major): `PP_FAULT` lands after the issue whose tests need it

- Plan §4: M5-5 (lane B) acceptance is "FS-3, FS-4, FS-7, FS-15, FS-16". FS-3 and FS-4 are "kill -9 projectd between
  effect and commit" (02 §10 P58: these are the `PP_FAULT` boundaries). But M5-6 "PP_FAULT points ..." is `→ M5-5`.
- **Fix:** split M5-6. Fault points (`PP_FAULT` parser and boundary hooks) become M5-0 or part of M5-1, before M5-5.
  The "suite gate in CI" stays last and depends on M5-1..M5-7.

### HA18 (Major): the core T4 gate needs scenarios that no issue before M9 builds

- Plan §1.4 "Before M9 starts: the core T4 set (D56: two code-delivery, two stall-recovery, one limit scenario)
  passes". 06 §4.2 names them, including "add a function + tests" and "follow-up change after `done`". M8-5 builds
  only "3 stall-recovery + 2 limit". The plan M8 acceptance still says "which completes the core T4 set". The
  code-delivery T4 scenarios and the `branch_tests_pass` grader first appear in M9-9. M8-5 is also lane D with no
  dependency, although it needs M8-1..M8-4 (caps, rotation) and M5.
- **Fix:** M8-5 adds the two core code-delivery scenarios and `branch_tests_pass`. Its row becomes `→ M8-1..M8-4`.
  Fix the acceptance sentence.

---

## Order of milestones and dependencies

### HA6 (Major): `wake_me` and timers are built in M8 but needed from M4

- 01 O6 (only open timers → `waiting_timer`), T15 and T16 are part of "report outcomes O1-O7" in M4-4. FS-5 (in the
  M4 acceptance) includes "`wake_me` timer landing before `report(waiting)`". 02 §4 step 8 (timers at startup) is
  in M5-5. The coordinator and thread prompts that M3-9 ships say "Never poll. Use wake_me" and "call wake_me ...
  then report(waiting)", and the M4-9 real-model gate runs those prompts. But `wake_me` timers are M8-1.
- **Fix:** move the basic `wake_me` (timer row, `tm.wake_due`, T15, O6, startup step 8) into M4-4. M8-1 keeps the
  per-thread backoff, T16 escalation and gap coalescing.

### HA7 (Major): the M4 tool-schema freeze covers tools that have no handler yet

- D55 and plan M4-9: the "tool-schema freeze is declared at this gate" after a real-model run. M3-2 registers all
  23 schemas. The handlers come later: `decision_request`/`decision_close` in M6-5, `memory_set`/`memory_delete`/
  `propose_fact` in M7-1, and timer behaviour in M8-1 (see HA6). The real model at the gate can call them, and the
  docs do not say what an unimplemented handler returns. The freeze then fixes schemas that were never exercised.
- **Fix:** either (a) M4 also implements `decision_request` (open card, T22/T23/O3), which O3 in M4-4 already needs,
  plus a minimal `memory_set` without the M7 rules, or (b) the M4 freeze covers only the tools whose handlers exist,
  and each later milestone has its own freeze for the rest. Unimplemented handlers return `E_UNAVAILABLE` until
  then, and this is written down.

### HA14 (Major): no issue owns the projectd entry point; M1-7 depends on M1-4

- M1 acceptance: "`user_version` higher → exit 78" (M1-4), "second projectd exits 75" (M1-5), "invalid config →
  exit 78 naming key" and "`projectd --print-defaults` equals the 04 §6 defaults snapshot" (M1-6). These are
  properties of the `projectd` process, but no issue builds `projectd`'s main, argv or startup order (02 §4 steps
  1-3). Three parallel lanes (C, D and M1-5) would each write it. `--print-defaults` is not in 04 (04 §5 and §6 use
  `pp config show --defaults`). 04 never lists projectd's own flags (`--project`, `--build-info` only appear in
  passing).
- M1-7 "audit writer" is lane E (→ M1-1 only), but the `audit` table, its triggers and the transaction helpers are
  M1-4.
- **Fix:** add the "projectd CLI" to 04 §5 (`--project`, `--print-defaults`, `--build-info`, exit codes). Let M1-4 own
  `projectd/src/main.ts` with startup steps 1-3, with M1-5 and M1-6 after it. Change M1-7 to `→ M1-4`.

### HA15 (Major): nothing creates a project before `pp init` lands in M6

- `pp init` (M6-2) is the only documented way to create `index.db` rows, the state dir, `instructions.md` and
  `config.toml`, and `models.default.*` is "set by `pp init` (required)" (04 §6). On-demand start is M6-1. The
  following need a project earlier: M3 acceptance (operator message via `pp/client`), M3-11 minimal `pp send`, the
  T2 tests of M3-M5, and the M4-9 real-model gate "run by hand". The temporary project per trial (04 §8.5) is
  `pp eval` (M6-7).
- **Fix:** add a test-build fixture helper (`createTestProject(dir, config)` in `projectd/src/testing`) to M2-6.
  Either move a minimal `pp init` (registry, state dir, config with model map, no watchdog or ntfy) into M3-11, or
  document that M4-9 uses that helper.

### HA12 (Major): M2-4 depends on issues it is marked parallel to

- M2-4 `RpcBackend` is lane B with no dependency. Its acceptance ("T2 prompt→settled trace", S4 `open_tools`, S14
  usage from faux usage per message) needs a spawned pi (M2-1), the `pp-faux` DSL with `usage` (M2-5) and the T2 runner
  (M2-6, `→ M2-5`).
- **Fix:** M2-4 `→ M2-1, M2-6`, or give M2-4 only a recorded-stream unit test and move its T2 acceptance to M2-6.

### HA11 (Major): the M3 dependency graph and lanes are wrong

- M3-2 (tool registration forwarding over the channel), M3-3 (nudge reads `run_start{delivered}` and `unacked`)
  and M3-4 (`shell_start` request and ack) all need the M3-1 channel client. All four edit the package factory (open
  fd 3, await `welcome`, register), yet they are lanes A-D "touching disjoint files".
- M3-3's raw-args check (03 §2.4) needs the M3-2 schemas. FS-14 in M3-7 needs the M3-3 nudge.
- M3-7 (→ M3-6, M3-2): its acceptance "operator message via `pp/client`" needs M3-8, and `run_start` needs M3-1.
- M3-9 (lane G) acceptance "prompt hashes in `run_stamp`" needs M3-10 (`run_stamp`).
- M3-5 (→ M3-1, M3-4): "coordinator tools == allowlist" needs M3-2, and S11 "context only fenced" needs M3-9.
- M3-11 (→ M3-8): "coordinator reply visible in `pp inbox`" needs M3-7.
- **Fix:** M3-1 first, alone. Then M3-2, M3-4, M3-6, M3-8 and M3-10 in parallel. Then M3-3 (→ M3-2), M3-9
  (→ M3-10). Then M3-5 (→ M3-2, M3-4, M3-9) and M3-7 (→ M3-3, M3-6, M3-8). M3-11 last (→ M3-7). Name each lane's
  files (for example `pi-package/src/{tools,hooks,bash}/**`; the factory file belongs to M3-1 only).

### HA13 (Major): M4 dependencies are missing

- M4-3 thread tools (→ M4-1): `thread_start` calls `WorkspaceProvider.prepare` and `thread_close` calls `cleanup`,
  and both are M4-2.
- M4-4 outcomes (→ M4-1): O1/O2 call `collect` (M4-2) and "flush digest" (M4-6). O3 needs an open blocking decision
  (see HA7).
- M4-7 delegation loop "20/20 on faux" is lane E with no dependency, but needs M4-3, M4-4, M4-5 and M4-6.
- **Fix:** M4-3 `→ M4-1, M4-2`; M4-4 `→ M4-1, M4-2, M4-6`; M4-7 `→ M4-3..M4-6`. M4-7 may write graders and the
  scenario format first, but its "loop 20/20" acceptance waits for those issues.

### HA19 (Major): lanes in M5, M6 and M7 are not disjoint, and some dependencies are inverted

- M5-7 clock gap (lane C) changes the tick and suppresses R0/R2/R4/R6 for one window, which is M5-2's rung code
  (→ M5-1). It should be `→ M5-2`.
- M6-2..M6-5 (lanes B-E) are `pp` commands. They need M6-1's skeleton (global flags, discovery, exit codes,
  `--json`) and all register in the same CLI command table. They should be `→ M6-1`.
- M6 acceptance "`pp decide` and `pp memory set` work headless": `pp memory` is M7-1. `pp init` "installs the
  watchdog unless `--no-watchdog`" (04 §5), but `pp watchdog` is M9-2.
- M7-3 (render, precedence, lane C) renders the memory provenance tags (M7-1) and the confirmed instructions
  (M7-2). It should be `→ M7-1, M7-2`.
- **Fix:** apply the dependencies above. Move "`pp memory set` headless" to the M7 acceptance. In M6-2, make
  `pp init` skip the watchdog until M9-2 (print "watchdog: not installed"), and let M9-2 add it.

### HA29 (Minor): the coordinator K1-K7 work is split ambiguously

- Plan M3-7: "coordinator K1-K6 incl. the K4b in-place re-prompt". M8-3: "coordinator rotation at 80 %, handoff
  builder and idle stop" (K1 handoff, K5, K7). K1 spawn (with the handoff) and K5 rotation are needed in M3 for K6
  rotation (FS-13: "second consecutive miss → K6 rotate").
- **Fix:** M3-7 owns K1 with a minimal handoff (unacked ids only), K2-K4b and K6. M8-3 owns the full handoff
  (instructions, memory, last 20 messages, open threads and cards), K5 (80 %, overflow) and K7.

---

## Smaller gaps

### HA27 (Minor): the clock lint rule bans timers the package and CLI must use

- Plan M1-3 and §5 lint rule: "no direct time reads outside `clock/`". `Clock` lives in `projectd/src/clock`. The
  pi package (5 s `welcome` wait, `bash.gate_ack_timeout`, 30 s request timeout, 5 s exit on EOF) and the CLI
  (`--wait`, 10 s start wait) read time too. They cannot import projectd's clock, and `protocol` has "no Node-only
  deps".
- **Fix:** scope the rule to `packages/projectd/**`. Have the package and CLI take their durations from `welcome.limits`
  and config, using the real clock (pi children keep real time, 06 §2.2).

### HA28 (Minor): config values or dependencies are missing

- M1-6 acceptance "unpriced model without token caps rejected" needs pi's model price table. M1-6 depends only on
  M1-2, and the config schema lives in `protocol`, which has no Node deps. `files_put` has "`E_CAP` (dir quota)"
  (04 §1.2), but no quota value exists in 04 §6 or the "fixed in code" list. The 7-day proposal expiry (03 §6.4) and
  the 7-day agent-dir retention (03 §1.3) are in neither.
- **Fix:** do the price cross-check in `projectd/src/config` (the pi dependency is allowed there), and test it with a
  stub price table in M1-6. Add `files.quota_bytes` (for example `100MiB` per thread), `memory.proposal_ttl` (`7d`)
  and `log.failed_agent_dir_days` (`7`) to 04 §6, or to its fixed list.

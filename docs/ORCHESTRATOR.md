# Orchestrator state (pi-projects)

This file is the orchestrator session's durable memory (paths below are relative to docs/). Read it first after a context reset or a new session.
Keep it short. Details live in the files it links to, never in chat.

## Rules for the orchestrator session
- The orchestrator delegates; it does not read big files or source trees itself.
- Every subagent writes its full output to a file under `reviews/` (or later `work/`) and returns ≤15 lines.
- The orchestrator reads only summaries and `reviews/00-consolidated.md`, not the raw per-agent reports, unless it needs one finding.
- Model choice: Opus for judgement-heavy review/design (state machines, consistency, pi feasibility);
  Sonnet for mechanical or checklist work (readiness, schema drafting, link checks); Haiku for lookups.
- After each phase, update "Status" and "Decisions" below.

## Status
- Phase 0: PRD evaluation (rev 2). In progress, 2026-11-29.
  - 01-consistency (Opus), 02-liveness-logic (Opus), 03-pi-feasibility (Opus, against pi source), 04-readiness (Sonnet).
  - External cross-check: Astra Codex (prompt in `reviews/astra-prompt.md`), result to be saved as `reviews/05-astra.md`.
  - 04 done: R1-R23 (5 Blocker/12 Major/6 Minor). Effort ~12-16 wk not 7-8; spike lacks gates; no wire formats/DDL/tool schemas.
    Orchestrator correction: R7 "language never named" is wrong, §1 says Node; the real issue is that Node has no
    native SO_PEERCRED/flock/sd_notify, so a native addon or helper is needed. Keep that part.
  - 01 done: C1-C42 (6 Blocker/19 Major/17 Minor). Top: report-state↔thread-state unmapped; irreversible gate
    has nothing to guard in v1; §7.2 thread argv missing --no-mcp/-nc (spot-checked, confirmed); readonly gets
    job_start(cmd); memory prefix nonce card has no mechanism; nudge vs terminate:true clash.
  - 02 done: L1-L21 + 10 minor (3 Blocker/18 Major/10 Minor). Top: settled child after report(working)/unknown
    matches no rung (slot leak, G3); 3 competing post-abort rules; startup kills recorded pgids without ownership
    check; no side-effect/commit ordering, no outbound outbox; idempotency key ignores args, child sends not serialised.
    Orchestrator note: L13 (suspend detection) is fixable by comparing wall delta vs monotonic delta, or by using
    CLOCK_BOOTTIME on Linux. Verify during consolidation. L1 overlaps C1.
  - 05 Astra in: 25 items (6 Blocker/19 Major). New vs ours: bash spawns detached so pgid kill misses it; terminate:true
    needs all batch results terminal; concurrent tools vs single open_tool; RPC preflight fail before agent_start;
    --agent-dir moves auth.json; macOS getpeereid has no pid; provider env vars leak to bash; worktree lifecycle;
    decision lifecycle; G6 has no v1 project cap; #25 proposes cutting the ladder/heuristics. Pi claims A1-A6 sent to 03.
  - 03 done: pi v1.7.0 (fb0fe82); 53 claims: 44 verified, 5 wrong, 4 unverifiable. Confirms Astra A1 (bash detached →
    pgid kill misses tools), A2 (terminate needs all results), A3 (-nc needed), A6 (auth.json under agentDir; symlink fix).
    New: setAutoCompaction(false) is global (writes settings.json); no per-server MCP opt-in; Node/macOS peer-cred
    needs native addon; spawnHook only via bash override; bash has no default timeout. All Astra pi claims A1-A6 VERIFIED (A4 concurrent tools; A5 preflight fail = success:false, no agent_start).
  - 06 (Opus) running: evaluate nicobailon/pi-subagents for reuse (operator suggestion) → reviews/06-pi-subagents.md.
- Next: consolidate → decide fixes with operator → PRD rev 3 → spike (§14).

## Known facts
- Local pi upgraded to 1.7 on 2026-11-29 (`~/.pi/agent`), matching the PRD's 1.7.0 target.
- Docs the PRD cites are missing from this folder: `../decisions/orchestrator-stack.md`, `../decisions/mcp-events.md`,
  `pi-projects-orchestrator-design.md`.

## Goal (operator, 2026-11-29 12:01)
Produce the FINAL implementation plan. Resolve every blocker and issue with subagents and pick the best solution
(the orchestrator decides and records each choice with a rationale). At the end, have Fable at medium effort review it,
then fold in its feedback.

## Mandate (operator, 2026-11-29 12:41)
After the Fable review and finalisation, run a few Opus issue-finding agents on the final plan and address every finding.
Then implementation is APPROVED: implement all of v1 per docs/plan.md, following the AGENT.md workflow
(issue → worktree → PR → checks → squash merge), and test end to end. Critical or important decisions go to Fable
(Agent model "fable"), NOT to the operator. Record each Fable ruling in design/00-decisions.md.

## Operator directive (12:57)
Ignore time and effort estimates: coding agents implement this in about a day. Gates are about quality only. Anything deferred only to save time
comes back into v1 (D59).

## Pipeline
1. 00-consolidated.md (Opus) + 06-pi-subagents.md (Opus): in flight.
2. Theme resolution docs in `design/` (Opus, parallel): run-state machine + watchdog; crash consistency + store;
   process control + launch + security.
3. Specs in `design/` (schema DDL, tool schemas, wire formats, CLI, config): after step 2.
4. `prd.md` rev 3 + `plan.md` (milestones, spike gates, acceptance tests).
5. Fable medium review → `reviews/07-fable.md` → fold in → final.

## Progress
- 00-consolidated done: 67 issues P1-P67 (12 B/37 Ma/18 Mi), 6 rejected, D1-D12, spike S1-S19, edit plan. §2 filled
  from 06 (pi-subagents verdict: borrow patterns, no dependency).
- Decisions D1-D14 taken by orchestrator under delegation → design/00-decisions.md.
- Step 2 running (Opus x3): design/01-runtime.md (themes A,B,I,J; owns state enums), design/02-store.md (C,K,L-store),
  design/03-process-security.md (D,E,F,G,H).
- D23 (Rex via SSH) pending operator OK; D24 remote-thread seams (ChildHost, WorkspaceProvider) must appear in 04 and plan.
- Step 3 (after step 2): design/04-interfaces.md (tool schemas, wire formats, CLI, config, remaining L items) and
  reconciliation of enums across 01-03.

- Step 2 done: 01-runtime (11 thread states, 24/25 P resolved), 02-store (31 tables, DDL loads), 03-process-security
  (17/19 resolved, 9 pi APIs need probes). Decisions D15-D38 recorded; D34 overridden (no SSH_AUTH_SOCK by default).
- Reconciliation agent (Opus) editing 01-03 → design/05-reconciliation.md. Then 04-interfaces, then prd rev 3 + plan.md.

- Astra round 2 sent by operator (reviews/astra-prompt-2.md: fd3/CLOEXEC, bash override, auth symlink, fcntl lock) → save as reviews/08-astra-2.md.
- Eval research (Opus, web) running → design/06-evals.md; its projectd requirements must go into 04-interfaces and plan.

- Astra-2 saved (reviews/08-astra-2.md), applied by the reconciler. Reconciliation done (~105 edits, 05-reconciliation.md); U1-U7 ruled as D39-D45
  (D39: no auto-push by default).
- 04-interfaces (Opus) running. Left for plan.md: P61-P65, P67. Deferred to v1.1: P35, P44.

- 06-evals done: custom `pp eval` on vitest + vitest-evals (as pi-mono packages/evals), pi-ai faux provider; tiers T1-T5;
  32 scenarios (70/30 held-out); 5 repeats per arm, paired bootstrap; ~24 eng-days; ~$250 first baseline. Requirements sent to 04
  (test hooks must be impossible in release builds).

- 04-interfaces done (24 tools, 22 CLI cmds, 98 config keys, 33 error codes); D46-D53 recorded.
- Repo: public https://github.com/gscode1/pi-projects (initial commit d573541 on main). All docs under docs/. AGENT.md (+CLAUDE.md → @AGENT.md)
  follows the cela workflow: issue → worktree → PR, so the main checkout gets no commits.
- Issue #1, worktree ../worktrees/pi-projects-plan (branch 1-plan-rev3): plan.md (Opus) + prd rev 3 (Opus) running in parallel.
  Next: verify both → Fable medium review → docs/reviews/07-fable.md → fold in → PR closes #1.

- plan.md + prd rev 3 committed (19ca24d). Fable review: docs/reviews/07-fable.md (1 B/13 Ma/14 Mi), verdict "architecture right, 14 wk
  committed". Rulings are binding. The Opus apply agent is folding them in (docs/reviews/07-fable-applied.md). Next: 3 Opus issue hunters.

- Fable fold-in done (27/28; FB16 not adopted because of D59). Counts: 23 role tools, 69 issues, 29 probes (14 stage A + 15 stage B), 32 scenarios,
  FS-1..18. No time estimates anymore (D59). Next: 3 Opus hunters → docs/reviews/09-hunt-*.md → fixer → PR.

- Hunts done: A 29 (2B), B 27 (1B), C 21 (3 HIGH; faux cost=0, faux scripting across respawn, fake-clock gap detection). Opus fixer is applying them
  → 09-hunt-applied.md. Then CRITICAL new decisions go to Fable, then commit, PR, merge, M0.

- Hunt fixes D60-D81 committed; Fable critical rulings (all AMEND) applied: docs/reviews/10-fable-critical.md. 72 issues, 29 probes, FS-1..19.
  Next: PR for #1, merge, then M0 spike (stage A, 14 probes gate M2; M1 in parallel).

## Decisions (operator)
- Delegated to orchestrator ("find best solution"); see design/00-decisions.md.

# AGENTS.md

## Project

pi-projects: one person, one *project*. The operator chats with a coordinator agent, and the coordinator delegates each goal to a *thread*, which is a separate pi session. `projectd` is a small deterministic Node supervisor that runs no LLM. It is the only writer of the project store (SQLite). It owns the watchdog, timers, outbox and channels, and it runs the coordinator and every thread as pi 1.7.0 RPC child processes. A thin pi package (`pi-projects`) runs in every child. Stack: TypeScript (Node). License: MIT.

Status: design only, nothing is built yet. Read `docs/plan.md` first, once it exists. Until then, read `docs/prd.md`, then `docs/design/00-decisions.md` and `docs/design/01-06`. Use the terms in the PRD and the design docs in code (project, operator, coordinator, thread, run, turn, `projectd`, `ChildHost`, `WorkspaceProvider`, outbox, operation, card). Do not invent synonyms. State, event, tool and table names are defined in `docs/design/01-runtime.md`, `02-store.md` and `04-interfaces.md`.

## Toolchain

- Pin exact versions of pi (`@earendil-works/pi-coding-agent` 1.7.0 and its `pi-ai`/`pi-agent` packages), of the SQLite binding, and of `typebox` at pi's own version (1.3.27, D79). Upgrade only on purpose, and rerun the spike probes when you do.
- The check command (it must pass before any PR) is defined in M1. Until then, every PR states which checks ran.
- Tests must not depend on run order, fixed ports, paths outside a temp dir, the real clock, or global state that is left unreset. Use the injectable clock (`PP_CLOCK`, lockstep ticks) and the `pp-faux` extension over pi-ai's faux core (D78). Give every test a timeout so a hang fails the test.
- Eval tiers and when they run are in `docs/design/06-evals.md`. A change to prompts, tools, limits or the model runs the T3 smoke run and reports baseline vs candidate.

## Git workflow (mandatory)

- Start every change from a GitHub issue. Reuse an existing one if there is one: `gh issue list --state all --search "<words>"`. Otherwise create one: `gh issue create -t "<title>" -b "<problem, expected outcome>"`. Name the branch `<issue-number>-<slug>`.
- Use one worktree per change, cut from a fresh `origin/main`: `git fetch && git worktree add ../worktrees/pi-projects-<topic> -b <topic> origin/main`. The main checkout stays on `main` and gets no commits.
- Make small commits, one logical change each, with imperative subjects. No WIP or fixup commits in a PR.
- Push explicitly: `git push -u origin <topic>`.
- Open the PR with `gh pr create --fill`. The body has `Closes #<n>.`, what changed, why, and which checks ran.
- Merge only after all checks pass: `gh pr merge --squash --delete-branch <n>`.
- Clean up afterwards: `git -C <main checkout> pull --ff-only`, remove the worktree, delete the local branch, and confirm the issue is closed.
- Never force-push to `main`, rewrite shared history, or bypass checks.

## Coding rules

- Keep modules small, typed and deep. Use strict TypeScript and no `any`.
- Do not add an abstraction with only one implementation. The exceptions are `ChildHost` and `WorkspaceProvider` (D24): they are seams for remote threads, and the test fakes are their second implementation.
- Match the existing style. Comments explain why, not what.
- Respect component boundaries: `projectd` (supervisor, store, watchdog), the `pi-projects` package (runs inside children), channels and the `pp` CLI. Children reach the store, files and memory only through the agent channel, never through the filesystem.
- Liveness and every rule that matters are enforced in `projectd` code, not in prompts. A prompt may state a rule only if code enforces it, or if it is labelled as guidance.
- Docs are the contract. If code and docs disagree, fix one of them in the same PR. Record new decisions in `docs/design/00-decisions.md` (or `docs/decisions/` once it exists) in the same PR.
- Enforce architectural invariants with tests, for example: the coordinator's tools equal its allowlist, `bash -c env` in a thread shows no `PP_*` and no provider keys, and a thread cannot reach the operator socket.
- Never delete or skip a failing test to get green.

## Secrets and data

- Never commit `.env` files, keys, tokens, credentials or `auth.json`. Never print or log secret values.
- Provider credentials stay in the per-child `auth.json` symlink. They never go into a thread's bash environment or into MCP server environments.
- Tests use temp state dirs (`XDG_DATA_HOME` pointed at a temp dir) and the faux provider. Never run tests against a real project's state dir or the user's `~/.pi/agent`.
- Test-only hooks (`pp-faux`, `pp-chaos`, `PP_CLOCK`, `PP_FAULT`, `PP_TEST_FAUX_DIR`, `PP_TEST_CHAOS_DIR`, `PP_BOOT_ID`, `pp eval`) must be impossible to enable in a release build (D53).

## Working as an AI agent

- Plan, implement, then verify. Run the checks and read the diff before you report done.
- A subagent's report is not proof. Verify it yourself.
- Give each worker a self-contained brief: the goal, the docs and files involved, the acceptance checks, and what not to touch.
- Stop and ask before any irreversible action, or when a request contradicts `docs/plan.md` or the design docs.

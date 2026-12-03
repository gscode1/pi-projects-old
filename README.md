# pi-projects

A project-scoped agent orchestrator built on [pi](https://github.com/badlogic/pi-mono). You chat with one coordinator
agent per project. It delegates each goal to a thread, a separate pi session, and reports back. A small deterministic
supervisor, `projectd`, keeps everything alive and accountable: it runs no LLM, owns the store, the watchdog, the timers
and the outbox, and makes sure every failure ends in a message to you.

**Status: design phase. Nothing is built yet.**

## Docs

| Doc | What it is |
|---|---|
| [docs/prd.md](docs/prd.md) | Requirements and design |
| [docs/plan.md](docs/plan.md) | Implementation plan: spike, milestones, acceptance tests (in progress) |
| [docs/design/](docs/design/) | Normative design specs: decisions, runtime, store, process and security, interfaces, evals |
| [docs/reviews/](docs/reviews/) | Reviews of the PRD and how each finding was resolved |
| [AGENTS.md](AGENTS.md) | Rules for coding agents and contributors |

## Security

Threads run as your OS user. When you ask for it, a code thread can push, open a pull request or deploy with your
credentials: `HOME` (`gh` auth, git credential helpers), your SSH agent (`threads.ssh_agent`, on by default for code
threads; a running thread can use it, never for readonly threads or the coordinator) and any variables you list in `threads.bash_env_passthrough`.
There is no irreversible-action gate in v1 (D3, D274); protect remotes with branch protection and scoped tokens.

## License

MIT

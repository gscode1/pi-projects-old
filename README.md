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
| [AGENT.md](AGENT.md) | Rules for coding agents and contributors |

## License

MIT

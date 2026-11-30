// `pp run forget <run> --reason <text> [--yes]` (04 §5; D40, D194): releases the slot of a run that survived SIGKILL.
// projectd accepts only `run_state=ending` with `proc_status=unkillable`; `pp` checks that first (a dry run), then asks
// for confirmation (D32 as reversed: interactive, no TTY gate; `--yes` skips) because the process may still be alive.

import { CliError, EXIT, lastValue, parseFlags, usage } from "../args.ts";
import type { Ctx, Result } from "../context.ts";
import { withClient } from "../session.ts";
import type { Command } from "./command.ts";

async function forget(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const p = parseFlags(argv, { bool: ["--yes"], value: ["--reason"] });
  const reason = lastValue(p, "--reason");
  if (p.positionals.length !== 1 || reason === undefined) {
    throw usage("usage: pp run forget <run> --reason <text> [--yes]");
  }
  const run_id = p.positionals[0] ?? "";
  return withClient(ctx, async (client): Promise<Result> => {
    const check = await client.call("run.forget", { run_id, reason, dry_run: true });
    if (!p.bools.has("--yes")) {
      const where = check.thread_id === undefined ? "the coordinator's run" : `${check.thread_id}'s run`;
      const ok = await ctx.confirm(
        `Forget ${where} ${run_id}? Its process survived SIGKILL and may still be running; forgetting only frees its slot.`,
      );
      if (!ok) throw new CliError(EXIT.error, "E_DECLINED", "not confirmed; the run was not forgotten");
    }
    const out = await client.call("run.forget", { run_id, reason });
    return { data: out, lines: [`run ${run_id} forgotten; its slot is free`] };
  });
}

async function run(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const [sub, ...rest] = argv;
  if (sub !== "forget") throw usage("usage: pp run forget <run> --reason <text> [--yes]");
  return forget(ctx, rest);
}

export const runCmd: Command = {
  name: "run",
  summary: "forget an unkillable run (asks first)",
  usage: ["run forget <run> --reason <text> [--yes]"],
  run,
};

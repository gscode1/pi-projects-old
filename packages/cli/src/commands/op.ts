// `pp op resolve <op> --done | --not-done` (04 §5, 02 §1.5): the operator settles an `uncertain` operation. `--done`
// records that the effect happened; `--not-done` marks it failed, so a later call may run it again.

import { parseFlags, usage } from "../args.ts";
import type { Ctx, Result } from "../context.ts";
import { withClient } from "../session.ts";
import type { Command } from "./command.ts";

const USAGE = "usage: pp op resolve <op> --done | --not-done";

async function run(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const [sub, ...rest] = argv;
  if (sub !== "resolve") throw usage(USAGE);
  const p = parseFlags(rest, { bool: ["--done", "--not-done"] });
  const done = p.bools.has("--done");
  if (p.positionals.length !== 1 || done === p.bools.has("--not-done")) throw usage(USAGE);
  const op_id = p.positionals[0] ?? "";
  return withClient(ctx, async (client): Promise<Result> => {
    const out = await client.call("op.resolve", { op_id, outcome: done ? "done" : "not_done" });
    return { data: out, lines: [`operation ${op_id} resolved: ${done ? "done" : "not done (may run again)"}`] };
  });
}

export const op: Command = {
  name: "op",
  summary: "resolve an uncertain operation",
  usage: ["op resolve <op> --done | --not-done"],
  run,
};

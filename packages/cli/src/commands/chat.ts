// `pp chat` (04 §5, D129): a launcher for pi with the operator extension; it has no UI of its own. M6-1 owns only its
// exit-code entry: no `pi` on PATH is exit 4 (D170). M6-3 builds the launcher on `findOnPath`.

import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { toolMissing, usage } from "../args.ts";
import type { Ctx, Result } from "../context.ts";
import type { Command } from "./command.ts";

/** The first executable `name` on `env.PATH`, like a shell would find it. */
export function findOnPath(name: string, env: Ctx["env"]): string | undefined {
  for (const dir of (env["PATH"] ?? "").split(delimiter)) {
    if (dir === "") continue;
    const file = join(dir, name);
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // not here
    }
  }
  return undefined;
}

async function run(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  if (argv.length > 0) throw usage("pp chat takes no arguments");
  if (findOnPath("pi", ctx.env) === undefined) throw toolMissing("pi");
  throw usage("pp chat is not available yet (M6-3)");
}

export const chat: Command = {
  name: "chat",
  summary: "chat with the coordinator in pi (launcher)",
  usage: ["chat"],
  run,
};

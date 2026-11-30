// __pp_test_sentinel__ cli/eval-run. Test builds only (04 §8.6, D53). `pp eval run` hands its flags to the eval
// runner of the repository checkout (`scripts/run-eval.mjs`, `pnpm eval:run`), which builds the test bundles, runs
// the trials over the operator socket and prints the report; the exit code is the runner's. The evals package lives
// beside the checkout, never in a bundle, so the verb finds the checkout from `PP_REPO_ROOT` or from where `pp` runs.

import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CliError, EXIT, usage } from "../args.ts";
import type { Ctx, Result } from "../context.ts";

const RUNNER = join("scripts", "run-eval.mjs");

/** The checkout holding `scripts/run-eval.mjs`: `PP_REPO_ROOT`, else the first parent of the `pp` file or cwd that has it. */
export function findRepoRoot(env: Ctx["env"], cwd: string, entry: string | undefined): string | undefined {
  const explicit = env["PP_REPO_ROOT"];
  if (explicit !== undefined && explicit !== "")
    return existsSync(join(explicit, RUNNER)) ? resolve(explicit) : undefined;
  const starts = [cwd, ...(entry === undefined ? [] : [dirname(realpathSync(entry))])];
  for (const start of starts) {
    for (let dir = resolve(start); ; dir = dirname(dir)) {
      if (existsSync(join(dir, RUNNER))) return dir;
      if (dirname(dir) === dir) break;
    }
  }
  return undefined;
}

export function evalRun(ctx: Ctx, argv: readonly string[]): Result {
  const [verb, ...rest] = argv;
  if (verb !== "run")
    throw usage("usage: pp eval run [--smoke | --scenarios a,b] [--repeats n] [--dry-run] [--out dir] ...");
  const root = findRepoRoot(ctx.env, ctx.cwd, process.argv[1]);
  if (root === undefined) {
    throw new CliError(
      EXIT.notFound,
      "E_NOT_FOUND",
      `pp eval run needs the pi-projects checkout (${RUNNER}); set PP_REPO_ROOT`,
    );
  }
  const res = spawnSync(process.execPath, [join(root, RUNNER), ...rest], {
    cwd: root,
    stdio: "inherit",
    env: { ...ctx.env },
  });
  const code = res.status ?? EXIT.error;
  return { data: { exit_code: code, runner: join(root, RUNNER) }, lines: [], exit: code };
}

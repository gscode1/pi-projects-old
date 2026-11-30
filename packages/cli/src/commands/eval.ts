// `pp eval run [flags]` (R-E9, D174): a test-build-only verb (D53). The table lists it only when `__PP_TEST__`, so a
// release `pp` answers it as any unknown command and `--help` does not show it. The work is in `../testing/eval-run.ts`,
// which a release bundle drops.

import type { Command } from "./command.ts";

export const evalVerb: Command = {
  name: "eval",
  summary: "run eval scenarios (test builds only)",
  usage: ["eval run [--smoke | --scenarios a,b] [--repeats n] [--parallel n] [--dry-run] [--out dir]"],
  async run(ctx, argv) {
    if (__PP_TEST__) return (await import("../testing/eval-run.ts")).evalRun(ctx, argv);
    throw new Error("unreachable: eval is not in a release build");
  },
};

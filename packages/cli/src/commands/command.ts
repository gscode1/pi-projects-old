// The shape of a `pp` verb. Adding one (M6-2..M6-6 and later), in three steps:
//
//   1. Create `commands/<verb>.ts` exporting `const <verb>: Command = { name, summary, usage, run }`.
//      `run(ctx, argv)` gets argv WITHOUT the verb and the global flags; parse its own flags with `parseFlags`.
//      Sub-verbs (`thread show`, `daemon stop`) are the verb's own business; the table is first-word only.
//   2. Add one line to `commands/index.ts`: the import, and the entry in `COMMANDS`.
//   3. Return a `Result`: `data` is the `--json` payload (the socket result shape, 04 §5), `lines` the human text.
//      Never print: the dispatcher prints. Throw `CliError`/`usage()`/`PpError`; `toCliError` maps them to 04 §5
//      exit codes, so a verb never picks an exit number itself (a non-error non-zero exit, e.g. doctor, is `Result.exit`).
//
// Shared helpers: `session.ts` (`projectOf`, `withClient` starts projectd unless `--no-start`, `withRunningClient` and
// `readOnlyView` never start it and fall back to `project.db` read-only), `output.ts` (`table`, `ago`), `daemon.ts`
// (connect/start), `project.ts` (discovery), `args.ts` (flags, durations, exit codes).
// Set `readOnly: true` for the commands 04 §5 marks (ro): the dispatcher then forces `--no-start`, so such a verb
// cannot start projectd even by mistake. A verb that must start it regardless (`daemon start`) clears it on its copy
// of the context.

import type { Ctx, Result } from "../context.ts";

export interface Command {
  /** The first word on the command line. */
  name: string;
  /** One line for `pp --help`. */
  summary: string;
  /** Usage lines for `pp --help`, without the leading `pp `; first one is the headline form. */
  usage: readonly string[];
  /** 04 §5 (ro): never starts projectd. */
  readOnly?: boolean;
  run(ctx: Ctx, argv: readonly string[]): Promise<Result>;
}

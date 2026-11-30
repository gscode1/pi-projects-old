// What every command gets: the environment, global flags and the two output streams (04 §5 "Output").

import type { Env } from "@pp/projectd";

export interface Ctx {
  env: Env;
  cwd: string;
  json: boolean;
  /** `--no-start`: never start projectd on demand. Forced on for a command declared `readOnly`. */
  noStart: boolean;
  /** `--quiet`: no warnings on stderr (results and errors still print). */
  quiet: boolean;
  /** `--color` resolved against the TTY and `NO_COLOR`: true only when ANSI may be written to stdout. */
  color: boolean;
  project?: string;
  socket?: string;
  /** `hello.client` when it is not `pp/<version>` (the pi extension says `pp-pi/<version>`, D129). */
  client?: string;
  /** stdout. In `--json` mode only the final object goes here. */
  out(text: string): void;
  /** stderr: human-mode errors and unfiltered diagnostics. Warnings go through `warn`. */
  err(text: string): void;
  /** A `pp: warning:` line on stderr unless `--quiet`. */
  warn(text: string): void;
  /**
   * Asks a yes/no question on stderr and reads one line from stdin; no TTY is required (D32 reversed, so `ssh host pp
   * deliver` works). false on "no", on end of input, and when the host gave no way to ask.
   */
  confirm(question: string): Promise<boolean>;
}

/** A command's result: human lines (printed unless `--json`) and the `data` of the `--json` object. */
export interface Result {
  data: unknown;
  lines: string[];
  exit?: number;
  /** The verb wrote its output itself through `ctx.out` (a stream, 04 §5 "Output"): the dispatcher prints nothing. */
  streamed?: boolean;
}

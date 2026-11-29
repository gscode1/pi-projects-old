// What every command gets: the environment, global flags and the two output streams (04 §5 "Output").

import type { Env } from "@pp/projectd";

export interface Ctx {
  env: Env;
  cwd: string;
  json: boolean;
  /** `--no-start`: never start projectd on demand. */
  noStart: boolean;
  project?: string;
  socket?: string;
  /** stdout. In `--json` mode only the final object goes here. */
  out(text: string): void;
  /** stderr: warnings and human-mode errors. */
  err(text: string): void;
}

/** A command's result: human lines (printed unless `--json`) and the `data` of the `--json` object. */
export interface Result {
  data: unknown;
  lines: string[];
  exit?: number;
}

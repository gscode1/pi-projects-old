// Ids a verb takes on the command line.

import { usage } from "../args.ts";

/** `t3` or `3` → `t3`. */
export function threadRef(text: string | undefined, verb: string): string {
  const m = text === undefined ? null : /^t?([1-9][0-9]*)$/u.exec(text);
  if (m === null) throw usage(`${verb} needs a thread id (t3 or 3)`);
  return `t${m[1] ?? ""}`;
}

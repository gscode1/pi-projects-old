/** An errno-style error, the shape `node:fs` and `git` wrappers throw, for provider fakes. */
export function errnoOf(code: "ENOSPC" | "EIO", what: string): NodeJS.ErrnoException {
  const e: NodeJS.ErrnoException = new Error(`${code}: ${what}: no space left on device`);
  e.code = code;
  return e;
}

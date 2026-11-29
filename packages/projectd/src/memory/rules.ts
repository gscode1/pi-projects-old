// The memory rules that hold for every writer (03 §6.3): reserved prefixes, the row and size caps and the
// secret-shape filter (D37 as amended by Fable FB20, D114). The caps are fixed in code, not config (04 §6).

import { PpError } from "@pp/protocol";

/** Rows in `memory` (expired rows are purged before the count, D112). */
export const MEMORY_MAX_ROWS = 50;
/** Characters (code points) per value; the store CHECK counts the same way. */
export const MEMORY_MAX_CHARS = 300;
/** Open proposals project-wide, so a looping thread cannot flood the store or the digest (D113). */
export const MAX_OPEN_PROPOSALS = 50;

/** Writable only by `pp memory set|delete` on the operator socket (D3, P37). */
export const RESERVED_PREFIXES = ["policy/", "approval/", "cred/", "env/"] as const;

export function isReserved(key: string): boolean {
  return RESERVED_PREFIXES.some((p) => key.startsWith(p));
}

/** Known credential prefixes, each at a token start and followed by a token-shaped tail (D114). */
const KEY_PREFIXES: readonly { name: string; re: RegExp }[] = [
  { name: "sk-", re: /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{8,}/ },
  { name: "ghp_", re: /(?<![A-Za-z0-9])ghp_[A-Za-z0-9]{8,}/ },
  { name: "github_pat_", re: /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{8,}/ },
  { name: "xox", re: /(?<![A-Za-z0-9])xox[a-z]-[A-Za-z0-9-]{8,}/ },
  { name: "AKIA", re: /(?<![A-Za-z0-9])AKIA[A-Z0-9]{16}/ },
  { name: "-----BEGIN", re: /-----BEGIN/ },
];

/** The generic rule: a run of ≥ 40 base64-alphabet characters (url-safe included). */
const LONG_RUN = /[A-Za-z0-9+/=_-]{40,}/g;

/**
 * Why `text` looks like a secret, or undefined. Only a long run that mixes upper and lower case counts, so a git sha
 * (40 lowercase hex) and other lowercase hex or ids pass (Fable FB20).
 */
export function secretShape(text: string): string | undefined {
  for (const p of KEY_PREFIXES) if (p.re.test(text)) return `a known key prefix (${p.name})`;
  for (const m of text.matchAll(LONG_RUN)) {
    if (/[A-Z]/.test(m[0]) && /[a-z]/.test(m[0])) return "a long mixed-case base64-like run";
  }
  return undefined;
}

/** Code points, as SQLite's `length()` counts them. */
export function charCount(s: string): number {
  return [...s].length;
}

/** `E_SECRET` / `E_CAP` for one value; the `what` names the field in the message, never the value (04 §7.2). */
export function checkValue(value: string, what = "value"): void {
  if (charCount(value) > MEMORY_MAX_CHARS) {
    throw new PpError("E_CAP", `${what} is over ${MEMORY_MAX_CHARS} characters`);
  }
  checkSecret(value, what);
}

export function checkSecret(text: string, what: string): void {
  const why = secretShape(text);
  if (why !== undefined) {
    throw new PpError(
      "E_SECRET",
      `${what} looks like a secret (${why}); memory never holds secrets, store a pointer such as "use gh auth" instead`,
    );
  }
}

export function reservedError(key: string, tool: string): PpError {
  return new PpError(
    "E_RESERVED",
    `${key} is reserved (${RESERVED_PREFIXES.join(" ")}); ${tool} cannot write it, ask the operator to run ` +
      `\`pp memory set\``,
    { key },
  );
}

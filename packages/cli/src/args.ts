// Argument parsing and exit codes for `pp` (04 §5). Global flags may stand anywhere on the line; `--` ends flags.

import { ERROR_CODES, type ErrorCode, PpError } from "@pp/protocol";

/** 04 §5 exit codes. */
export const EXIT = {
  ok: 0,
  error: 1,
  usage: 2,
  unreachable: 3,
  notFound: 4,
  rejected: 5,
  permission: 6,
  timeout: 7,
  /** `pp doctor` (M9): warnings / failures. Reserved here so the table is whole. */
  doctorWarnings: 8,
  doctorFailures: 9,
  interrupted: 130,
} as const;

/** An error `pp` reports and exits with. `code` is the `--json` error code (04 §7.1, or a CLI-only one). */
export class CliError extends Error {
  readonly exit: number;
  readonly code: string;
  constructor(exit: number, code: string, message: string) {
    super(message);
    this.name = "CliError";
    this.exit = exit;
    this.code = code;
  }
}

export const usage = (message: string): CliError => new CliError(EXIT.usage, "E_USAGE", message);

/** A tool `pp` shells out to (`pi` for `pp chat`) is not on PATH: exit 4, one line naming it (D170). */
export const toolMissing = (tool: string): CliError =>
  new CliError(EXIT.notFound, "E_TOOL_NOT_FOUND", `${tool} not found on PATH`);

/** Socket errors → exit codes (04 §5). */
export function exitFor(code: string): number {
  switch (code) {
    case "E_UNAVAILABLE":
      return EXIT.unreachable;
    case "E_NOT_FOUND":
      return EXIT.notFound;
    case "E_STATE":
    case "E_CONFLICT":
    case "E_STALE_REVISION":
    case "E_OVER_LIMIT":
      return EXIT.rejected;
    case "E_ANCESTRY":
    case "E_NOT_ALLOWED":
    case "E_RESERVED":
      return EXIT.permission;
    case "E_USAGE":
      return EXIT.usage;
    default:
      return EXIT.error;
  }
}

export function toCliError(e: unknown): CliError {
  if (e instanceof CliError) return e;
  if (e instanceof PpError) return new CliError(exitFor(e.code), e.code, e.message);
  return new CliError(EXIT.error, "E_INTERNAL", e instanceof Error ? e.message : String(e));
}

export function retryable(code: string): boolean {
  return Object.hasOwn(ERROR_CODES, code) ? ERROR_CODES[code as ErrorCode].retryable : false;
}

export interface FlagSpec {
  /** Flags without a value. */
  bool?: readonly string[];
  /** Flags with one value (`--x v` or `--x=v`); repeated ones keep every value. */
  value?: readonly string[];
}

export interface Parsed {
  positionals: string[];
  bools: Set<string>;
  values: Map<string, string[]>;
}

export function parseFlags(argv: readonly string[], spec: FlagSpec): Parsed {
  const bool = new Set(spec.bool ?? []);
  const value = new Set(spec.value ?? []);
  const out: Parsed = { positionals: [], bools: new Set(), values: new Map() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a === "--") {
      out.positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!a.startsWith("-") || a === "-") {
      out.positionals.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const flag = a.startsWith("--") && eq > 0 ? a.slice(0, eq) : a;
    if (bool.has(flag) && eq < 0) {
      out.bools.add(flag);
    } else if (value.has(flag)) {
      const v = eq > 0 && flag !== a ? a.slice(eq + 1) : argv[++i];
      if (v === undefined || v === "") throw usage(`${flag} needs a value`);
      out.values.set(flag, [...(out.values.get(flag) ?? []), v]);
    } else {
      throw usage(`unknown option ${JSON.stringify(a)}`);
    }
  }
  return out;
}

export function lastValue(p: Parsed, flag: string): string | undefined {
  return p.values.get(flag)?.at(-1);
}

/** `30s`, `5m`, `1h`, `500ms` → ms. */
export function parseDuration(text: string): number {
  const m = /^(\d+)(ms|s|m|h)$/.exec(text);
  if (m === null) throw usage(`invalid duration ${JSON.stringify(text)} (e.g. 30s, 5m, 1h)`);
  const n = Number(m[1]);
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[2] as "ms" | "s" | "m" | "h"];
  return n * unit;
}

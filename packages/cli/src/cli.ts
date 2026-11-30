// `pp [global flags] <command> [args]` (04 §5). The verbs live in the command table (`commands/index.ts`, pattern in
// `commands/command.ts`); this file parses the global flags, dispatches, and turns a result or an error into output and
// an exit code. A command of 04 §5 that is not in the table exits 2 until its milestone. `--json` prints exactly one
// object on stdout.

import { CliError, EXIT, retryable, toCliError, usage } from "./args.ts";
import { COMMANDS } from "./commands/index.ts";
import type { Ctx } from "./context.ts";

const GLOBAL_USAGE =
  "usage: pp [--project <id|path>] [--socket <path>] [--json] [--no-start] [--quiet] [--color auto|always|never] <command> [args]";

export function helpText(): string {
  const lines = COMMANDS.flatMap((c) =>
    c.usage.map((u, i) => `  ${u.padEnd(30)}${i === 0 ? ` ${c.summary}` : ""}`.trimEnd()),
  );
  return [GLOBAL_USAGE, "", "commands:", ...lines].join("\n");
}

export interface Io {
  out(text: string): void;
  err(text: string): void;
  /** Whether stdout is a terminal (for `--color auto`). */
  isTTY?: boolean;
  /** One yes/no question to the operator (see `Ctx.confirm`); without it every question is answered no. */
  confirm?(question: string): Promise<boolean>;
}

interface Global {
  ctx: Omit<Ctx, "out" | "err" | "warn" | "color" | "confirm">;
  color: "auto" | "always" | "never";
  rest: string[];
  help: boolean;
  version: boolean;
}

/** Global flags may stand anywhere; the rest (command and its args, in order) goes to the command. */
function parseGlobal(argv: readonly string[], env: Ctx["env"], cwd: string): Global {
  const g: Global = {
    ctx: { env, cwd, json: false, noStart: false, quiet: false },
    color: "auto",
    rest: [],
    help: false,
    version: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a === "--") {
      g.rest.push(...argv.slice(i));
      break;
    }
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const flag = eq > 0 ? a.slice(0, eq) : a;
    if (flag === "--project" || flag === "--socket" || flag === "--color") {
      const v = eq > 0 ? a.slice(eq + 1) : argv[++i];
      if (v === undefined || v === "") throw usage(`${flag} needs a value`);
      if (flag === "--project") g.ctx.project = v;
      else if (flag === "--socket") g.ctx.socket = v;
      else if (v === "auto" || v === "always" || v === "never") g.color = v;
      else throw usage(`--color takes auto, always or never, not ${JSON.stringify(v)}`);
    } else if (a === "--json") g.ctx.json = true;
    else if (a === "--no-start") g.ctx.noStart = true;
    else if (a === "--quiet") g.ctx.quiet = true;
    else if (a === "-h" || a === "--help") g.help = true;
    else if (a === "--version") g.version = true;
    else g.rest.push(a);
  }
  return g;
}

/** `--color auto`: a TTY, and `NO_COLOR` unset or empty (no-color.org). */
export function colorOn(mode: Global["color"], env: Ctx["env"], isTTY: boolean): boolean {
  if (mode !== "auto") return mode === "always";
  const noColor = env["NO_COLOR"];
  return isTTY && (noColor === undefined || noColor === "");
}

export async function run(argv: readonly string[], env: Ctx["env"], cwd: string, io: Io): Promise<number> {
  let json = argv.includes("--json");
  try {
    const g = parseGlobal(argv, env, cwd);
    json = g.ctx.json;
    if (g.version) {
      const v = { pp: __PP_PKG_VERSION__, build: __PP_TEST__ ? "test" : "release" };
      io.out(json ? JSON.stringify({ ok: true, data: v }) : `pp ${v.pp} (${v.build})`);
      return EXIT.ok;
    }
    const [name, ...args] = g.rest;
    if (g.help || name === undefined || name === "help") {
      io.out(helpText());
      return name === undefined && !g.help ? EXIT.usage : EXIT.ok;
    }
    const cmd = COMMANDS.find((c) => c.name === name);
    if (cmd === undefined) {
      throw new CliError(
        EXIT.usage,
        "E_USAGE",
        `unknown or unavailable command ${JSON.stringify(name)}; see pp --help`,
      );
    }
    const ctx: Ctx = {
      ...g.ctx,
      confirm: io.confirm?.bind(io) ?? (() => Promise.resolve(false)),
      // A (ro) verb cannot start projectd, whatever its code does.
      noStart: g.ctx.noStart || cmd.readOnly === true,
      color: colorOn(g.color, env, io.isTTY === true),
      out: io.out,
      err: io.err,
      warn: (t) => {
        if (!g.ctx.quiet) io.err(`pp: warning: ${t}`);
      },
    };
    const res = await cmd.run(ctx, args);
    if (res.streamed === true) return res.exit ?? EXIT.ok;
    if (json) io.out(JSON.stringify({ ok: true, data: res.data }));
    else for (const l of res.lines) io.out(l);
    return res.exit ?? EXIT.ok;
  } catch (e) {
    const ce = toCliError(e);
    if (json) {
      io.out(
        JSON.stringify({ ok: false, error: { code: ce.code, message: ce.message, retryable: retryable(ce.code) } }),
      );
    } else {
      io.err(`pp: ${ce.message}`);
    }
    return ce.exit;
  }
}

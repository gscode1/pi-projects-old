// `pp [global flags] <command> [args]` (04 §5). M3 serves `init`, `send`, `inbox`, `status` and `daemon`; every
// other command of 04 §5 exits 2 until its milestone. `--json` prints exactly one object on stdout (04 §5 "Output").

import { CliError, EXIT, retryable, toCliError, usage } from "./args.ts";
import { init } from "./commands/init.ts";
import { inbox, send } from "./commands/messages.ts";
import { daemon, status } from "./commands/status.ts";
import type { Ctx, Result } from "./context.ts";

type Command = (ctx: Ctx, argv: readonly string[]) => Promise<Result>;

const COMMANDS: Readonly<Record<string, Command>> = { init, send, inbox, status, daemon };

const HELP = `usage: pp [--project <id|path>] [--socket <path>] [--json] [--no-start] <command> [args]

commands:
  init [path] --model-map <type=model|model>... [--token-cap project=N,thread=N] [--push-remote <r>]
  send <text...> [--wait <dur>]   send one message to the coordinator
  inbox [--all] [--no-mark]        print unseen posts
  status [--unseen]                project and coordinator state (never starts projectd)
  daemon start|stop|status         run or stop this project's projectd
`;

export interface Io {
  out(text: string): void;
  err(text: string): void;
}

interface Global {
  ctx: Omit<Ctx, "out" | "err">;
  rest: string[];
  help: boolean;
  version: boolean;
}

/** Global flags may stand anywhere; the rest (command and its args, in order) goes to the command. */
function parseGlobal(argv: readonly string[], env: Ctx["env"], cwd: string): Global {
  const g: Global = { ctx: { env, cwd, json: false, noStart: false }, rest: [], help: false, version: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a === "--") {
      g.rest.push(...argv.slice(i));
      break;
    }
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const flag = eq > 0 ? a.slice(0, eq) : a;
    if (flag === "--project" || flag === "--socket") {
      const v = eq > 0 ? a.slice(eq + 1) : argv[++i];
      if (v === undefined || v === "") throw usage(`${flag} needs a value`);
      if (flag === "--project") g.ctx.project = v;
      else g.ctx.socket = v;
    } else if (a === "--json") g.ctx.json = true;
    else if (a === "--no-start") g.ctx.noStart = true;
    else if (a === "-h" || a === "--help") g.help = true;
    else if (a === "--version") g.version = true;
    else g.rest.push(a);
  }
  return g;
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
      io.out(HELP.trimEnd());
      return name === undefined && !g.help ? EXIT.usage : EXIT.ok;
    }
    const cmd = COMMANDS[name];
    if (cmd === undefined) {
      throw new CliError(
        EXIT.usage,
        "E_USAGE",
        `unknown or unavailable command ${JSON.stringify(name)}; see pp --help`,
      );
    }
    const ctx: Ctx = { ...g.ctx, out: io.out, err: io.err };
    const res = await cmd(ctx, args);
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

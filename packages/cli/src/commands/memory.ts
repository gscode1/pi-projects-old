// `pp memory get [<key>…] | list | set <key> <value> [--expires <dur>] | delete <key>` (04 §5; D3, D198): the operator's
// path to project memory and the only one to the reserved prefixes. It never prompts and needs no TTY, so `ssh host pp
// memory set …` works headless. `pp` fetches the row's revision and sends it as `expected_revision`; a write that loses
// a race gets `E_STALE_REVISION` (exit 5).

import { type OpMemoryRowView, parseDuration as parseProtocolDuration } from "@pp/protocol";
import { CliError, EXIT, lastValue, parseFlags, usage } from "../args.ts";
import type { Ctx, Result } from "../context.ts";
import { table } from "../output.ts";
import { withClient } from "../session.ts";
import type { Command } from "./command.ts";

const USAGE = "usage: pp memory get [<key>…] | list | set <key> <value> [--expires <dur>] | delete <key>";

const lines = (rows: readonly OpMemoryRowView[]): string[] =>
  rows.length === 0
    ? ["no memory rows"]
    : table(
        ["KEY", "VALUE", "SOURCE", "REV"],
        rows.map((r) => [r.key, r.value.replace(/\s+/gu, " "), r.provenance, String(r.revision)]),
      );

async function read(ctx: Ctx, keys: readonly string[]): Promise<Result> {
  const { rows } = await withClient(ctx, (c) => c.call("memory.get", keys.length === 0 ? {} : { keys: [...keys] }));
  const missing = keys.filter((k) => !rows.some((r) => r.key === k));
  if (missing.length > 0) throw new CliError(EXIT.notFound, "E_NOT_FOUND", `no memory row ${missing.join(", ")}`);
  return { data: { rows }, lines: lines(rows) };
}

/** `--expires 7d` → wall-clock ms from now (the daemon rejects one not in the future). */
function expiresAt(text: string): number {
  try {
    return Date.now() + parseProtocolDuration(text);
  } catch {
    throw usage(`invalid duration ${JSON.stringify(text)} (e.g. 30m, 12h, 7d)`);
  }
}

async function set(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const p = parseFlags(argv, { value: ["--expires"] });
  const [key, ...words] = p.positionals;
  // An unquoted multi-word value over ssh arrives as several arguments; it is one value.
  const value = words.join(" ");
  if (key === undefined || value === "") throw usage(USAGE);
  const exp = lastValue(p, "--expires");
  const expires_at = exp === undefined ? undefined : expiresAt(exp);
  const out = await withClient(ctx, async (c) => {
    const cur = (await c.call("memory.get", { keys: [key] })).rows[0];
    return c.call("memory.set", {
      key,
      value,
      expected_revision: cur?.revision ?? 0,
      ...(expires_at === undefined ? {} : { expires_at }),
    });
  });
  return { data: out, lines: [`${key} set (revision ${out.revision})`] };
}

async function del(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const [key, ...rest] = argv;
  if (key === undefined || rest.length > 0) throw usage(USAGE);
  const out = await withClient(ctx, async (c) => {
    const cur = (await c.call("memory.get", { keys: [key] })).rows[0];
    if (cur === undefined) throw new CliError(EXIT.notFound, "E_NOT_FOUND", `no memory row ${key}`);
    return c.call("memory.delete", { key, expected_revision: cur.revision });
  });
  return { data: out, lines: [`${key} deleted`] };
}

async function run(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const [sub, ...rest] = argv;
  switch (sub) {
    case "get":
      return read(ctx, rest);
    case "list":
      if (rest.length > 0) throw usage(USAGE);
      return read(ctx, []);
    case "set":
      return set(ctx, rest);
    case "delete":
      return del(ctx, rest);
    default:
      throw usage(USAGE);
  }
}

export const memory: Command = {
  name: "memory",
  summary: "read and write project memory, including the reserved prefixes",
  usage: ["memory get [<key>…] | list | set <key> <value> [--expires <dur>] | delete <key>"],
  run,
};

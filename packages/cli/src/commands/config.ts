// `pp config show|get|set|validate|reload|path` (04 §5, §6; D196). `show --defaults`, `validate` and `path` need no
// projectd; the rest talk to it (`config.get/set/reload`), so what they print is what the daemon runs on.

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { ConfigError, globalConfigFile, loadConfig, PI_CATALOG_PRICES, settingsReadOnly } from "@pp/projectd";
import { CONFIG_KEYS, type ConfigEntry } from "@pp/protocol";
import { CliError, EXIT, parseFlags, usage } from "../args.ts";
import type { Ctx, Result } from "../context.ts";
import { table } from "../output.ts";
import { projectOf, withClient } from "../session.ts";
import type { Command } from "./command.ts";

const USAGE =
  "usage: pp config show [--defaults] [--source] | get <key> | set <key> <value> | validate [file] | reload | path";

/** A JSON value when the text parses as one (`30`, `true`, `["a"]`, `"7"`), else the text itself. */
export function parseValue(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

export const valueText = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v ?? null));

function defaultEntries(): ConfigEntry[] {
  return Object.keys(CONFIG_KEYS)
    .sort()
    .map((key) => ({
      key,
      value: CONFIG_KEYS[key]?.default ?? null,
      source: "default",
      reload: CONFIG_KEYS[key]?.reload ?? "live",
      revision: 0,
    }));
}

export function formatEntries(entries: readonly ConfigEntry[], withSource: boolean): string[] {
  return table(
    withSource ? ["KEY", "VALUE", "SOURCE"] : ["KEY", "VALUE"],
    entries.map((e) => [e.key, valueText(e.value), ...(withSource ? [e.source] : [])]),
  );
}

async function show(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const p = parseFlags(argv, { bool: ["--defaults", "--source"] });
  if (p.positionals.length > 0) throw usage(USAGE);
  const defaults = p.bools.has("--defaults");
  // The defaults are the same table `projectd --print-defaults` prints; no daemon is needed.
  const entries = defaults
    ? defaultEntries()
    : await withClient(ctx, (client) => client.call("config.get", {})).then((r) => r.entries);
  return { data: { entries }, lines: formatEntries(entries, p.bools.has("--source")) };
}

async function get(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const [key, ...rest] = argv;
  if (key === undefined || rest.length > 0) throw usage(USAGE);
  const r = await withClient(ctx, (client) => client.call("config.get", { key }));
  const entry = r.entries[0];
  if (entry === undefined) throw new CliError(EXIT.notFound, "E_NOT_FOUND", `unknown config key ${key}`);
  return { data: entry, lines: [valueText(entry.value)] };
}

async function set(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const [key, text, ...rest] = argv;
  if (key === undefined || text === undefined || rest.length > 0) throw usage(USAGE);
  const out = await withClient(ctx, async (client) => {
    // An unknown key has no row; the server's `E_CONFIG` (with its did-you-mean) is the better error.
    const cur = (await client.call("config.get", { key }).catch(() => undefined))?.entries[0];
    return client.call("config.set", { key, value: parseValue(text), expected_revision: cur?.revision ?? 0 });
  });
  const when =
    out.reload === "live"
      ? "in effect now"
      : out.reload === "spawn"
        ? "applies to the next child"
        : "needs a projectd restart (pp daemon restart)";
  return { data: out, lines: [`${key} set (revision ${out.revision}); ${when}`] };
}

async function validate(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const [fileArg, ...rest] = argv;
  if (rest.length > 0) throw usage(USAGE);
  const project = projectOf(ctx);
  const file = fileArg === undefined ? project.paths.configToml : resolve(ctx.cwd, fileArg);
  if (!existsSync(file)) throw new CliError(EXIT.notFound, "E_NOT_FOUND", `no config file at ${file}`);
  try {
    loadConfig({
      globalFile: globalConfigFile(ctx.env),
      projectFile: file,
      // Without a file argument it is the project's own config, so its `settings` rows count too.
      settings: fileArg === undefined ? settingsReadOnly(project.paths.projectDb) : [],
      env: ctx.env,
      prices: PI_CATALOG_PRICES,
    });
  } catch (e) {
    if (e instanceof ConfigError) throw new CliError(EXIT.error, "E_CONFIG", e.message);
    throw e;
  }
  return { data: { valid: true, file }, lines: [`config valid: ${file}`] };
}

async function reload(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  if (argv.length > 0) throw usage(USAGE);
  const out = await withClient(ctx, (client) => client.call("config.reload", {}));
  const lines =
    out.changed.length === 0
      ? ["config reloaded; nothing changed"]
      : [
          `config reloaded; changed: ${out.changed.join(", ")}`,
          ...(out.reload === "restart" ? ["some changes need a projectd restart (pp daemon restart)"] : []),
        ];
  return { data: out, lines };
}

function path(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  if (argv.length > 0) throw usage(USAGE);
  const project = projectOf(ctx);
  const global = globalConfigFile(ctx.env);
  return Promise.resolve({ data: { project: project.paths.configToml, global }, lines: [project.paths.configToml] });
}

async function run(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const [sub, ...rest] = argv;
  switch (sub) {
    case "show":
      return show(ctx, rest);
    case "get":
      return get(ctx, rest);
    case "set":
      return set(ctx, rest);
    case "validate":
      return validate(ctx, rest);
    case "reload":
      return reload(ctx, rest);
    case "path":
      return path(ctx, rest);
    default:
      throw usage(USAGE);
  }
}

export const config: Command = {
  name: "config",
  summary: "show, change, validate or reload the configuration",
  usage: [
    "config show [--defaults] [--source]",
    "config get <key>",
    "config set <key> <value>",
    "config validate [file]",
    "config reload",
    "config path",
  ],
  run,
};

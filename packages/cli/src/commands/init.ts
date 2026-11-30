// `pp init` (04 §5; D77, D115, D178-D181): registers the project in `index.db`, creates the state dir and a
// `config.toml` holding the model map (and optional token caps, D275), validates it with projectd's
// own loader, then runs pi's `pi auth check --provider <p>` (03 §1.3) per provider with the bundled pi. A provider
// that is not ready is a warning naming `pi auth login <p>`, not a failure: the registration stands and the operator
// logs in afterwards. It also writes `instructions.md` and a generated ntfy topic, and always warns about the threat model. The watchdog is installed here unless `--no-watchdog` (M9-2).

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  ConfigError,
  dataRoot,
  ensureStateDirs,
  globalConfigFile,
  isPriced,
  isProjectId,
  loadConfig,
  openIndexDb,
  PI_CATALOG_PRICES,
  piEntry,
  realClock,
  resolvePiRoot,
  statePaths,
} from "@pp/projectd";
import { CliError, EXIT, lastValue, parseFlags, usage } from "../args.ts";
import type { Ctx, Result } from "../context.ts";
import { generateNtfyTopic, initWarnings, instructionsTemplate, NO_LIMIT_TEXT, UNPRICED_TEXT } from "../init-files.ts";
import type { Command } from "./command.ts";
import { installForProject } from "./watchdog.ts";

const ROLES = ["coordinator", "readonly", "code"] as const;
type Role = (typeof ROLES)[number];

export interface AuthResult {
  provider: string;
  status: "ready" | "not_ready" | "invalid" | "skipped";
  reason?: string;
}

/** `--model-map coordinator=a/b` per role, or one `--model-map a/b` for every role. */
export function parseModelMap(values: readonly string[]): Record<Role, string> {
  const map: Partial<Record<Role, string>> = {};
  for (const v of values) {
    const eq = v.indexOf("=");
    const [role, model] = eq < 0 ? [undefined, v] : [v.slice(0, eq), v.slice(eq + 1)];
    const slash = model.indexOf("/");
    if (slash <= 0 || slash === model.length - 1) throw usage(`model ${JSON.stringify(model)} is not <provider>/<id>`);
    if (role === undefined) {
      for (const r of ROLES) map[r] = model;
    } else if ((ROLES as readonly string[]).includes(role)) {
      map[role as Role] = model;
    } else {
      throw usage(`unknown thread type ${JSON.stringify(role)} in --model-map (${ROLES.join(", ")})`);
    }
  }
  const missing = ROLES.filter((r) => map[r] === undefined);
  if (missing.length > 0) {
    throw usage(`--model-map is required for ${missing.join(", ")} (type=<provider>/<model>, or one model for all)`);
  }
  return map as Record<Role, string>;
}

/** `project=N,thread=N`. */
export function parseTokenCaps(text: string): { project: number; thread: number } {
  const caps: Record<string, number> = {};
  for (const part of text.split(",")) {
    const m = /^(project|thread)=(\d+)$/.exec(part.trim());
    if (m === null) throw usage(`invalid --token-cap ${JSON.stringify(text)} (project=N,thread=N)`);
    caps[m[1] as string] = Number(m[2]);
  }
  if (caps["project"] === undefined || caps["thread"] === undefined) {
    throw usage("--token-cap needs both project=N and thread=N");
  }
  return { project: caps["project"], thread: caps["thread"] };
}

/** A registry id from the root's name: invalid characters become `-`; a taken id gets `-2`, `-3`, .... */
export function projectIdFor(root: string, taken: (id: string) => boolean): string {
  let base = basename(root)
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, 56);
  if (!isProjectId(base)) base = "project";
  for (let n = 1; ; n++) {
    const id = n === 1 ? base : `${base}-${n}`;
    if (!taken(id)) return id;
  }
}

export function configToml(
  models: Record<Role, string>,
  caps: { project: number; thread: number } | undefined,
  pushRemote: string | undefined,
  ntfyTopic: string,
): string {
  const lines = [
    "# pi-projects project config (04 §6), written by `pp init`. It lives in the state dir, never in the repo.",
    "# `projectd --print-defaults` lists every key and its default.",
    "",
    "[models.default]",
    ...ROLES.map((r) => `${r} = ${JSON.stringify(models[r])}`),
  ];
  if (caps !== undefined) {
    lines.push(
      "",
      "# Optional token caps (D275); a model with no price reads $0, so token caps are its only bound.",
      "[cost]",
    );
    lines.push(`project_token_cap = ${caps.project}`, `thread_token_cap = ${caps.thread}`);
  }
  if (pushRemote !== undefined) lines.push("", "[workspace]", `push_remote = ${JSON.stringify(pushRemote)}`);
  // Off until the operator sets `url` (and a token_file unless the server is private): the topic is the secret (03 §5).
  lines.push("", "[channels.ntfy]", "enabled = false", `topic = ${JSON.stringify(ntfyTopic)}`);
  return lines.join("\n") + "\n";
}

/** `pi auth check --provider <p> --json --no-refresh` with the bundled pi: offline, and it writes nothing. */
export function piAuthCheck(provider: string, env: Readonly<Record<string, string | undefined>>): AuthResult {
  const res = spawnSync(
    process.execPath,
    [piEntry(resolvePiRoot()), "auth", "check", "--provider", provider, "--json", "--no-refresh"],
    { env: { ...env }, encoding: "utf8", timeout: 30_000 },
  );
  try {
    const parsed = JSON.parse(res.stdout.trim().split("\n").at(-1) ?? "") as { status?: unknown; reason?: unknown };
    if (parsed.status === "ready" || parsed.status === "not_ready" || parsed.status === "invalid") {
      return {
        provider,
        status: parsed.status,
        ...(typeof parsed.reason === "string" ? { reason: parsed.reason } : {}),
      };
    }
  } catch {
    // fall through: pi printed no result
  }
  const why = res.error?.message ?? (res.stderr.trim().split("\n").at(-1) || `exit ${String(res.status)}`);
  return { provider, status: "invalid", reason: why };
}

async function run(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const p = parseFlags(argv, {
    value: ["--model-map", "--token-cap", "--push-remote"],
    bool: ["--no-watchdog"],
  });
  if (p.positionals.length > 1) throw usage("pp init takes at most one path");
  const target = p.positionals[0] ?? ctx.cwd;
  let root: string;
  try {
    root = realpathSync(target);
  } catch {
    throw usage(`no such directory: ${target}`);
  }
  if (!statSync(root).isDirectory()) throw usage(`not a directory: ${root}`);
  const models = parseModelMap(p.values.get("--model-map") ?? []);
  const capsText = lastValue(p, "--token-cap");
  const caps = capsText === undefined ? undefined : parseTokenCaps(capsText);
  const unpriced = [...new Set(Object.values(models))].filter((m) => !isPriced(PI_CATALOG_PRICES, m));

  const data = dataRoot(ctx.env);
  const indexDb = statePaths(data, "x").indexDb;
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const index = openIndexDb(indexDb, realClock);
  const ntfyTopic = generateNtfyTopic();
  let id: string;
  let paths: ReturnType<typeof statePaths>;
  const vcs = existsSync(join(root, ".git")) ? "git" : "none";
  try {
    const rows = index.prepare("SELECT id, root FROM projects").all() as { id: string; root: string }[];
    const same = rows.find((r) => r.root === root);
    if (same !== undefined) {
      throw new CliError(EXIT.rejected, "E_CONFLICT", `${root} is already registered as ${same.id}`);
    }
    id = projectIdFor(root, (c) => rows.some((r) => r.id === c) || existsSync(statePaths(data, c).stateDir));
    paths = statePaths(data, id);
    ensureStateDirs(paths);
    writeFileSync(paths.configToml, configToml(models, caps, lastValue(p, "--push-remote"), ntfyTopic), {
      mode: 0o600,
    });
    writeFileSync(paths.instructions, instructionsTemplate(root), { mode: 0o600 });
    try {
      loadConfig({ globalFile: globalConfigFile(ctx.env), projectFile: paths.configToml, prices: PI_CATALOG_PRICES });
    } catch (e) {
      rmSync(paths.stateDir, { recursive: true, force: true });
      if (e instanceof ConfigError) {
        throw usage(`invalid config: ${e.issues.map((i) => `${i.where}: ${i.key}: ${i.reason}`).join("; ")}`);
      }
      throw e;
    }
    // The registry row is the commit point: before it, a failed init leaves nothing a later `pp` would find.
    index.transaction(() => {
      index
        .prepare("INSERT INTO projects (id, root, state_dir, vcs, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(id, root, paths.stateDir, vcs, realClock.wallMs());
      index.prepare("INSERT INTO paths (path, project_id, kind) VALUES (?, ?, 'root')").run(root, id);
    })();
  } finally {
    index.close();
  }

  const warnings = initWarnings(vcs);
  // D275: no cap is the default; --token-cap sets the token dimension, so only a project with neither is told.
  if (caps === undefined) warnings.push(unpriced.length > 0 ? `${NO_LIMIT_TEXT} ${UNPRICED_TEXT}` : NO_LIMIT_TEXT);
  let skip: ReadonlySet<string> = new Set();
  if (__PP_TEST__) skip = (await import("../testing/faux.ts")).FAUX_PROVIDERS;
  const providers = [...new Set(Object.values(models).map((m) => m.slice(0, m.indexOf("/"))))];
  const auth = providers.map((prov): AuthResult =>
    skip.has(prov) ? { provider: prov, status: "skipped" } : piAuthCheck(prov, ctx.env),
  );
  for (const a of auth) {
    if (a.status === "not_ready" || a.status === "invalid") {
      warnings.push(`auth: ${a.provider} is ${a.status} (${a.reason ?? "?"}); run \`pi auth login ${a.provider}\``);
    }
  }
  // The watchdog (04 §7.4): installed unless `--no-watchdog`. A failure is a warning, never a failed init.
  let watchdog: "installed" | "not_installed" = "not_installed";
  let watchdogLine = "watchdog: not installed (--no-watchdog)";
  if (!p.bools.has("--no-watchdog")) {
    try {
      const w = await installForProject(ctx, { id, root, paths });
      watchdog = "installed";
      watchdogLine = `watchdog: installed (${w.files.length} files)`;
      warnings.push(...w.notes);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      watchdogLine = "watchdog: not installed";
      warnings.push(`watchdog: not installed (${why}); run \`pp watchdog install\``);
    }
  }
  for (const w of warnings) ctx.warn(w);
  return {
    data: {
      project_id: id,
      root,
      vcs,
      state_dir: paths.stateDir,
      config: paths.configToml,
      models,
      instructions: paths.instructions,
      ntfy: { enabled: false, topic_set: true },
      watchdog,
      auth,
      warnings,
    },
    lines: [
      `registered ${id}: ${root}`,
      `state dir  ${paths.stateDir}`,
      `config     ${paths.configToml}`,
      `instructions ${paths.instructions}`,
      "ntfy       topic generated (channels.ntfy.topic), disabled until you set channels.ntfy.url",
      ...auth.map((a) => `auth       ${a.provider}: ${a.status}${a.reason ? ` (${a.reason})` : ""}`),
      watchdogLine,
    ],
  };
}

export const init: Command = {
  name: "init",
  summary: "register a project",
  usage: [
    "init [path] --model-map <type=model|model>... [--token-cap project=N,thread=N] [--push-remote <r>] [--no-watchdog]",
  ],
  run,
};

// `pp doctor` (04 §5, ro; exit 8 warnings, 9 failures). Never starts projectd: every check reads the machine or
// `project.db` read-only. The checks are pure functions in `doctor/checks.ts`, the inputs come from `doctor/gather.ts`
// (every probe injectable), and this file holds the cost checks of 01 §7 (D7, D275): no cost cap at all (a warning, the
// default), a mapped model with no price under a dollar cap and no token cap (a warning: the dollar cap would be
// unenforced) and a subscription login (a warning: dollars are notional).

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ConfigError,
  type EffectiveConfig,
  globalConfigFile,
  isPriced,
  loadConfig,
  operatorPiAgentDir,
  PI_CATALOG_PRICES,
  type PriceTable,
  settingsReadOnly,
} from "@pp/projectd";
import { EXIT, parseFlags, usage } from "../args.ts";
import { type Check, runChecks, worstOf } from "../doctor/checks.ts";
import { gatherInput, type Probes, realProbes } from "../doctor/gather.ts";
import type { Ctx, Result } from "../context.ts";
import { NO_LIMIT_TEXT, UNPRICED_TEXT } from "../init-files.ts";
import { projectOf } from "../session.ts";
import { defaultRunner } from "../watchdog/service.ts";
import { piAuthCheck } from "./init.ts";
import type { Command } from "./command.ts";

export type { Check, CheckStatus } from "../doctor/checks.ts";

/** Every mapped model (`models.default.*` and `models.allowed.*`), sorted. */
function mappedModels(config: EffectiveConfig): string[] {
  const out = new Set<string>();
  for (const role of ["coordinator", "readonly", "code"]) out.add(config.string(`models.default.${role}`));
  for (const type of ["readonly", "code"]) for (const m of config.get(`models.allowed.${type}`) as string[]) out.add(m);
  return [...out].sort();
}

/** `type` of each provider's entry in pi's `auth.json`; never the credentials themselves. */
export function authTypes(json: string): Map<string, string> {
  const out = new Map<string, string>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return out;
  }
  if (typeof parsed !== "object" || parsed === null) return out;
  for (const [provider, entry] of Object.entries(parsed as Record<string, unknown>)) {
    const type = (entry as { type?: unknown } | null)?.type;
    if (typeof type === "string") out.set(provider, type);
  }
  return out;
}

export interface CostCheckInput {
  /** The loaded config, or the issues that stopped it from loading. */
  config: EffectiveConfig | ConfigError;
  prices: PriceTable;
  /** provider → `api_key` | `oauth` | …, from the operator's `auth.json`; empty when there is none. */
  auth: ReadonlyMap<string, string>;
}

/** The cost checks as a pure function (the verb only gathers the inputs). */
export function costChecks(i: CostCheckInput): Check[] {
  const checks: Check[] = [];
  if (i.config instanceof ConfigError) {
    checks.push({ name: "config", status: "fail", detail: i.config.message });
    return checks;
  }
  const config = i.config;
  const models = mappedModels(config);
  const unpriced = models.filter((m) => !isPriced(i.prices, m));
  const isSet = (k: string) => typeof config.get(k) === "number";
  const tokenCaps = isSet("cost.project_token_cap") && isSet("cost.thread_token_cap");
  const capped = isSet("cost.project_cap") || isSet("cost.project_token_cap");
  // D275: no cap in either dimension is the default and is a warning, not a failure.
  checks.push(
    capped
      ? { name: "cost_limit", status: "ok", detail: "a project cost cap is set" }
      : {
          name: "cost_limit",
          status: "warn",
          detail: unpriced.length > 0 ? `${NO_LIMIT_TEXT} ${UNPRICED_TEXT}` : NO_LIMIT_TEXT,
        },
  );
  if (unpriced.length === 0) {
    checks.push({ name: "unpriced_models", status: "ok", detail: "every mapped model has a price" });
  } else if (isSet("cost.project_cap") && !tokenCaps) {
    checks.push({
      name: "unpriced_models",
      status: "warn",
      detail: `${unpriced.join(", ")} has no price and no token caps are set: the dollar cap is not enforced (dollars read $0); set cost.project_token_cap and cost.thread_token_cap`,
    });
  } else {
    checks.push({
      name: "unpriced_models",
      status: "ok",
      detail: `${unpriced.join(", ")} has no price (dollars read $0)${tokenCaps ? "; the token caps enforce the cost cap" : ""}`,
    });
  }
  const subscription = [...new Set(models.map((m) => m.slice(0, m.indexOf("/"))))].filter(
    (p) => i.auth.get(p) === "oauth",
  );
  checks.push(
    subscription.length === 0
      ? { name: "subscription_login", status: "ok", detail: "no mapped provider uses a subscription login" }
      : {
          name: "subscription_login",
          status: "warn",
          detail:
            `${subscription.join(", ")}: subscription login; the dollars in pp status and the cost cap are notional` +
            (tokenCaps ? "" : ", and no token caps are set"),
        },
  );
  // D281: a removed key a config file or settings row still sets is ignored; say so.
  for (const w of i.config.warnings) checks.push({ name: "removed_config_key", status: "warn", detail: w });
  // D274: what a code thread's shell can reach beyond HOME. Names only, never values; informational.
  const passthrough = i.config.get("threads.bash_env_passthrough") as string[];
  checks.push({
    name: "thread_credentials",
    status: "ok",
    detail:
      `code threads run bash as your OS user (HOME, gh auth and git credential helpers reach it); ` +
      `ssh agent ${i.config.boolean("threads.ssh_agent") ? "on" : "off"} (threads.ssh_agent); ` +
      (passthrough.length === 0 ? "no extra env passed" : `env passed: ${passthrough.join(", ")}`),
  });
  return checks;
}

/** The mapped providers of a loaded config, sorted. */
function providersOf(config: EffectiveConfig): string[] {
  return [...new Set(mappedModels(config).map((m) => m.slice(0, m.indexOf("/"))))].sort();
}

export function makeDoctor(injected?: Partial<Probes>): Command {
  async function run(ctx: Ctx, argv: readonly string[]): Promise<Result> {
    const p = parseFlags(argv, { bool: ["--fix-perms"] });
    if (p.positionals.length > 0) throw usage("usage: pp doctor [--fix-perms]");
    const project = projectOf(ctx);
    let config: EffectiveConfig | ConfigError;
    try {
      config = loadConfig({
        globalFile: globalConfigFile(ctx.env),
        projectFile: project.paths.configToml,
        settings: settingsReadOnly(project.paths.projectDb),
        env: ctx.env,
        prices: PI_CATALOG_PRICES,
      });
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e;
      config = e;
    }
    const loaded = config instanceof ConfigError ? undefined : config;
    const authFile = join(operatorPiAgentDir(ctx.env), "auth.json");
    const auth = existsSync(authFile) ? authTypes(readFileSync(authFile, "utf8")) : new Map<string, string>();
    let skipAuth: ReadonlySet<string> = new Set();
    if (__PP_TEST__) skipAuth = (await import("../testing/faux.ts")).FAUX_PROVIDERS;
    const probes: Probes = { ...realProbes(defaultRunner, piAuthCheck), ...injected };
    const { input, present } = await gatherInput({
      ctx,
      project,
      config: loaded,
      providers: loaded === undefined ? [] : providersOf(loaded),
      fixPerms: p.bools.has("--fix-perms"),
      probes,
      skipAuth,
    });
    const checks = runChecks({ ...input, cost: costChecks({ config, prices: PI_CATALOG_PRICES, auth }) }, present);
    const worst = worstOf(checks);
    return {
      data: { checks, status: worst },
      lines: checks.map((c) => `${c.status.toUpperCase().padEnd(4)} ${c.name}: ${c.detail}`),
      exit: worst === "fail" ? EXIT.doctorFailures : worst === "warn" ? EXIT.doctorWarnings : EXIT.ok,
    };
  }
  return {
    name: "doctor",
    summary: "check the setup: versions, store, socket, watchdog, ntfy, disk, worktrees, cost",
    usage: ["doctor [--fix-perms]"],
    readOnly: true,
    run,
  };
}

export const doctor: Command = makeDoctor();

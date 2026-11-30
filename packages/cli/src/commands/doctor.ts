// `pp doctor` (04 §5, ro; exit 8 warnings, 9 failures). Minimal in M8-2: only the cost checks of 01 §7 (D7), which need
// no daemon: a mapped model with no price and no token cap (a failure: the dollar cap would be unenforced), and a
// subscription login (a warning: dollars are notional, the token caps are the bound). The other checks of 04 §5
// (versions, sockets, locks, orphans, outbox lag, ...) are M9-1.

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
import type { Ctx, Result } from "../context.ts";
import { projectOf } from "../session.ts";
import type { Command } from "./command.ts";

export type CheckStatus = "ok" | "warn" | "fail";

export interface Check {
  name: string;
  status: CheckStatus;
  detail: string;
}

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

/** The two M8-2 checks as a pure function (the verb only gathers the inputs). */
export function costChecks(i: CostCheckInput): Check[] {
  const checks: Check[] = [];
  if (i.config instanceof ConfigError) {
    const noPrice = i.config.issues.filter((x) => x.reason.includes("has no price"));
    if (noPrice.length > 0) {
      checks.push({
        name: "unpriced_models",
        status: "fail",
        detail: `${noPrice[0]?.reason ?? ""}; set cost.project_token_cap and cost.thread_token_cap (pp config set)`,
      });
    }
    checks.push({ name: "config", status: "fail", detail: i.config.message });
    return checks;
  }
  const models = mappedModels(i.config);
  const unpriced = models.filter((m) => !isPriced(i.prices, m));
  const capped =
    i.config.get("cost.project_token_cap") !== undefined && i.config.get("cost.thread_token_cap") !== undefined;
  if (unpriced.length === 0) {
    checks.push({ name: "unpriced_models", status: "ok", detail: "every mapped model has a price" });
  } else if (!capped) {
    checks.push({
      name: "unpriced_models",
      status: "fail",
      detail: `${unpriced.join(", ")} has no price and no token caps are set: the dollar cap is not enforced (D7)`,
    });
  } else {
    checks.push({
      name: "unpriced_models",
      status: "ok",
      detail: `${unpriced.join(", ")} has no price; the token caps enforce the cost cap (dollars read $0)`,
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
            (capped ? "" : ", and no token caps are set"),
        },
  );
  return checks;
}

async function run(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const p = parseFlags(argv, {});
  if (p.positionals.length > 0) throw usage("pp doctor takes no arguments");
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
  const authFile = join(operatorPiAgentDir(ctx.env), "auth.json");
  const auth = existsSync(authFile) ? authTypes(readFileSync(authFile, "utf8")) : new Map<string, string>();
  const checks = costChecks({ config, prices: PI_CATALOG_PRICES, auth });
  const worst = checks.some((c) => c.status === "fail")
    ? "fail"
    : checks.some((c) => c.status === "warn")
      ? "warn"
      : "ok";
  return {
    data: { checks, status: worst },
    lines: [
      ...checks.map((c) => `${c.status.toUpperCase().padEnd(4)} ${c.name}: ${c.detail}`),
      "(minimal doctor: cost checks only; the other checks of 04 §5 are M9-1)",
    ],
    exit: worst === "fail" ? EXIT.doctorFailures : worst === "warn" ? EXIT.doctorWarnings : EXIT.ok,
  };
}

export const doctor: Command = {
  name: "doctor",
  summary: "check the setup (cost checks only for now)",
  usage: ["doctor"],
  readOnly: true,
  run,
};

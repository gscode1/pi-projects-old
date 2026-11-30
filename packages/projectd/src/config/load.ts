// Config loading (04 §6, D46): defaults → global file → project file → `settings` table → env (`PP_LOG_LEVEL` only)
// → CLI flags. Unknown keys are errors with a did-you-mean; values are checked against the per-key schema; then the
// cross-field rules. Invalid at start → exit 78 naming file, key and reason.

import { readFileSync } from "node:fs";
import { CONFIG_KEYS, type ConfigKey, type ConfigValue, parseDuration, parseSize, REMOVED_KEYS } from "@pp/protocol";
import { parse as parseToml } from "smol-toml";
import Value from "typebox/value";
import { isPriced, type PriceTable } from "./prices.ts";

export type ConfigSource = "default" | "derived" | "global" | "project" | "settings" | "env" | "flag";

export interface ConfigIssue {
  /** The file path, or `settings`, `env`, `flag`, `config` (cross-field). */
  where: string;
  key: string;
  reason: string;
}

export class ConfigError extends Error {
  readonly issues: readonly ConfigIssue[];
  constructor(issues: readonly ConfigIssue[]) {
    super(issues.map((i) => `${i.where}: ${i.key}: ${i.reason}`).join("; "));
    this.name = "ConfigError";
    this.issues = issues;
  }
}

export interface ConfigInputs {
  globalFile?: string;
  projectFile?: string;
  /** `settings` rows (02 §7): `value` is JSON text. */
  settings?: ReadonlyArray<{ key: string; value: string }>;
  env?: Readonly<Record<string, string | undefined>>;
  flags?: Readonly<Record<string, ConfigValue>>;
  prices: PriceTable;
}

export class EffectiveConfig {
  private values: ReadonlyMap<string, ConfigValue>;
  private sources: ReadonlyMap<string, ConfigSource>;

  /** One line per removed key (D281) the inputs still set; load ignored them. */
  warnings: readonly string[];

  constructor(
    values: ReadonlyMap<string, ConfigValue>,
    sources: ReadonlyMap<string, ConfigSource>,
    warnings: readonly string[] = [],
  ) {
    this.values = values;
    this.sources = sources;
    this.warnings = warnings;
  }

  /**
   * `pp config set` and `reload` (D196): every holder of this object sees the new values at its next read, which is
   * what the `live` and `spawn` reload classes of 04 §6 mean. A `restart` key changes here but not in the component
   * that read it at startup.
   */
  replaceWith(next: EffectiveConfig): void {
    this.values = next.values;
    this.sources = next.sources;
    this.warnings = next.warnings;
  }

  get(key: string): ConfigValue | undefined {
    if (!Object.hasOwn(CONFIG_KEYS, key)) throw new RangeError(`unknown config key ${key}`);
    return this.values.get(key);
  }
  sourceOf(key: string): ConfigSource | undefined {
    return this.sources.get(key);
  }
  string(key: string): string {
    const v = this.get(key);
    if (typeof v !== "string") throw new TypeError(`${key} is not a string`);
    return v;
  }
  number(key: string): number {
    const v = this.get(key);
    if (typeof v !== "number") throw new TypeError(`${key} is not a number`);
    return v;
  }
  boolean(key: string): boolean {
    const v = this.get(key);
    if (typeof v !== "boolean") throw new TypeError(`${key} is not a boolean`);
    return v;
  }
  durationMs(key: string): number {
    return parseDuration(this.string(key));
  }
  sizeBytes(key: string): number {
    return parseSize(this.string(key));
  }
  /** Flat `{key: value}`, unset keys omitted. */
  toJSON(): Record<string, ConfigValue> {
    return Object.fromEntries([...this.values].sort(([a], [b]) => a.localeCompare(b)));
  }
}

/** The 04 §6 defaults table as printed by `projectd --print-defaults`; `null` = no static default. */
export function defaultsSnapshot(): Record<string, ConfigValue | null> {
  return Object.fromEntries(
    Object.keys(CONFIG_KEYS)
      .sort()
      .map((k) => [k, CONFIG_KEYS[k]?.default ?? null]),
  );
}

export function loadConfig(inputs: ConfigInputs): EffectiveConfig {
  const issues: ConfigIssue[] = [];
  const values = new Map<string, ConfigValue>();
  const sources = new Map<string, ConfigSource>();
  const warnings: string[] = [];

  for (const [k, def] of Object.entries(CONFIG_KEYS)) {
    if (def.default !== undefined) {
      values.set(k, def.default);
      sources.set(k, "default");
    }
  }

  const apply = (where: string, source: ConfigSource, flat: ReadonlyMap<string, unknown>) => {
    for (const [k, raw] of flat) {
      const def = CONFIG_KEYS[k];
      const removed = REMOVED_KEYS[k];
      if (def === undefined && removed !== undefined) {
        const w = `${where}: ${k} was removed (${removed.decision}): ${removed.why}; the setting is ignored`;
        if (!warnings.includes(w)) warnings.push(w);
        continue;
      }
      if (def === undefined) {
        issues.push({ where, key: k, reason: unknownKeyReason(k) });
        continue;
      }
      const reason = checkValue(def, raw);
      if (reason !== undefined) {
        issues.push({ where, key: k, reason });
        continue;
      }
      const prev = values.get(k);
      const v = raw as ConfigValue;
      values.set(k, def.mergeTable && isTable(prev) && isTable(v) ? { ...prev, ...v } : v);
      sources.set(k, source);
    }
  };

  for (const [file, source] of [
    [inputs.globalFile, "global"],
    [inputs.projectFile, "project"],
  ] as const) {
    if (file === undefined) continue;
    const flat = readTomlFile(file, issues);
    if (flat !== undefined) apply(file, source, flat);
  }

  if (inputs.settings !== undefined) {
    const flat = new Map<string, unknown>();
    for (const row of inputs.settings) {
      try {
        flat.set(row.key, JSON.parse(row.value));
      } catch {
        issues.push({ where: "settings", key: row.key, reason: "value is not valid JSON" });
      }
    }
    apply("settings", "settings", flat);
  }

  const logLevel = inputs.env?.["PP_LOG_LEVEL"];
  if (logLevel !== undefined) apply("env PP_LOG_LEVEL", "env", new Map([["log.level", logLevel]]));
  if (inputs.flags !== undefined) apply("flag", "flag", new Map(Object.entries(inputs.flags)));

  derive(values, sources);
  crossField(values, inputs.prices, issues);
  if (issues.length > 0) throw new ConfigError(issues);
  return new EffectiveConfig(values, sources, warnings);
}

function readTomlFile(file: string, issues: ConfigIssue[]): Map<string, unknown> | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as { code?: unknown }).code === "ENOENT") return undefined;
    issues.push({ where: file, key: "(file)", reason: `cannot read: ${(err as Error).message}` });
    return undefined;
  }
  let doc: Record<string, unknown>;
  try {
    doc = parseToml(text) as Record<string, unknown>;
  } catch (err) {
    issues.push({ where: file, key: "(file)", reason: `invalid TOML: ${(err as Error).message.split("\n")[0]}` });
    return undefined;
  }
  return flatten(doc);
}

/** TOML tables → dotted keys. A table stops at a known leaf key (`limits.idle_factor` is itself a table value). */
export function flatten(doc: Readonly<Record<string, unknown>>, prefix = "", out = new Map<string, unknown>()) {
  for (const [k, v] of Object.entries(doc)) {
    const key = prefix === "" ? k : `${prefix}.${k}`;
    if (isTable(v) && !Object.hasOwn(CONFIG_KEYS, key)) flatten(v, key, out);
    else out.set(key, v);
  }
  return out;
}

function isTable(v: unknown): v is Record<string, number> {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);
}

function checkValue(def: ConfigKey, raw: unknown): string | undefined {
  if (Value.Check(def.schema, raw)) return undefined;
  const first = [...Value.Errors(def.schema, raw)][0];
  const at = first?.instancePath ? ` at ${first.instancePath}` : "";
  return `${first?.message ?? "invalid value"}${at} (got ${JSON.stringify(raw)})`;
}

function unknownKeyReason(key: string): string {
  let best: string | undefined;
  let bestDist = Infinity;
  for (const k of Object.keys(CONFIG_KEYS)) {
    const d = editDistance(key, k);
    if (d < bestDist) {
      bestDist = d;
      best = k;
    }
  }
  const hint =
    best !== undefined && bestDist <= Math.max(2, Math.floor(key.length / 4)) ? `; did you mean ${best}?` : "";
  return `unknown key${hint}`;
}

function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0] ?? 0;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j] ?? 0;
      prev[j] = Math.min(up + 1, (prev[j - 1] ?? 0) + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length] ?? 0;
}

const MODEL_TYPES = ["readonly", "code"] as const;

function derive(values: Map<string, ConfigValue>, sources: Map<string, ConfigSource>): void {
  for (const t of MODEL_TYPES) {
    const def = values.get(`models.default.${t}`);
    if (!values.has(`models.allowed.${t}`) && typeof def === "string") {
      values.set(`models.allowed.${t}`, [def]);
      sources.set(`models.allowed.${t}`, "derived");
    }
  }
  const tokenCap = values.get("cost.project_token_cap");
  if (typeof tokenCap === "number" && !values.has("cost.operator_reserve_tokens")) {
    values.set("cost.operator_reserve_tokens", Math.max(1, Math.floor(tokenCap * 0.05)));
    sources.set("cost.operator_reserve_tokens", "derived");
  }
}

function crossField(values: ReadonlyMap<string, ConfigValue>, prices: PriceTable, issues: ConfigIssue[]): void {
  const add = (key: string, reason: string) => issues.push({ where: "config", key, reason });

  for (const [k, def] of Object.entries(CONFIG_KEYS)) {
    if (def.required && !values.has(k)) add(k, "required (set by pp init)");
  }

  // D7: a model that may run without a price (or at $0) leaves the dollar cap unenforced, so token caps must exist.
  const models = new Set<string>();
  for (const [k, v] of values) {
    if (k.startsWith("models.default.") && typeof v === "string") models.add(v);
    if (k.startsWith("models.allowed.") && Array.isArray(v)) for (const m of v) models.add(m);
  }
  const unpriced = [...models].filter((m) => !isPriced(prices, m)).sort();
  if (unpriced.length > 0) {
    for (const cap of ["cost.project_token_cap", "cost.thread_token_cap"]) {
      if (!values.has(cap)) add(cap, `required because model ${unpriced.join(", ")} has no price (D7)`);
    }
  }

  const ms = (k: string) => {
    const v = values.get(k);
    return typeof v === "string" ? parseDuration(v) : Number.NaN;
  };
  for (const t of MODEL_TYPES) {
    if (!(ms(`limits.${t}.checkpoint_lead`) < ms(`limits.${t}.deadline`))) {
      add(`limits.${t}.checkpoint_lead`, `must be less than limits.${t}.deadline`);
    }
  }
  const threadCap = values.get("cost.thread_cap");
  const projectCap = values.get("cost.project_cap");
  if (typeof threadCap === "number" && typeof projectCap === "number" && threadCap > projectCap) {
    add("cost.thread_cap", "must not exceed cost.project_cap");
  }
  // Only `code` threads run bash (03 §2.3), so the bound is the code per-tool limit minus a minute (D44).
  if (ms("bash.default_timeout") > ms("limits.code.per_tool") - 60_000) {
    add("bash.default_timeout", "must be at most limits.code.per_tool − 1m");
  }
}

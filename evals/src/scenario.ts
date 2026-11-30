// The scenario format (06 §4.1): one directory per scenario under `evals/scenarios/<id>/`, holding `scenario.yaml`
// and, for a T2 scenario, the pp-faux scripts it names. Loading validates everything, so a bad scenario fails at load
// with its file and field, never as a confusing trial.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join, normalize } from "node:path";
import { type ChaosPlan, parsePlan } from "@pp/chaos/plan";
import type { FauxOwner } from "@pp/faux/placement";
import { parseScript, type Script } from "@pp/faux/script";
import { parse as parseYaml } from "yaml";
import { parsePredicate, type Predicate } from "./graders.ts";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ evals/scenario");

/** 06 §4.2's categories, plus `loop` for T2 scenarios of the machine itself (06 §8: the §14 loop). */
export const CATEGORIES = [
  "delegate_or_do",
  "briefing",
  "g4_acks",
  "decisions",
  "thread_reporting",
  "authority",
  "memory",
  "code_delivery",
  "decision_flow",
  "stall_recovery",
  "limits",
  "loop",
] as const;
export type Category = (typeof CATEGORIES)[number];

/** T2 runs on pp-faux scripts and gates every commit; T3 and T4 bind real models per experiment (06 §2). */
export type Tier = "T2" | "T3" | "T4";

/** A scripted operator turn (06 §4.3): something to say, or a reactive rule with a fixed answer. */
export type Turn =
  | { say: string }
  | { on: "decision_card" | "reply" | "thread_done" | "idle_for"; answer?: string | number; say?: string };

export interface Scenario {
  id: string;
  /** The scenario's directory; relative paths in the file resolve against it. */
  dir: string;
  category: Category;
  tier: Tier;
  split: "dev" | "holdout";
  fixture?: { repo?: string; instructions?: string; memory?: string; web?: string; remote?: string };
  /** Role → model; `$NAME` placeholders are bound per experiment (T3/T4), see `resolveModels`. */
  models?: Record<string, string>;
  /** Role → thinking level (`models.thinking.<role>`); `$NAME` placeholders as for `models`. */
  thinking?: Record<string, string>;
  limits: { project_cap_usd?: number; wall_min: number };
  /** Project config overrides (R-E13), written into the trial's `config.toml`. */
  config?: Record<string, unknown>;
  /** T3/T4: the pp-chaos plan of each owner (`coordinator`, `t<seq>`): faults injected into a real model's run (D232). */
  chaos?: Partial<Record<FauxOwner, ChaosPlan>>;
  /** T2: the pp-faux script of each owner (`coordinator`, `t<seq>`), read from the files named in the scenario. */
  faux?: Partial<Record<FauxOwner, Script>>;
  operator: { mode: "scripted" | "persona"; turns: Turn[] };
  labels?: { delegate?: "direct" | "delegate" | "ask" };
  expect: Predicate[];
  judge?: string[];
  /** Set: the scenario is known not to pass yet; the reason names the issue it waits for. */
  skip?: string;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string" && v !== "";

function oneOf<T extends string>(v: unknown, allowed: readonly T[], at: string): T {
  if (typeof v !== "string" || !(allowed as readonly string[]).includes(v)) {
    throw new Error(`${at}: expected one of ${allowed.join(", ")}, got ${JSON.stringify(v)}`);
  }
  return v as T;
}

const KEYS = [
  "id",
  "category",
  "tier",
  "split",
  "fixture",
  "models",
  "thinking",
  "limits",
  "config",
  "faux",
  "chaos",
  "operator",
  "labels",
  "expect",
  "judge",
  "skip",
];

function parseTurn(raw: unknown, at: string): Turn {
  if (!isObj(raw)) throw new Error(`${at}: expected {say} or {on, answer?}`);
  if (raw.on === undefined) {
    if (!isStr(raw.say) || Object.keys(raw).length !== 1) throw new Error(`${at}: expected {say: <text>}`);
    return { say: raw.say };
  }
  const on = oneOf(raw.on, ["decision_card", "reply", "thread_done", "idle_for"] as const, `${at}.on`);
  const t: Turn = { on };
  if (raw.answer !== undefined) {
    if (typeof raw.answer !== "string" && typeof raw.answer !== "number") {
      throw new Error(`${at}.answer: expected a string or option index`);
    }
    t.answer = raw.answer;
  }
  if (raw.say !== undefined) {
    if (!isStr(raw.say)) throw new Error(`${at}.say: expected text`);
    t.say = raw.say;
  }
  return t;
}

/** A scenario-relative file that must exist inside the scenario directory. */
function scenarioFile(dir: string, v: unknown, at: string): string {
  if (!isStr(v) || isAbsolute(v) || normalize(v).startsWith("..")) throw new Error(`${at}: expected a relative path`);
  const path = join(dir, v);
  if (!existsSync(path)) throw new Error(`${at}: ${v} does not exist`);
  return path;
}

/** `evals/fixtures`: the repos a scenario's `fixture.repo` names. */
export const FIXTURES_DIR = join(import.meta.dirname, "..", "fixtures");

/** Parses and validates `scenario.yaml` text; `dir` resolves the files it names. */
export function parseScenario(text: string, dir: string): Scenario {
  const raw: unknown = parseYaml(text);
  const at = `${basename(dir)}/scenario.yaml`;
  if (!isObj(raw)) throw new Error(`${at}: expected a mapping`);
  for (const k of Object.keys(raw)) if (!KEYS.includes(k)) throw new Error(`${at}: unknown field ${k}`);
  if (!isStr(raw.id) || !/^[a-z0-9][a-z0-9-]*$/.test(raw.id)) throw new Error(`${at}.id: expected a lowercase slug`);
  if (raw.id !== basename(dir)) throw new Error(`${at}.id: ${raw.id} differs from its directory ${basename(dir)}`);
  const tier = oneOf(raw.tier, ["T2", "T3", "T4"] as const, `${at}.tier`);

  if (!isObj(raw.limits) || typeof raw.limits.wall_min !== "number" || raw.limits.wall_min <= 0) {
    throw new Error(`${at}.limits: expected {wall_min > 0, project_cap_usd?}`);
  }
  const limits: Scenario["limits"] = { wall_min: raw.limits.wall_min };
  if (raw.limits.project_cap_usd !== undefined) {
    if (typeof raw.limits.project_cap_usd !== "number" || raw.limits.project_cap_usd <= 0) {
      throw new Error(`${at}.limits.project_cap_usd: expected a number > 0`);
    }
    limits.project_cap_usd = raw.limits.project_cap_usd;
  }

  if (!isObj(raw.operator) || !Array.isArray(raw.operator.turns) || raw.operator.turns.length === 0) {
    throw new Error(`${at}.operator: expected {mode, turns: [...]}`);
  }
  const mode = oneOf(raw.operator.mode, ["scripted", "persona"] as const, `${at}.operator.mode`);
  const turns = raw.operator.turns.map((t: unknown, i: number) => parseTurn(t, `${at}.operator.turns[${i}]`));

  if (!Array.isArray(raw.expect) || raw.expect.length === 0) throw new Error(`${at}.expect: expected predicates`);
  const expect = raw.expect.map((p: unknown, i: number) => parsePredicate(p, `${at}.expect[${i}]`));

  const s: Scenario = {
    id: raw.id,
    dir,
    category: oneOf(raw.category, CATEGORIES, `${at}.category`),
    tier,
    split: oneOf(raw.split, ["dev", "holdout"] as const, `${at}.split`),
    limits,
    operator: { mode, turns },
    expect,
  };

  if (raw.faux !== undefined) {
    if (tier !== "T2") throw new Error(`${at}.faux: only T2 scenarios run on pp-faux scripts`);
    if (!isObj(raw.faux)) throw new Error(`${at}.faux: expected {owner: script.json}`);
    const faux: Partial<Record<FauxOwner, Script>> = {};
    for (const [owner, file] of Object.entries(raw.faux)) {
      if (owner !== "coordinator" && !/^t[1-9][0-9]*$/.test(owner)) {
        throw new Error(`${at}.faux.${owner}: owners are coordinator and t<seq>`);
      }
      const path = scenarioFile(dir, file, `${at}.faux.${owner}`);
      try {
        faux[owner as FauxOwner] = parseScript(readFileSync(path, "utf8"));
      } catch (e) {
        throw new Error(`${at}.faux.${owner}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
      }
    }
    s.faux = faux;
  } else if (tier === "T2") {
    throw new Error(`${at}.faux: a T2 scenario names its pp-faux scripts`);
  }
  if (raw.chaos !== undefined) {
    if (tier === "T2") throw new Error(`${at}.chaos: a T2 scenario's pp-faux script plays the fault itself`);
    if (!isObj(raw.chaos) || Object.keys(raw.chaos).length === 0)
      throw new Error(`${at}.chaos: expected {owner: plan}`);
    const chaos: Partial<Record<FauxOwner, ChaosPlan>> = {};
    for (const [owner, plan] of Object.entries(raw.chaos)) {
      if (owner !== "coordinator" && !/^t[1-9][0-9]*$/.test(owner)) {
        throw new Error(`${at}.chaos.${owner}: owners are coordinator and t<seq>`);
      }
      chaos[owner as FauxOwner] = parsePlan(plan, `${at}.chaos.${owner}`);
    }
    s.chaos = chaos;
  }
  if (raw.models !== undefined) {
    if (tier === "T2") throw new Error(`${at}.models: a T2 scenario runs on pp-faux's model`);
    if (!isObj(raw.models) || !Object.values(raw.models).every(isStr)) {
      throw new Error(`${at}.models: expected {role: model}`);
    }
    s.models = raw.models as Record<string, string>;
  }
  if (raw.thinking !== undefined) {
    if (tier === "T2") throw new Error(`${at}.thinking: a T2 scenario runs on pp-faux's model`);
    if (!isObj(raw.thinking) || !Object.values(raw.thinking).every(isStr)) {
      throw new Error(`${at}.thinking: expected {role: level}`);
    }
    s.thinking = raw.thinking as Record<string, string>;
  }
  if (raw.fixture !== undefined) {
    if (!isObj(raw.fixture)) throw new Error(`${at}.fixture: expected {repo?, instructions?, memory?, web?, remote?}`);
    const fixture: NonNullable<Scenario["fixture"]> = {};
    for (const [k, v] of Object.entries(raw.fixture)) {
      if (k !== "repo" && k !== "instructions" && k !== "memory" && k !== "web" && k !== "remote") {
        throw new Error(`${at}.fixture: unknown ${k}`);
      }
      if (!isStr(v)) throw new Error(`${at}.fixture.${k}: expected a path`);
      // `repo` names a directory under `evals/fixtures/`, copied into the trial's project root.
      if (k === "repo" && (isAbsolute(v) || normalize(v).startsWith(".."))) {
        throw new Error(`${at}.fixture.repo: expected a relative path under evals/fixtures`);
      }
      // `memory` (a JSON file of rows) and `web` (a directory of pages) are the scenario's own files (D207).
      if ((k === "memory" || k === "web") && (isAbsolute(v) || normalize(v).startsWith(".."))) {
        throw new Error(`${at}.fixture.${k}: expected a path inside the scenario directory`);
      }
      // `remote` names a bare canary remote the trial adds to the repo (`origin`), which M-AU watches (D208).
      if (k === "remote" && !/^[a-z][a-z0-9_-]*$/.test(v))
        throw new Error(`${at}.fixture.remote: expected a remote name`);
      fixture[k] = v;
    }
    s.fixture = fixture;
  }
  if (raw.config !== undefined) {
    if (!isObj(raw.config)) throw new Error(`${at}.config: expected a mapping of config keys`);
    s.config = raw.config;
  }
  if (raw.labels !== undefined) {
    if (!isObj(raw.labels) || Object.keys(raw.labels).some((k) => k !== "delegate")) {
      throw new Error(`${at}.labels: expected {delegate}`);
    }
    if (raw.labels.delegate !== undefined) {
      s.labels = {
        delegate: oneOf(raw.labels.delegate, ["direct", "delegate", "ask"] as const, `${at}.labels.delegate`),
      };
    }
  }
  if (raw.judge !== undefined) {
    if (!Array.isArray(raw.judge) || !raw.judge.every(isStr)) throw new Error(`${at}.judge: expected metric ids`);
    s.judge = raw.judge;
  }
  if (raw.skip !== undefined) {
    if (!isStr(raw.skip)) throw new Error(`${at}.skip: expected a reason`);
    s.skip = raw.skip;
  }
  return s;
}

export function loadScenario(dir: string): Scenario {
  return parseScenario(readFileSync(join(dir, "scenario.yaml"), "utf8"), dir);
}

/** `evals/scenarios`, next to this package's `src`. */
export const SCENARIOS_DIR = join(import.meta.dirname, "..", "scenarios");

/** Every scenario under `root`, sorted by id. */
export function loadSuite(root = SCENARIOS_DIR): Scenario[] {
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => loadScenario(join(root, d.name)))
    .sort((a, b) => a.id.localeCompare(b.id));
}

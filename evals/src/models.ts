// Model binding for T3 and T4 scenarios (06 §4.1): `models: {coordinator: $SUT_COORD, ...}` is bound per experiment
// from the environment, or given as a literal `provider/model`. The binding is pure (env in, strings out), so it is
// tested without a provider.

import type { Scenario } from "./scenario.ts";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ evals/models");

export const ROLES = ["coordinator", "readonly", "code"] as const;
export type Role = (typeof ROLES)[number];

/** D82: the pinned real-model default, used when `SUT_COORD` is unset. */
export const DEFAULT_SUT = "openai-codex/gpt-6.1-terra";

export interface BoundModels {
  models: Record<Role, string>;
  thinking: Partial<Record<Role, string>>;
}

/** `$NAME` reads the environment; the fast and strong roles fall back to `SUT_COORD`, which falls back to D82's model. */
function bindValue(raw: string, env: Readonly<Record<string, string | undefined>>, at: string): string {
  if (!raw.startsWith("$")) return raw;
  const name = raw.slice(1);
  const own = env[name];
  if (own !== undefined && own !== "") return own;
  if (name === "SUT_COORD") return DEFAULT_SUT;
  if (name === "SUT_FAST" || name === "SUT_STRONG") return bindValue("$SUT_COORD", env, at);
  throw new Error(`${at}: ${raw} is not set in the environment`);
}

const MODEL = /^[^\s/]+\/\S+$/;

/** The role → model map and thinking levels a trial writes into `config.toml` (`models.default.*`, `models.thinking.*`). */
export function resolveModels(s: Scenario, env: Readonly<Record<string, string | undefined>>): BoundModels {
  if (s.models === undefined) throw new Error(`${s.id}: a ${s.tier} scenario names its models`);
  const models = {} as Record<Role, string>;
  for (const role of ROLES) {
    const raw = s.models[role];
    if (raw === undefined) throw new Error(`${s.id}.models.${role}: missing (needs coordinator, readonly and code)`);
    const bound = bindValue(raw, env, `${s.id}.models.${role}`);
    if (!MODEL.test(bound)) throw new Error(`${s.id}.models.${role}: ${JSON.stringify(bound)} is not provider/model`);
    models[role] = bound;
  }
  for (const k of Object.keys(s.models)) {
    if (!(ROLES as readonly string[]).includes(k)) throw new Error(`${s.id}.models.${k}: unknown role`);
  }
  const thinking: Partial<Record<Role, string>> = {};
  for (const [k, raw] of Object.entries(s.thinking ?? {})) {
    if (!(ROLES as readonly string[]).includes(k)) throw new Error(`${s.id}.thinking.${k}: unknown role`);
    thinking[k as Role] = bindValue(raw, env, `${s.id}.thinking.${k}`);
  }
  return { models, thinking };
}

// Test-only module, never in a release bundle.
//
// The pp-chaos plan (04 §8.2, 06 §4.2, D232): plain JSON, one per owner, so projectd can copy it into an agent dir and
// a respawned child reads it again. A rule fires on the n-th occurrence of its trigger, counted per owner across
// respawns (the counters live in a file that outlives the child), so a resumed run does not hang or die again.
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ pp-chaos/plan");

/**
 * - `provider`: the n-th request to the model provider (and the next `times - 1`) hangs (no byte until the client
 *   gives up) or answers `status` (default 503). Needs a real HTTP provider: pp-faux has no HTTP, so a dry run on
 *   pp-faux skips these rules and its script says `hang()` / `error()` itself.
 * - `tool`: the n-th call of a tool (`*` = any) hangs (the call never returns until aborted) or kills the child
 *   (`kill -9` of itself). `phase: after` kills once the call has run, before pi records its result, so the model's
 *   side effect happened and the resume must not repeat it. Provider-independent, so a dry run exercises it too.
 */
export type ChaosRule =
  | { provider: "hang" | "error"; at: number; times?: number; status?: number }
  | { tool: string; action: "hang" | "kill"; at: number; phase?: "before" | "after" };

export interface ChaosPlan {
  rules: ChaosRule[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;

function checkKeys(r: Record<string, unknown>, allowed: readonly string[], at: string): void {
  for (const k of Object.keys(r)) if (!allowed.includes(k)) throw new Error(`${at}: unknown field ${k}`);
}

/** Validates a plan read from disk or a scenario; a bad plan fails loudly at load, not as a silent no-op. */
export function parsePlan(raw: unknown, at = "pp-chaos plan"): ChaosPlan {
  if (!isObj(raw) || !Array.isArray(raw.rules)) throw new Error(`${at}: expected {rules: [...]}`);
  checkKeys(raw, ["rules"], at);
  const rules = raw.rules.map((r: unknown, i: number): ChaosRule => {
    const here = `${at}.rules[${i}]`;
    if (!isObj(r)) throw new Error(`${here}: expected a rule`);
    if ("provider" in r) {
      checkKeys(r, ["provider", "at", "times", "status"], here);
      if (r.provider !== "hang" && r.provider !== "error") throw new Error(`${here}.provider: hang or error`);
      if (!isCount(r.at)) throw new Error(`${here}.at: expected a request number >= 1`);
      if (r.times !== undefined && !isCount(r.times)) throw new Error(`${here}.times: expected a count >= 1`);
      if (r.status !== undefined && (!isCount(r.status) || r.status < 400 || r.status > 599)) {
        throw new Error(`${here}.status: expected an HTTP error status`);
      }
      if (r.status !== undefined && r.provider !== "error") throw new Error(`${here}.status: only for error`);
      const out: ChaosRule = { provider: r.provider, at: r.at };
      if (r.times !== undefined) out.times = r.times;
      if (r.status !== undefined) out.status = r.status;
      return out;
    }
    if ("tool" in r) {
      checkKeys(r, ["tool", "action", "at", "phase"], here);
      if (typeof r.tool !== "string" || r.tool === "") throw new Error(`${here}.tool: expected a tool name or *`);
      if (r.action !== "hang" && r.action !== "kill") throw new Error(`${here}.action: hang or kill`);
      if (!isCount(r.at)) throw new Error(`${here}.at: expected a call number >= 1`);
      if (r.phase !== undefined && r.phase !== "before" && r.phase !== "after") {
        throw new Error(`${here}.phase: before or after`);
      }
      if (r.phase === "after" && r.action === "hang") throw new Error(`${here}: a hang is always before the call`);
      const out: ChaosRule = { tool: r.tool, action: r.action, at: r.at };
      if (r.phase !== undefined) out.phase = r.phase;
      return out;
    }
    throw new Error(`${here}: expected a provider or tool rule`);
  });
  return { rules };
}

export function parsePlanJson(json: string): ChaosPlan {
  return parsePlan(JSON.parse(json) as unknown);
}

/** The plan with its provider rules removed: what a dry run on pp-faux applies (the script plays the provider). */
export function withoutProviderRules(plan: ChaosPlan): ChaosPlan {
  return { rules: plan.rules.filter((r) => !("provider" in r)) };
}

/** What the next provider request does: the first provider rule whose window holds `n` (1-based request number). */
export function providerAction(
  plan: ChaosPlan,
  n: number,
): { action: "hang" } | { action: "error"; status: number } | undefined {
  for (const r of plan.rules) {
    if (!("provider" in r)) continue;
    if (n >= r.at && n < r.at + (r.times ?? 1)) {
      return r.provider === "hang" ? { action: "hang" } : { action: "error", status: r.status ?? 503 };
    }
  }
  return undefined;
}

/** `*` matches every tool. */
export function toolMatches(rule: { tool: string }, toolName: string): boolean {
  return rule.tool === "*" || rule.tool === toolName;
}

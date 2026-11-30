// Test-only module, never in a release bundle.
//
// Plan and counter placement (D232, as pp-faux's D78): `PP_TEST_CHAOS_DIR` holds one plan per owner (`coordinator.json`,
// `t<seq>.json`). Before every spawn the test build copies the owner's plan into the child's agent dir and links
// `chaos-state.json` there to the per-owner counter file `<state>/testing/chaos/<owner>/state.json`, which outlives
// the child: a respawn, resume or rotation continues counting where the dead child stopped.
import { copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ pp-chaos/placement");

export const PLAN_FILE = "chaos-plan.json";
export const STATE_FILE = "chaos-state.json";
export const LOG_FILE = "chaos-log.jsonl";

/** `coordinator` or `t<seq>`: the file stem in `PP_TEST_CHAOS_DIR` and the counter directory name. */
export type ChaosOwner = "coordinator" | `t${number}`;

export function statePathOf(stateDir: string, owner: ChaosOwner): string {
  return join(stateDir, "testing", "chaos", owner, "state.json");
}

/** Stages `owner`'s plan and counters into `agentDir`; false (nothing staged) when the dir has no plan for it. */
export function stageChaosPlan(o: {
  chaosDir: string;
  stateDir: string;
  owner: ChaosOwner;
  agentDir: string;
}): boolean {
  const plan = join(o.chaosDir, `${o.owner}.json`);
  if (!existsSync(plan)) return false;
  copyFileSync(plan, join(o.agentDir, PLAN_FILE));
  const state = statePathOf(o.stateDir, o.owner);
  mkdirSync(dirname(state), { recursive: true });
  if (!existsSync(state)) writeFileSync(state, "{}");
  symlinkSync(state, join(o.agentDir, STATE_FILE));
  return true;
}

/** Counters by name (`request`, `tool:<rule index>`); a missing or empty file counts as zero. */
export type Counters = Record<string, number>;

export function readCounters(path: string): Counters {
  const raw = existsSync(path) ? readFileSync(path, "utf8").trim() : "";
  if (raw === "") return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`pp-chaos: bad counters in ${path}`);
  }
  return parsed as Counters;
}

/** Increments `name` and returns the new count. Writes through the symlink; one live child per owner, no concurrent writer. */
export function bump(path: string, name: string): number {
  const c = readCounters(path);
  const n = (c[name] ?? 0) + 1;
  c[name] = n;
  writeFileSync(path, JSON.stringify(c));
  return n;
}

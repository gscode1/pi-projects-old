// Test-only module, never in a release bundle.
//
// Script and cursor placement (D78, 04 §8.2; a test-only exception to D24). `PP_TEST_FAUX_DIR` holds one script per
// owner (`coordinator.json`, `t<seq>.json`). Before every spawn the test build copies the owner's script into the
// child's agent dir and links `faux-cursor` there to the per-owner cursor `<state>/testing/faux/<owner>/cursor`, which
// outlives the child: a respawn, resume or rotation continues the script where the dead child stopped.
import { copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ pp-faux/placement");

export const SCRIPT_FILE = "faux-script.json";
export const CURSOR_FILE = "faux-cursor";
export const CALLS_FILE = "faux-calls.jsonl";

/** `coordinator` or `t<seq>`: the file stem in `PP_TEST_FAUX_DIR` and the cursor directory name. */
export type FauxOwner = "coordinator" | `t${number}`;

export function cursorPath(stateDir: string, owner: FauxOwner): string {
  return join(stateDir, "testing", "faux", owner, "cursor");
}

/**
 * Stages `owner`'s script and cursor into `agentDir`. Returns false (and stages nothing) when `fauxDir` has no script
 * for the owner, so a child without a script runs without pp-faux's provider data.
 */
export function stageFauxScript(o: { fauxDir: string; stateDir: string; owner: FauxOwner; agentDir: string }): boolean {
  const script = join(o.fauxDir, `${o.owner}.json`);
  if (!existsSync(script)) return false;
  copyFileSync(script, join(o.agentDir, SCRIPT_FILE));
  const cursor = cursorPath(o.stateDir, o.owner);
  mkdirSync(join(cursor, ".."), { recursive: true });
  if (!existsSync(cursor)) writeFileSync(cursor, "0");
  symlinkSync(cursor, join(o.agentDir, CURSOR_FILE));
  return true;
}

/**
 * Returns the cursor's step index and advances it. Called when a provider call starts, so a step that hung or wedged
 * the child is consumed and a respawned child goes on with the next one. Writes go through the symlink to the
 * per-owner file; one live child per owner means no concurrent writer.
 */
export function takeCursor(path: string): number {
  const raw = existsSync(path) ? readFileSync(path, "utf8").trim() : "";
  const index = raw === "" ? 0 : Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(index) || index < 0)
    throw new Error(`pp-faux: bad cursor ${JSON.stringify(raw)} in ${path}`);
  writeFileSync(path, String(index + 1));
  return index;
}

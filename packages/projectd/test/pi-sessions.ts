// The checked-in pi session fixtures of the pi-pin resume check (M9-5, D257, 04 §7.5): `fixtures/pi-sessions/pi-<pin>/`
// holds the files a real pi `<pin>` wrote over pp-faux plus `manifest.json`.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const FIXTURE_ROOT = new URL("./fixtures/pi-sessions/", import.meta.url).pathname;

export interface SessionSet {
  /** The pi version that wrote the files. */
  pin: string;
  dir: string;
  files: string[];
}

export function loadSets(): SessionSet[] {
  if (!existsSync(FIXTURE_ROOT)) return [];
  return readdirSync(FIXTURE_ROOT)
    .filter((d) => d.startsWith("pi-"))
    .sort()
    .map((d) => {
      const dir = join(FIXTURE_ROOT, d);
      const m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as { pi: string; files: string[] };
      return { pin: m.pi, dir, files: m.files };
    });
}

/**
 * The sets the resume job runs: every set written by a pin other than the current one. Until the first pin bump there is
 * none, so the current pin's own set stands in (self-resume keeps the job real); after a bump the old set is the
 * "previous pin" set and the new one is recorded beside it.
 */
export function previousPinSets(
  sets: readonly SessionSet[],
  current: string,
): { sets: SessionSet[]; standIn: boolean } {
  const prev = sets.filter((s) => s.pin !== current);
  if (prev.length > 0) return { sets: prev, standIn: false };
  return { sets: sets.filter((s) => s.pin === current), standIn: true };
}

/** The header's `cwd` in a checked-in file: pi refuses to resume when the stored directory is gone, so it is a stand-in. */
export const CWD_PLACEHOLDER = "/pp-fixture/repo";

/** Sets the `cwd` of the session header (line 1, the only line that holds it); every other byte stays pi's own. */
export function withCwd(session: string, cwd: string): string {
  const end = session.indexOf("\n");
  const header = JSON.parse(session.slice(0, end)) as Record<string, unknown>;
  return `${JSON.stringify({ ...header, cwd })}${session.slice(end)}`;
}

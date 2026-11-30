// M9-5 (D257): the guard of the pi-pin resume check. A pin bump must record a session set for the new pin
// (`PP_RECORD_PI_SESSIONS=1 pnpm exec vitest run --project t2 pi-sessions-record`), so the next bump has a "previous pin"
// set; the set of the pin being left stays as it is and is what `pi-pin-resume.t2.test.ts` resumes.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PI_PIN } from "../src/version.ts";
import { PI_SESSION_CASES } from "./pi-sessions-cases.ts";
import { CWD_PLACEHOLDER, FIXTURE_ROOT, loadSets, previousPinSets, withCwd } from "./pi-sessions.ts";

describe("pi session fixture sets", () => {
  const sets = loadSets();

  it("holds a set recorded by the current pin (record one when you bump the pin)", () => {
    expect(sets.map((s) => s.pin)).toContain(PI_PIN);
  });

  it("keeps at most the previous and the current pin", () => {
    expect(sets.length).toBeLessThanOrEqual(2);
  });

  it.each(sets)("set pi-$pin: directory, manifest and files agree, the header is a stand-in", (s) => {
    expect(s.dir).toBe(join(FIXTURE_ROOT, `pi-${s.pin}`));
    const onDisk = readdirSync(s.dir).filter((f) => f.endsWith(".jsonl"));
    expect(onDisk.sort()).toEqual([...s.files].sort());
    for (const f of s.files) {
      const text = readFileSync(join(s.dir, f), "utf8");
      const header = JSON.parse(text.slice(0, text.indexOf("\n"))) as { type: string; cwd: string };
      expect(header).toMatchObject({ type: "session", cwd: CWD_PLACEHOLDER });
      expect(text).not.toMatch(/\/Users\/|\/home\/|\/var\/folders\//);
      expect(withCwd(text, CWD_PLACEHOLDER)).toBe(text);
    }
  });

  it("covers every session shape of the cases (plain, tools, killed mid-bash)", () => {
    const current = sets.find((s) => s.pin === PI_PIN);
    expect(current?.files.sort()).toEqual(PI_SESSION_CASES.map((c) => `${c.name}.jsonl`).sort());
    expect(existsSync(FIXTURE_ROOT)).toBe(true);
  });

  it("picks the previous pin's sets, or the current set as a stand-in until there is one", () => {
    const mk = (pin: string) => ({ pin, dir: `/x/pi-${pin}`, files: [] });
    expect(previousPinSets([mk("1.7.0")], "1.7.0")).toMatchObject({ standIn: true, sets: [{ pin: "1.7.0" }] });
    const bumped = previousPinSets([mk("1.7.0"), mk("1.8.0")], "1.8.0");
    expect(bumped.standIn).toBe(false);
    expect(bumped.sets.map((s) => s.pin)).toEqual(["1.7.0"]);
  });
});

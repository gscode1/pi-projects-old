// S9 as a CI job (M9-5, D257, 04 §7.5, Fable FB28): a real pi `PI_PIN` child resumes (`--session`) every session file the
// previous pin wrote (checked-in fixtures, recorded over pp-faux), appends a turn, and leaves the old entries untouched.
// `pnpm test:pi-resume` runs this file alone as the `pi-pin-resume` CI job, which gates every pin change.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { text } from "@pp/faux/script";
import { describe, expect, it } from "vitest";
import { sessionDirOf } from "../src/host/spawn-spec.ts";
import { createTestProject } from "../src/testing/project.ts";
import { PI_PIN } from "../src/version.ts";
import { tempDir } from "./helpers.ts";
import { loadSets, previousPinSets, withCwd } from "./pi-sessions.ts";
import { startChild } from "./t2-harness.ts";

const { sets, standIn } = previousPinSets(loadSets(), PI_PIN);
const cases = sets.flatMap((s) => s.files.map((f) => ({ pin: s.pin, file: f, path: join(s.dir, f) })));

interface Entry {
  type: string;
  id?: string;
  parentId?: string | null;
  message?: { role?: string; stopReason?: string; errorMessage?: string };
}

const lines = (s: string): string[] => s.split("\n").filter((l) => l !== "");

describe("S9: resume of sessions written by the previous pi pin", () => {
  it("has fixtures to resume", () => {
    expect(cases.length).toBeGreaterThanOrEqual(3);
    if (standIn) console.log(`pi-pin-resume: no previous pin yet, resuming the pi ${PI_PIN} set as the stand-in`);
  });

  it.each(cases)("pi $pin file $file resumes under pi " + PI_PIN, { timeout: 60_000 }, async (c) => {
    const project = createTestProject(tempDir("pp-t2-"));
    const dir = sessionDirOf({ role: "thread", threadId: "th1", paths: project.paths });
    mkdirSync(dir, { recursive: true });
    const session = join(dir, basename(c.file));
    writeFileSync(session, withCwd(readFileSync(c.path, "utf8"), project.repo));
    const before = readFileSync(session, "utf8");

    const child = await startChild({ steps: [text("resumed fine")] }, { project, sessionFile: session });
    const st = await child.backend.getState().catch((e: unknown) => {
      throw new Error(`${String(e)}; stderr: ${child.backend.stderrTail().slice(-600)}`);
    });
    expect(st.sessionFile).toBe(session);
    expect(await child.backend.prompt("resume: continue from your checkpoint")).toEqual({ ok: true });
    const settled = await child.waitFor((e) => e.type === "agent_settled", 30_000);
    expect(settled).toMatchObject({ aborted: false });
    const end = child.events.map((x) => x.e).find((e) => e.type === "message_end");
    expect(end).toMatchObject({ stopReason: "stop", errorMessage: null });

    // Nothing the old pin wrote is rewritten: the file only grows (no corruption), and what grows is well formed.
    const after = readFileSync(session, "utf8");
    expect(after.startsWith(before)).toBe(true);
    const old = lines(before).map((l) => JSON.parse(l) as Entry);
    const added = lines(after.slice(before.length)).map((l) => JSON.parse(l) as Entry);
    const ids = new Set(old.map((e) => e.id).filter((i): i is string => i !== undefined));
    expect(added.length).toBeGreaterThanOrEqual(2); // the prompt and the answer
    for (const e of added) {
      if (e.parentId !== undefined && e.parentId !== null) expect(ids.has(e.parentId)).toBe(true);
      if (e.id !== undefined) ids.add(e.id);
    }
    const answer = added.filter((e) => e.message?.role === "assistant").at(-1);
    expect(answer?.message).toMatchObject({ stopReason: "stop" });
    expect(JSON.stringify(answer)).toContain("resumed fine");
  });
});

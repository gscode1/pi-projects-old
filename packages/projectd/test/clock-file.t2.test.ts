// M2-6 (04 §8.1, 01 §6, D78): a test-build projectd under `PP_CLOCK=file:` runs one tick per line. A 4 h lockstep
// advance (480 lines of 30 s) raises no `int.gap`; a line with unequal deltas (a suspend) raises exactly one.

import Database from "better-sqlite3";
import { spawn } from "node:child_process";
import { describe, expect, it, onTestFinished } from "vitest";
import { ClockFileWriter } from "../src/testing/clock-file.ts";
import { createTestProject, type TestProject } from "../src/testing/project.ts";
import { projectdBin, tempDir } from "./helpers.ts";

const HOUR = 3_600_000;

async function startProjectd(p: TestProject) {
  const child = spawn(process.execPath, [projectdBin(), "--project", p.projectId], {
    env: p.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let err = "";
  child.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
  // "close", not "exit": the refusal test reads stderr afterwards, and "exit" can fire before the pipe is drained.
  const exited = new Promise<number | null>((r) => child.once("close", (code) => r(code)));
  onTestFinished(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  await new Promise<void>((resolve, reject) => {
    const onData = () => {
      if (err.includes('"msg":"started"')) {
        child.stderr.off("data", onData);
        resolve();
      }
    };
    child.stderr.on("data", onData);
    void exited.then((code) => reject(new Error(`projectd exited ${code}: ${err}`)));
  });
  return {
    exited,
    stop: async () => {
      child.kill("SIGTERM");
      return exited;
    },
    stderr: () => err,
  };
}

function readStore(p: TestProject) {
  const db = new Database(p.paths.projectDb, { readonly: true });
  try {
    const gaps = db.prepare("SELECT detail FROM audit WHERE action = 'clock_gap' ORDER BY id").all() as {
      detail: string;
    }[];
    const boot = db.prepare("SELECT started_at, ended_at FROM daemon_boots ORDER BY id DESC LIMIT 1").get() as {
      started_at: number;
      ended_at: number | null;
    };
    return { gaps: gaps.map((g) => JSON.parse(g.detail) as { kind: string; dm_ms: number; dw_ms: number }), boot };
  } finally {
    db.close();
  }
}

describe("PP_CLOCK lockstep file driver", () => {
  it("a 4 h lockstep advance runs 480 ticks and raises no int.gap", { timeout: 30_000 }, async () => {
    const p = createTestProject(tempDir("pp-t2-"), { lockstepClock: true });
    const clock = new ClockFileWriter(p.clockFile ?? "");
    const d = await startProjectd(p);
    clock.advance("4h");
    expect(clock.lines).toBe(480);
    await clock.settled();
    expect(await d.stop()).toBe(0);
    const { gaps, boot } = readStore(p);
    expect(gaps).toEqual([]);
    expect(d.stderr()).not.toContain("int.gap");
    // projectd's wall clock moved by exactly the lines' deltas: the clean stop is stamped 4 h after the start.
    expect((boot.ended_at ?? 0) - boot.started_at).toBe(4 * HOUR);
  });

  it("a line with unequal deltas (a suspend) raises exactly one int.gap", { timeout: 30_000 }, async () => {
    const p = createTestProject(tempDir("pp-t2-"), { lockstepClock: true });
    const clock = new ClockFileWriter(p.clockFile ?? "");
    const d = await startProjectd(p);
    clock.advance("10m");
    clock.jump(30_000, HOUR); // 30 s of monotonic time, 1 h of wall time
    clock.advance("10m");
    await clock.settled();
    expect(await d.stop()).toBe(0);
    expect(readStore(p).gaps).toEqual([{ kind: "skew", dm_ms: 30_000, dw_ms: HOUR }]);
  });

  it("a lockstep line over clock.tick is refused (a harness bug, not a gap)", { timeout: 30_000 }, async () => {
    const p = createTestProject(tempDir("pp-t2-"), { lockstepClock: true });
    const clock = new ClockFileWriter(p.clockFile ?? "", { tickMs: 60_000 });
    const d = await startProjectd(p);
    clock.advance("1m");
    // The refusal ends projectd (crash handler, exit 70), so waiting for the exit bounds nothing by wall time: a
    // loaded machine only makes it slower. Once it has exited, no tick can be acked any more.
    expect(await d.exited).toBe(70);
    expect(d.stderr()).toContain("exceeds clock.tick");
    expect(clock.acked()).toBe(0);
    await expect(clock.settled(0)).rejects.toThrow(/acked 0 of 1/);
  });
});

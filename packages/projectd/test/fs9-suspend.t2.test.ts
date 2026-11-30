// FS-9 (06 §2.2, 01 §6, D73, D160-D163), T2, 10 runs: a test-build projectd under `PP_CLOCK=file:` with a coordinator
// run that hangs (pp-faux `hang`) sees a suspend: a line with 30 s of monotonic time and an hour of wall time. One grace
// window follows: no R4 for one idle window, then R4 as usual. A jump of monotonic time (an event-loop stall or a
// platform whose monotonic clock keeps running) is not coordinator run time, so R8 never fires on it.

import { spawn } from "node:child_process";
import { OperatorClient, socketPathFor } from "@pp/cli/client";
import { hang } from "@pp/faux/script";
import Database from "better-sqlite3";
import { describe, expect, it, onTestFinished } from "vitest";
import { ClockFileWriter } from "../src/testing/clock-file.ts";
import { createTestProject, type TestProject } from "../src/testing/project.ts";
import { projectdBin, tempDir } from "./helpers.ts";

const HOUR = 3_600_000;
const MIN = 60_000;

async function start(p: TestProject) {
  const child = spawn(process.execPath, [projectdBin(), "--project", p.projectId], {
    env: p.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let err = "";
  child.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
  const exited = new Promise<number | null>((r) => child.once("close", (code) => r(code)));
  onTestFinished(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  await new Promise<void>((resolve, reject) => {
    const onData = () => {
      if (err.includes('"msg":"opsock.listening"')) {
        child.stderr.off("data", onData);
        resolve();
      }
    };
    child.stderr.on("data", onData);
    onData();
    void exited.then((code) => reject(new Error(`projectd exited ${code}: ${err}`)));
  });
  return {
    stop: () => {
      child.kill("SIGTERM");
      return exited;
    },
  };
}

function query<T>(p: TestProject, sql: string): T[] {
  const db = new Database(p.paths.projectDb, { readonly: true });
  try {
    return db.prepare(sql).all() as T[];
  } finally {
    db.close();
  }
}

/** A coordinator run is streaming (and hangs) before the first clock line, so every baseline is the same fake instant. */
async function hangingRun(p: TestProject) {
  p.writeScript("coordinator", { steps: [hang()] });
  const d = await start(p);
  const c = await OperatorClient.connect({ socketPath: socketPathFor(p.projectId, p.env) });
  await c.call("message.send", { text: "hello", client_msg_id: "m-1" });
  for (let i = 0; i < 400; i++) {
    if (
      query<{ run_state: string }>(p, "SELECT run_state FROM thread_runs WHERE role = 'coordinator'")[0]?.run_state ===
      "streaming"
    ) {
      return d;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("the coordinator run never reached streaming");
}

/** `settled` is the tick loop's ack; the actor's mailbox may still hold the tick, so let it drain before a negative check. */
const drained = () => new Promise<void>((r) => setTimeout(r, 400));

const failures = (p: TestProject) =>
  query<{ cause: string }>(p, "SELECT cause FROM coord_failures ORDER BY id").map((r) => r.cause);
const gaps = (p: TestProject) =>
  query<{ detail: string }>(p, "SELECT detail FROM audit WHERE action = 'clock_gap'").length;

describe("FS-9: suspend, one grace window", () => {
  for (let i = 1; i <= 10; i++) {
    it(`a suspend holds R4 for one idle window and no longer, ${i}/10`, { timeout: 60_000 }, async () => {
      const p = createTestProject(tempDir("pp-fs9-"), { lockstepClock: true });
      const clock = new ClockFileWriter(p.clockFile ?? "");
      const d = await hangingRun(p);
      // Coordinator idle base is 3 min: 2.5 min of silence, then the suspend.
      clock.advance(150_000);
      clock.jump(30_000, HOUR);
      await clock.settled();
      await drained();
      expect(gaps(p)).toBe(1);
      // Without the gap the silence would be 6 min by now; the window is 3 min from the gap.
      clock.advance(2.5 * MIN);
      await clock.settled();
      await drained();
      expect(failures(p)).toEqual([]);
      clock.advance(1 * MIN);
      await clock.settled();
      await vi_waitFor(() => failures(p).length > 0);
      expect(failures(p)[0]).toBe("wd.R4");
      expect(await d.stop()).toBe(0);
    });

    it(`a jump of monotonic time is not run time: R8 never fires on it, ${i}/10`, { timeout: 60_000 }, async () => {
      const p = createTestProject(tempDir("pp-fs9-"), { lockstepClock: true });
      const clock = new ClockFileWriter(p.clockFile ?? "");
      const d = await hangingRun(p);
      // 15 min of monotonic time in one line is over the 10 min run deadline and the 3 min idle limit.
      clock.jump(15 * MIN, 15 * MIN + HOUR);
      await clock.settled();
      expect(gaps(p)).toBe(1);
      clock.advance(2 * MIN);
      await clock.settled();
      await drained();
      expect(failures(p)).toEqual([]);
      expect(await d.stop()).toBe(0);
    });
  }
});

async function vi_waitFor(pred: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !pred(); i++) await new Promise((r) => setTimeout(r, 25));
}

// M1-5: S16, the instance lock (02 §6.2, D25) against real projectd processes (kill -9 x10). T2 since #164: it spawns
// 11+ daemons, which is most of a minute of CPU on a CI runner. The static guard stays in lock.test.ts (T1).

import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { runProjectd, startDaemon, testEnvironment } from "./helpers.ts";

const RUNS = 10;

describe("S16: single instance via the SQLite fcntl lock", () => {
  it("a second projectd exits 75 and the lock is released after kill -9, 10/10", async () => {
    const t = testEnvironment();
    let passes = 0;
    for (let i = 0; i < RUNS; i++) {
      const holder = await startDaemon(t);
      const second = runProjectd(["--project", t.projectId], t.env);
      const refused = second.status === 75 && second.stderr.includes("already running");
      holder.child.kill("SIGKILL");
      await holder.exited;
      if (refused) passes++;
    }
    expect(passes).toBe(RUNS);

    // After the last kill -9 the next start takes the lock again.
    const next = await startDaemon(t);
    next.child.kill("SIGTERM");
    expect(await next.exited).toBe(0);

    const db = new Database(t.projectDb, { readonly: true });
    const boots = db.prepare("SELECT clean FROM daemon_boots ORDER BY id").all() as { clean: number }[];
    db.close();
    expect(boots.map((b) => b.clean)).toEqual([...Array<number>(RUNS).fill(0), 1]);
  }, 60_000);

  it("the exit-75 message names the holder pid", async () => {
    const t = testEnvironment();
    const holder = await startDaemon(t);
    const second = runProjectd(["--project", t.projectId], t.env);
    expect(second.status).toBe(75);
    expect(second.stderr).toContain(`already running (pid ${holder.child.pid}`);
    holder.child.kill("SIGTERM");
    expect(await holder.exited).toBe(0);
  });
});

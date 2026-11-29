// M1-5: the instance lock (02 §6.2, D25). S16 is the first test, written before the lock code (plan §2.2).

import Database from "better-sqlite3";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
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

describe("lock file guard (02 §6.2 condition 2)", () => {
  it("no code other than src/store/lock.ts names projectd.lock", () => {
    const root = new URL("../../../", import.meta.url).pathname;
    const skip = new Set(["node_modules", "dist", ".git", "docs", "test"]);
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        if (skip.has(name)) return [];
        const p = join(dir, name);
        return statSync(p).isDirectory() ? walk(p) : [p];
      });
    const hits = walk(root)
      .filter((f) => /\.(ts|js|mjs|cjs|json|sql)$/.test(f))
      .filter((f) => readFileSync(f, "utf8").includes("projectd.lock"))
      .map((f) => relative(root, f));
    expect(hits).toEqual(["packages/projectd/src/store/lock.ts"]);
  });
});

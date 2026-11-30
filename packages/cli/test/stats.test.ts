// M9-3 (T1): `pp stats` through the real dispatcher: it reads the store read-only (it never starts projectd), takes
// `--since` and `--until`, and prints the catalogue as text or `--json`. The metrics themselves are tested in
// `packages/projectd/test/observe.test.ts`.

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openIndexDb, openProjectDb, realClock } from "@pp/projectd";
import { describe, expect, it, onTestFinished } from "vitest";
import { run } from "../src/cli.ts";
import { formatStats, parseUntil, parseWindow } from "../src/commands/stats.ts";

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pp-stats-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function pp(argv: string[], env: Record<string, string>, cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, env, cwd, { out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out, err };
}

function registered(withStore: boolean): { env: Record<string, string>; root: string; db: string } {
  const dir = tempDir();
  const data = join(dir, "data");
  const root = join(dir, "repo");
  const state = join(data, "pi-projects", "repo");
  mkdirSync(root);
  mkdirSync(state, { recursive: true });
  const index = openIndexDb(join(data, "pi-projects", "index.db"), realClock);
  index.prepare("INSERT INTO projects VALUES (?, ?, ?, 'none', 0)").run("repo", root, state);
  index.prepare("INSERT INTO paths VALUES (?, ?, 'root', NULL)").run(root, "repo");
  index.close();
  const db = join(state, "project.db");
  if (withStore) {
    const { db: handle } = openProjectDb(db, join(state, "backups"), realClock);
    handle.pragma("foreign_keys = OFF");
    const now = Date.now();
    handle
      .prepare(
        `INSERT INTO thread_runs (id, role, run_state, proc_status, agent_dir, daemon_boot_id, started_at)
         VALUES ('r1', 'coordinator', 'ended', 'reaped', '/x', 1, ?)`,
      )
      .run(now - 3_600_000);
    handle
      .prepare(
        `INSERT INTO thread_runs (id, role, run_state, proc_status, agent_dir, daemon_boot_id, started_at)
         VALUES ('r2', 'coordinator', 'ended', 'reaped', '/x', 1, ?)`,
      )
      .run(now - 30 * 86_400_000);
    handle.close();
  }
  return { env: { HOME: dir, XDG_DATA_HOME: data, XDG_RUNTIME_DIR: join(dir, "run"), PATH: "" }, root, db };
}

describe("pp stats", () => {
  it("prints the catalogue as JSON and as text, over the default week and over --since", async () => {
    const { env, root } = registered(true);
    const json = await pp(["--json", "stats"], env, root);
    expect(json.code, json.err.join()).toBe(0);
    const data = (JSON.parse(json.out[0] ?? "") as { data: Record<string, unknown> }).data;
    expect(Object.keys(data)).toEqual(
      expect.arrayContaining(["window", "runs", "M-G4a", "M-G4a1", "M-G4b", "M-RC1", "M-DEAD", "M-COST", "M-TURN"]),
    );
    expect(data["runs"]).toEqual({ coordinator: 1, thread: 0 }); // the 30-day-old run is outside the default 7 d
    const wide = await pp(["--json", "stats", "--since", "60d"], env, root);
    expect((JSON.parse(wide.out[0] ?? "") as { data: { runs: unknown } }).data.runs).toEqual({
      coordinator: 2,
      thread: 0,
    });
    const text = await pp(["stats", "--since=24h"], env, root);
    expect(text.code).toBe(0);
    expect(text.out.join("\n")).toContain("M-RC1");
    expect(text.out.join("\n")).toContain("M-DEAD");
  });

  it("--until moves the end of the window", async () => {
    const { env, root } = registered(true);
    const past = await pp(
      ["--json", "stats", "--since", "1d", "--until", new Date(Date.now() - 10 * 86_400_000).toISOString()],
      env,
      root,
    );
    expect((JSON.parse(past.out[0] ?? "") as { data: { runs: unknown } }).data.runs).toEqual({
      coordinator: 0,
      thread: 0,
    });
  });

  it("is (ro): without a store it exits 4 and starts nothing; bad flags are usage errors", async () => {
    const { env, root } = registered(false);
    const none = await pp(["stats"], env, root);
    expect(none.code).toBe(4);
    expect(none.err.join()).toContain("no store yet");
    expect((await pp(["stats", "--since", "soon"], env, root)).code).toBe(2);
    expect((await pp(["stats", "extra"], env, root)).code).toBe(2);
  });

  it("parses durations and end timestamps", () => {
    expect(parseWindow("7d")).toBe(7 * 86_400_000);
    expect(parseWindow("90m")).toBe(5_400_000);
    expect(() => parseWindow("7w")).toThrow(/invalid duration/);
    expect(parseUntil("1700000000000")).toBe(1_700_000_000_000);
    expect(parseUntil("2026-01-02T00:00:00Z")).toBe(Date.parse("2026-01-02T00:00:00Z"));
    expect(() => parseUntil("yesterday")).toThrow(/--until/);
  });

  it("text output marks a metric with no data as n/a", () => {
    const empty = formatStats({
      window: { since: 0, until: 1 },
      runs: { coordinator: 0, thread: 0 },
      "M-G4a": { n: 0, of: 0, pct: null },
      "M-G4a1": { n: 0, of: 0, pct: null },
      "M-G4b": { n: 0, p50_ms: null, p95_ms: null },
      "M-G4c": { duplicate_cards: 0 },
      "M-G4d": { n: 0, of: 0, pct: null },
      "M-G3a": { n: 0, of: 0, pct: null },
      "M-G3b": { rungs: {}, stalls_per_run: null, restarts: 0, restarts_exhausted: 0 },
      "M-RC1": {
        coordinator: {
          runs: 0,
          nudged: 0,
          reprompted: 0,
          failed_after_reprompt: 0,
          nudged_per_100: null,
          reprompted_per_100: null,
          failed_after_reprompt_per_100: null,
        },
        thread: {
          runs: 0,
          nudged: 0,
          reprompted: 0,
          failed_after_reprompt: 0,
          nudged_per_100: null,
          reprompted_per_100: null,
          failed_after_reprompt_per_100: null,
        },
      },
      "M-DEAD": { dead: 0, per_100_runs: null },
      "M-RC2": { terminal_reject: 0, e_stale_run: 0, e_not_delivered: 0, e_needs_reply: 0, per_100_runs: null },
      "M-COST": {
        usd: 0,
        input_tokens: 0,
        output_tokens: 0,
        usd_per_operator_message: null,
        usd_per_run: null,
        cap_hits: 0,
      },
      "M-TURN": { thread_turns_per_run: null, thread_done_wall_ms_p50: null },
    });
    expect(empty.join("\n")).toContain("n/a");
  });
});

// M9-3 (T1): `pp stats` (computeStats, 06 §3.1) and the store half of `pp doctor` (readDoctorStore) over a real migrated
// `project.db` that the test seeds with hand-made rows (foreign keys off: the rows only need the columns the metrics read).
// Windows are fixed numbers, so nothing here reads the clock.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { realClock } from "../src/clock/index.ts";
import { type Db, openProjectDb } from "../src/store/db.ts";
import { computeStats, percentile, readStatsReadOnly } from "../src/observe/stats.ts";
import { readDoctorStore } from "../src/observe/doctor-store.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function seedDb(): { db: Db; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "pp-observe-"));
  dirs.push(dir);
  const path = join(dir, "project.db");
  const { db } = openProjectDb(path, join(dir, "backups"), realClock);
  db.pragma("foreign_keys = OFF");
  return { db, path };
}

const ins = (db: Db, table: string, row: Record<string, unknown>): void => {
  const cols = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).run(
    ...Object.values(row),
  );
};

const run = (db: Db, id: string, role: "coordinator" | "thread", at: number, extra: Record<string, unknown> = {}) =>
  ins(db, "thread_runs", {
    id,
    role,
    thread_id: role === "thread" ? "t1" : null,
    run_state: "ended",
    proc_status: "reaped",
    agent_dir: "/x",
    daemon_boot_id: 1,
    started_at: at,
    ...extra,
  });

const dispatch = (
  db: Db,
  id: string,
  runId: string,
  gen: number,
  mode: string,
  outcome: string,
  owner = "coordinator",
) =>
  ins(db, "dispatches", {
    id,
    thread_run_id: runId,
    owner,
    run_gen: gen,
    scope_event_id: "e1",
    mode,
    outcome,
    started_at: 2000,
  });

const event = (db: Db, id: string, status: string, at: number, extra: Record<string, unknown> = {}) =>
  ins(db, "events", {
    id,
    target: "coordinator",
    origin: "operator",
    kind: "operator_message",
    priority: 0,
    status,
    payload: "{}",
    trust: "authority",
    available_at: at,
    created_at: at,
    ...extra,
  });

const delivery = (db: Db, eventId: string, dispatchId: string, mode: string, outcome: string | null) =>
  ins(db, "deliveries", { event_id: eventId, dispatch_id: dispatchId, mode, delivered_at: 1, outcome });

const out = (db: Db, id: string, eventId: string | null, at: number, author = "coordinator") =>
  ins(db, "messages", {
    id,
    dir: "out",
    channel: "cli",
    author,
    kind: "chat",
    text: "x",
    event_id: eventId,
    created_at: at,
  });

const audit = (db: Db, at: number, action: string, subject: string | null = null, detail?: unknown) =>
  ins(db, "audit", {
    at,
    actor: "projectd",
    action,
    subject,
    detail: detail === undefined ? null : JSON.stringify(detail),
  });

const WINDOW: [number, number] = [1000, 100_000];

describe("pp stats (06 §3.1)", () => {
  it("computes the catalogue over a seeded store, including M-G4a1, M-RC1 by role and M-DEAD", () => {
    const { db } = seedDb();
    // Runs: two coordinator runs and one thread run in the window, one coordinator run before it.
    run(db, "r1", "coordinator", 2000);
    run(db, "r2", "coordinator", 3000);
    run(db, "r3", "thread", 4000);
    run(db, "r0", "coordinator", 500);
    dispatch(db, "d1", "r1", 1, "initial", "passed");
    dispatch(db, "d2", "r2", 2, "initial", "missed");
    dispatch(db, "d3", "r2", 3, "nudge", "missed");
    dispatch(db, "d4", "r3", 1, "initial", "passed", "t1");
    audit(db, 2500, "nudge_fired", "r1");
    audit(db, 3500, "nudge_fired", "r3");
    audit(db, 3600, "nudge_fired", "r3"); // two labels in one run count the run once

    // Operator events: e1 first attempt; e2 needed the nudge dispatch; e3 died and got a template; e4 unanswered.
    event(db, "e1", "acked", 2000, { acked_at: 2400 });
    delivery(db, "e1", "d1", "initial", "acked");
    out(db, "m1", "e1", 2300);
    event(db, "e2", "acked", 3000, { acked_at: 4000 });
    delivery(db, "e2", "d2", "initial", "unacked");
    delivery(db, "e2", "d3", "nudge", "acked");
    event(db, "e3", "dead", 4000, { attempts: 5 });
    out(db, "m3", "e3", 4500, "projectd");
    event(db, "e4", "queued", 5000);
    event(db, "e5", "acked", 500); // before the window
    // Decision answers: one acted on.
    event(db, "da1", "acked", 6000, { origin: "operator", kind: "decision_answer" });
    event(db, "da2", "queued", 6100, { origin: "operator", kind: "decision_answer" });

    ins(db, "decisions", {
      id: "c1",
      thread_id: "t1",
      question: "q?",
      options: "[]",
      recommended: 0,
      reason: "r",
      origin: "coordinator",
      status: "open",
      op_id: "o",
      created_at: 7000,
    });
    ins(db, "decisions", {
      id: "c2",
      thread_id: "t1",
      question: "q?",
      options: "[]",
      recommended: 0,
      reason: "r",
      origin: "coordinator",
      status: "open",
      op_id: "o",
      created_at: 7100,
    });

    // Faults: one with a post inside the minute after it, one without.
    audit(db, 8000, "fault_set", "project");
    out(db, "m8", null, 8100, "projectd");
    audit(db, 90_000, "degraded_enter", "project");
    audit(db, 9000, "wd.R4", "t1");
    audit(db, 9100, "wd.R4", "t1");
    audit(db, 9200, "wd.R2", "t1");
    audit(db, 9300, "state.thread", "t1", { from: "stalled", to: "running", cause: "T11:resume:R4" });
    audit(db, 9400, "state.thread", "t1", { from: "stalled", to: "failed", cause: "T12" });
    audit(db, 9500, "terminal_reject", "r3");
    audit(db, 9600, "capped_set", "project");
    ins(db, "operations", {
      id: "op1",
      scope: "s",
      actor: "coordinator",
      tool: "reply",
      class: "db",
      identity_digest: "a",
      args_digest: "b",
      args: "{}",
      status: "failed",
      error: "PpError: E_NEEDS_REPLY: x",
      created_at: 5000,
    });

    ins(db, "usage", {
      dispatch_id: "d1",
      turn: 1,
      input_tokens: 100,
      output_tokens: 20,
      cost_micros: 2_000_000,
      at: 2100,
    });
    ins(db, "usage", {
      dispatch_id: "d4",
      thread_id: "t1",
      turn: 1,
      input_tokens: 50,
      output_tokens: 10,
      cost_micros: 1_000_000,
      at: 4100,
    });
    ins(db, "usage", {
      dispatch_id: "d4",
      thread_id: "t1",
      turn: 2,
      input_tokens: 50,
      output_tokens: 10,
      cost_micros: 1_000_000,
      at: 4200,
    });
    ins(db, "threads", {
      id: "t1",
      seq: 1,
      title: "x",
      type: "readonly",
      brief: "b",
      state: "done",
      state_since: 1,
      deadline_ms: 1,
      created_at: 3000,
      terminal_at: 13_000,
    });

    const s = computeStats(db, ...WINDOW);
    expect(s.runs).toEqual({ coordinator: 2, thread: 1 });
    // The two decision answers are operator events too (06 §3.1 grades `origin = operator`): da1 acked, da2 open.
    expect(s["M-G4a"]).toEqual({ n: 4, of: 6, pct: 66.7 });
    expect(s["M-G4a1"]).toEqual({ n: 1, of: 6, pct: 16.7 });
    expect(s["M-G4b"]).toMatchObject({ n: 3 });
    expect(s["M-G4b"].p50_ms).toBe(500); // e1 300 ms (message), e2 1000 ms (acked_at), e3 500 ms (template)
    expect(s["M-G4c"]).toEqual({ duplicate_cards: 1 });
    expect(s["M-G4d"]).toEqual({ n: 1, of: 2, pct: 50 });
    // fault_set (posted), degraded_enter and capped_set (no post after them).
    expect(s["M-G3a"]).toEqual({ n: 1, of: 3, pct: 33.3 });
    expect(s["M-G3b"]).toMatchObject({ rungs: { R2: 1, R4: 2 }, restarts: 1, restarts_exhausted: 1 });
    // M-RC1 by role: the coordinator's r1 nudged, r2 re-prompted and failed after it; the thread's r3 nudged only.
    expect(s["M-RC1"].coordinator).toMatchObject({
      runs: 2,
      nudged: 1,
      reprompted: 1,
      failed_after_reprompt: 1,
      nudged_per_100: 50,
      reprompted_per_100: 50,
      failed_after_reprompt_per_100: 50,
    });
    expect(s["M-RC1"].thread).toMatchObject({ runs: 1, nudged: 1, reprompted: 0, failed_after_reprompt: 0 });
    expect(s["M-DEAD"]).toEqual({ dead: 1, per_100_runs: 33.3 });
    expect(s["M-RC2"]).toMatchObject({ terminal_reject: 1, e_needs_reply: 1, e_stale_run: 0, e_not_delivered: 0 });
    expect(s["M-COST"]).toMatchObject({ usd: 4, input_tokens: 200, output_tokens: 40, cap_hits: 1 });
    expect(s["M-TURN"]).toEqual({ thread_turns_per_run: 2, thread_done_wall_ms_p50: 10_000 });
  });

  it("is all zeros and nulls on an empty store, and a window excludes what is outside it", () => {
    const { db } = seedDb();
    const s = computeStats(db, ...WINDOW);
    expect(s["M-G4a"]).toEqual({ n: 0, of: 0, pct: null });
    expect(s["M-G4a1"].pct).toBeNull();
    expect(s["M-RC1"].coordinator).toMatchObject({ runs: 0, nudged_per_100: null });
    expect(s["M-DEAD"]).toEqual({ dead: 0, per_100_runs: null });
    expect(s["M-G3b"].rungs).toEqual({});
    event(db, "e1", "queued", 200_000);
    expect(computeStats(db, ...WINDOW)["M-G4a"].of).toBe(0);
  });

  it("reads read-only from the file, and says nothing for a missing store", () => {
    const { db, path } = seedDb();
    run(db, "r1", "coordinator", 2000);
    db.close();
    expect(readStatsReadOnly(path, ...WINDOW)?.runs.coordinator).toBe(1);
    expect(readStatsReadOnly(join(path, "..", "none.db"), ...WINDOW)).toBeUndefined();
  });

  it("takes nearest-rank percentiles", () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile([5, 1, 3, 2, 4], 95)).toBe(5);
  });
});

describe("readDoctorStore", () => {
  it("reads the doctor facts from a seeded store without writing", () => {
    const { db, path } = seedDb();
    ins(db, "daemon_boots", { id: 1, pid: 42, pid_start: 1000, os_boot_id: "b", pkg_version: "9.9.9", started_at: 1 });
    ins(db, "operations", {
      id: "op1",
      scope: "s",
      actor: "x",
      tool: "t",
      class: "external",
      identity_digest: "a",
      args_digest: "b",
      args: "{}",
      status: "uncertain",
      created_at: 1,
    });
    for (const [id, status, due] of [
      ["o1", "pending", 5000],
      ["o2", "pending", 3000],
      ["o3", "dead", 1],
      ["o4", "uncertain", 1],
    ] as const) {
      ins(db, "outbox", { id, channel: "ntfy", body: "b", idempotent: 1, status, next_attempt_at: due, created_at: 1 });
    }
    run(db, "r1", "thread", 10_000, { run_state: "streaming", proc_status: "unkillable", containment: "pgid_only" });
    run(db, "r2", "thread", 10_000, { proc_status: "stale" });
    ins(db, "child_pgids", {
      thread_run_id: "r2",
      kind: "shell",
      pgid: 5,
      os_boot_id: "b",
      status: "alive",
      registered_at: 1,
    });
    ins(db, "workspaces", { thread_id: "t1", kind: "worktree", path: "/w/1", status: "orphaned" });
    ins(db, "workspaces", { thread_id: "t2", kind: "worktree", path: "/w/2", status: "active" });
    ins(db, "meta", { k: "instructions:pinned", v: "aaa" });
    ins(db, "meta", { k: "instructions:pending", v: "bbb" });
    ins(db, "meta", { k: "pkg_version", v: "9.9.9" });
    db.close();

    const s = readDoctorStore(path, 20_000);
    expect(s).toMatchObject({
      integrity: "ok",
      userVersion: s?.latestVersion,
      metaPkgVersion: "9.9.9",
      lastBoot: { pid: 42, pidStart: 1000, pkgVersion: "9.9.9", endedAt: null, clean: false },
      uncertainOps: 1,
      outbox: { pending: 2, oldestDueAt: 3000, dead: 1, uncertain: 1 },
      runs: { stale: 1, unkillable: 1, pgidOnlyRecent: 1 },
      pgids: { stale: 0, unkillable: 0, leaked: 1 },
      workspaces: { orphaned: [{ threadId: "t1", path: "/w/1" }], live: [{ threadId: "t2", path: "/w/2" }] },
      instructions: { pinned: "aaa", pending: "bbb" },
    });
  });

  it("answers undefined without a store and reports a store that is not at this build's schema", () => {
    const { db, path } = seedDb();
    expect(readDoctorStore(join(path, "..", "none.db"), 1)).toBeUndefined();
    db.pragma("user_version = 99");
    db.close();
    expect(readDoctorStore(path, 1)).toMatchObject({ integrity: "ok", userVersion: 99, uncertainOps: 0 });
  });
});

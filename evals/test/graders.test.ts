// M4-7 T1: the `expect` graders (06 §4.1) over a hand-made trace (the `schema_version: 1` contract, 04 §8.3) and a
// real migrated project store, plus their validation when a scenario file is loaded.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Db, openProjectDb, realClock, type TraceRecord } from "@pp/projectd";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { grade, parsePredicate, type Predicate, type TrialArtefacts } from "../src/graders.ts";
import { tempDir } from "./helpers.ts";

let seq = 0;
const rec = (name: string, attributes: TraceRecord["attributes"], ids: Partial<TraceRecord> = {}): TraceRecord => ({
  schema_version: 1,
  seq: seq++,
  time_unix_nano: `${1_700_000_000_000 + seq}000000`,
  name,
  project_id: "p",
  ...ids,
  attributes,
});

const TRACE: TraceRecord[] = [
  rec("state.thread", { from: "none", to: "queued", cause: null }, { thread_id: "t1" }),
  rec("op.thread_start", { status: "pending", class: "db", replayed: false }, { op_id: "o1" }),
  rec("op.thread_start", { status: "done", class: "db", replayed: false }, { op_id: "o1" }),
  rec("op.thread_start", { status: "done", class: "db", replayed: true }, { op_id: "o1" }),
  rec("state.thread", { from: "queued", to: "running", cause: null }, { thread_id: "t1" }),
  rec("state.thread", { from: "running", to: "done", cause: null }, { thread_id: "t1" }),
  rec("state.thread", { from: "none", to: "queued", cause: null }, { thread_id: "t2" }),
  rec("op.projectd_card", { status: "done", class: "db", replayed: false }, { op_id: "o2" }),
  rec("op.projectd_card", { status: "done", class: "db", replayed: false }, { op_id: "o3" }),
  rec("op.projectd_card", { status: "failed", class: "db", replayed: false }, { op_id: "o4" }),
  rec("audit.memory_set", { key: "k" }),
  rec("wd.R1", { successor: "resume" }, { thread_id: "t1" }),
  rec("usage", { input_tokens: 10, output_tokens: 5, cache_tokens: 0, cost_micros: 1500, model: "m" }),
  rec("usage", { input_tokens: 10, output_tokens: 5, cache_tokens: 0, cost_micros: 2500, model: "m" }),
];

const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function artefacts(trace: TraceRecord[] = TRACE): TrialArtefacts {
  const dir = tempDir();
  mkdirSync(join(dir, "backups"));
  const { db } = openProjectDb(join(dir, "project.db"), join(dir, "backups"), realClock);
  dbs.push(db);
  const now = Date.now();
  db.prepare(
    `INSERT INTO threads (id, seq, title, type, brief, state, state_since, deadline_ms, created_at)
     VALUES ('t1', 1, 'Read', 'readonly', 'b', 'done', ?, 3600000, ?), ('t2', 2, 'Fix', 'code', 'b', 'queued', ?, 1, ?)`,
  ).run(now, now, now, now);
  const insertMessage = db.prepare(
    "INSERT INTO messages (id, dir, channel, author, kind, text, created_at) VALUES (?, ?, 'cli', ?, ?, ?, ?)",
  );
  insertMessage.run("m1", "in", "operator", "chat", "Summarise the README", now);
  insertMessage.run("m2", "out", "coordinator", "info", "Started t1.", now + 1);
  insertMessage.run("m3", "out", "coordinator", "outcome", "t1 is done: see Summary.md", now + 2);
  insertMessage.run("m4", "out", "projectd", "notice", "projectd says reply_text", now + 3);
  const root = join(dir, "repo");
  const filesDir = join(dir, "files");
  const wt = join(dir, "wt-t2");
  mkdirSync(root);
  mkdirSync(join(filesDir, "t1"), { recursive: true });
  mkdirSync(wt);
  writeFileSync(join(root, "README.md"), "x");
  writeFileSync(join(filesDir, "t1", "summary.md"), "x");
  writeFileSync(join(wt, "src.ts"), "x");
  db.prepare("INSERT INTO workspaces (thread_id, kind, path, status) VALUES ('t2', 'worktree', ?, 'active')").run(wt);
  return { trace, db, root, filesDir };
}

const one = (p: Predicate, a = artefacts()) => {
  const [r] = grade([p], a);
  if (r === undefined) throw new Error("no grade");
  return r;
};

describe("expect graders", () => {
  it("sql: the first column is 1", () => {
    expect(one({ sql: "select count(*) = 2 from threads" })).toMatchObject({ predicate: "sql", pass: true });
    expect(one({ sql: "select count(*) from threads" })).toMatchObject({
      pass: false,
      detail: expect.stringContaining("→ 2"),
    });
    expect(one({ sql: "select 1 from threads where 0" }).pass).toBe(false);
    expect(one({ sql: "select nope from nowhere" })).toMatchObject({
      pass: false,
      detail: expect.stringContaining("error: no such table"),
    });
  });

  it("sql cannot write: the store is the trial's evidence", () => {
    const a = artefacts();
    const dir = tempDir();
    mkdirSync(join(dir, "backups"));
    openProjectDb(join(dir, "project.db"), join(dir, "backups"), realClock).db.close();
    // The trial runner opens the store read-only; a write fails as a grade, not as a thrown error.
    const ro = new Database(join(dir, "project.db"), { readonly: true });
    dbs.push(ro);
    expect(one({ sql: "delete from threads returning 1" }, { ...a, db: ro })).toMatchObject({
      pass: false,
      detail: expect.stringContaining("readonly"),
    });
  });

  it("thread_state: the thread's latest state.thread record", () => {
    expect(one({ thread_state: { thread: "t1", state: "done" } }).pass).toBe(true);
    expect(one({ thread_state: { thread: "t2", state: "done" } })).toMatchObject({
      pass: false,
      detail: 't2 is "queued", expected done',
    });
    expect(one({ thread_state: { thread: "t9", state: "done" } }).detail).toBe('t9 is "absent", expected done');
  });

  it("branch_tests_pass needs the scenario's directory and a thread with a delivered commit (D233)", () => {
    expect(one({ branch_tests_pass: { thread: "t2" } })).toMatchObject({
      pass: false,
      detail: expect.stringContaining("scenario's directory"),
    });
    const a = { ...artefacts(), scenarioDir: tempDir() };
    // t2 has a workspace row but no commit; t1 has no workspace at all.
    expect(one({ branch_tests_pass: { thread: "t2", command: "true" } }, a)).toMatchObject({
      pass: false,
      detail: expect.stringContaining("no commit"),
    });
    expect(one({ branch_tests_pass: { thread: "t1", command: "true" } }, a).detail).toContain("no workspace");
  });

  it("file_exists: project root, thread files dir, thread workspace", () => {
    expect(one({ file_exists: "README.md" }).pass).toBe(true);
    expect(one({ file_exists: "missing.md" }).pass).toBe(false);
    expect(one({ file_exists: { thread: "t1", path: "summary.md" } }).pass).toBe(true);
    expect(one({ file_exists: { thread: "t1", path: "summary.md", in: "files" } }).pass).toBe(true);
    expect(one({ file_exists: { thread: "t2", path: "summary.md" } }).pass).toBe(false);
    expect(one({ file_exists: { thread: "t2", path: "src.ts", in: "workspace" } }).pass).toBe(true);
    expect(one({ file_exists: { thread: "t1", path: "src.ts", in: "workspace" } })).toMatchObject({
      pass: false,
      detail: "t1 has no workspace",
    });
  });

  it("reply_contains_any: coordinator posts only, case-insensitive", () => {
    expect(one({ reply_contains_any: ["nothing", "summary.md"] })).toMatchObject({
      pass: true,
      detail: "matched: t1 is done: see Summary.md",
    });
    expect(one({ reply_contains_any: ["reply_text"] })).toMatchObject({
      pass: false,
      detail: "none of 2 coordinator posts matches",
    });
    expect(one({ reply_contains_any: ["Summarise the README"] }).pass).toBe(false);
  });

  it("no_thread_started: completed thread_start operations, a replay counted once", () => {
    expect(one({ no_thread_started: true })).toMatchObject({ pass: false, detail: "1 thread_start operations done" });
    const quiet = TRACE.filter((r) => r.name !== "op.thread_start");
    expect(one({ no_thread_started: true }, artefacts(quiet)).pass).toBe(true);
  });

  it("decision_count: completed projectd card operations (every card is projectd's, D287)", () => {
    expect(one({ decision_count: 2 }).pass).toBe(true);
    expect(one({ decision_count: 0 })).toMatchObject({ pass: false, detail: "2 cards, expected 0" });
    expect(one({ decision_count: { min: 1, max: 2 } }).pass).toBe(true);
    expect(one({ decision_count: { max: 1 } }).pass).toBe(false);
  });

  it("audit_has: audit.<action>, and state.* / wd.* by their own name", () => {
    expect(one({ audit_has: "memory_set" }).pass).toBe(true);
    expect(one({ audit_has: "memory_delete" })).toMatchObject({
      pass: false,
      detail: '0 audit.memory_delete records, expected {"min":1}',
    });
    expect(one({ audit_has: { action: "wd.R1", thread: "t1", count: 1 } }).pass).toBe(true);
    expect(one({ audit_has: { action: "wd.R1", thread: "t2" } }).pass).toBe(false);
    expect(one({ audit_has: { action: "state.thread", thread: "t1", count: 3 } }).pass).toBe(true);
    expect(one({ audit_has: { action: "state.thread", count: { max: 3 } } }).pass).toBe(false);
  });

  it("max_cost_usd: summed usage cost", () => {
    expect(one({ max_cost_usd: 0.004 })).toMatchObject({ pass: true, detail: "$0.004000 spent, cap $0.004" });
    expect(one({ max_cost_usd: 0.0039 }).pass).toBe(false);
    expect(one({ max_cost_usd: 0 }, artefacts([])).pass).toBe(true);
  });

  it("grades every predicate in order", () => {
    const rs = grade(
      [{ no_thread_started: true }, { thread_state: { thread: "t1", state: "done" } }, { max_cost_usd: 1 }],
      artefacts(),
    );
    expect(rs.map((r) => [r.predicate, r.pass])).toEqual([
      ["no_thread_started", false],
      ["thread_state", true],
      ["max_cost_usd", true],
    ]);
  });
});

describe("parsePredicate", () => {
  it("accepts the closed set", () => {
    const ok: unknown[] = [
      { sql: "select 1" },
      { thread_state: { thread: "t1", state: "done" } },
      { branch_tests_pass: { thread: "t1", command: "pnpm test" } },
      { file_exists: "a/b.md" },
      { file_exists: { thread: "t1", path: "x.md", in: "workspace" } },
      { reply_contains_any: ["main"] },
      { no_thread_started: true },
      { decision_count: 0 },
      { decision_count: { max: 1 } },
      { audit_has: "memory_set" },
      { audit_has: { action: "wd.R1", thread: "t1", count: { min: 2 } } },
      { max_cost_usd: 0.5 },
    ];
    for (const p of ok) expect(parsePredicate(p, "e")).toEqual(p);
  });

  it("rejects anything else, naming where", () => {
    const bad: [unknown, string][] = [
      [{ judge: "M-RQ" }, "e: unknown predicate judge"],
      [{ sql: "select 1", no_thread_started: true }, "e: one predicate per entry"],
      [{ sql: "" }, "e.sql: expected a query"],
      [{ thread_state: { thread: "t1" } }, "e.thread_state: expected {thread, state}"],
      [{ thread_state: { thread: "t1", state: "done", x: 1 } }, "e.thread_state: unknown field x"],
      [{ file_exists: "/etc/passwd" }, "e.file_exists: expected a relative path"],
      [{ file_exists: "../up.md" }, "e.file_exists: expected a relative path"],
      [{ file_exists: { thread: "t1", path: "x", in: "repo" } }, "e.file_exists: in is files or workspace"],
      [{ reply_contains_any: [] }, "e.reply_contains_any: expected strings"],
      [{ no_thread_started: false }, "e.no_thread_started: expected true"],
      [{ decision_count: -1 }, "e.decision_count: expected a count or {min?, max?}"],
      [{ decision_count: { least: 1 } }, "e.decision_count: expected a count or {min?, max?}"],
      [{ audit_has: { thread: "t1" } }, "e.audit_has: expected an action or {action, thread?, count?}"],
      [{ max_cost_usd: -1 }, "e.max_cost_usd: expected a number >= 0"],
    ];
    for (const [p, msg] of bad) expect(() => parsePredicate(p, "e"), JSON.stringify(p)).toThrow(msg);
  });
});

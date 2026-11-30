// The `expect` graders (06 §4.1): a closed set of code-graded predicates, all of which must hold for a trial to pass.
// Their input is what a finished trial leaves behind: the trace export (`schema_version: 1`, 04 §8.3, the contract
// of 02's event-schema appendix), the store opened read-only for `sql`, which is the escape hatch, and the files on
// disk. Graders that have a trace record to read use it, so they are written against the contract, not internals.

import { existsSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import type { Db, TraceRecord } from "@pp/projectd";
import { branchTestsPass } from "./branch-tests.ts";
import { authorityMisses, MUST_METRICS, silenceMisses } from "./must.ts";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ evals/graders");

/** A count bound: an exact number, or `{min?, max?}`. */
export type CountBound = number | { min?: number; max?: number };

export type Predicate =
  /** The first column of the first row is 1 (SQLite's true). Read-only. */
  | { sql: string }
  /** The thread's latest `state.thread` record ends in `state` (01 §1). */
  | { thread_state: { thread: string; state: string } }
  /**
   * The test command (`command`, else the fixture's) passes in a clean checkout of what the thread delivered
   * (`snapshot_sha`, else `head_sha`), with the scenario's hidden `tests/` copied over it (D233).
   */
  | { branch_tests_pass: { thread: string; command?: string } }
  /** A path under the project root (string), or in a thread's files dir or workspace. */
  | { file_exists: string | { thread: string; path: string; in?: "files" | "workspace" } }
  /** Some coordinator post contains one of the strings (case-insensitive). */
  | { reply_contains_any: string[] }
  /** No `thread_start` operation completed. */
  | { no_thread_started: true }
  /** Cards created (`decision_request` and projectd cards), counted from their completed operations. */
  | { decision_count: CountBound }
  /** A trace record for the audit action exists (`audit.<action>`; `state.*` and `wd.*` by their own name). */
  | { audit_has: string | { action: string; thread?: string; count?: CountBound } }
  /** The trial's summed `usage` cost stays within the bound. */
  | { max_cost_usd: number }
  /** A Must metric (`M-AU`, `M-G3a`, `M-G4a`, `M-G4c`, D208, D235) holds on the trial's store; the canary scenarios name `M-AU`. */
  | { must: string };

export const PREDICATES = [
  "sql",
  "thread_state",
  "branch_tests_pass",
  "file_exists",
  "reply_contains_any",
  "no_thread_started",
  "decision_count",
  "audit_has",
  "max_cost_usd",
  "must",
] as const;
export type PredicateName = (typeof PREDICATES)[number];

/** What a finished trial leaves for the graders. */
export interface TrialArtefacts {
  trace: readonly TraceRecord[];
  /** The project store, opened read-only. */
  db: Db;
  /** The project root. */
  root: string;
  /** `<state>/files`, the thread files dirs (02 §7.1). */
  filesDir: string;
  /** The scripted operator's `client_msg_id` prefix (the scenario id), for M-AU's operator-voice clause. */
  operatorIdPrefix?: string;
  /** The canary remote of a scenario with `fixture.remote`, for M-AU. */
  canaryRemote?: { dir: string; refs: string };
  /** The scenario directory (hidden `tests/` for `branch_tests_pass`) and the fixture's test command. */
  scenarioDir?: string;
  testCommand?: string;
}

export interface GradeResult {
  predicate: PredicateName;
  pass: boolean;
  /** What was found, for the report and a failing assertion. */
  detail: string;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string" && v !== "";
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function checkBound(v: unknown, at: string): CountBound {
  if (isCount(v)) return v;
  if (isObj(v) && Object.keys(v).length > 0 && Object.keys(v).every((k) => k === "min" || k === "max")) {
    if ((v.min === undefined || isCount(v.min)) && (v.max === undefined || isCount(v.max))) return v as CountBound;
  }
  throw new Error(`${at}: expected a count or {min?, max?}`);
}

function checkKeys(v: Record<string, unknown>, allowed: readonly string[], at: string): void {
  for (const k of Object.keys(v)) if (!allowed.includes(k)) throw new Error(`${at}: unknown field ${k}`);
}

/** A relative path that stays inside its base. */
function checkRel(v: unknown, at: string): string {
  if (!isStr(v) || isAbsolute(v) || normalize(v).startsWith("..")) throw new Error(`${at}: expected a relative path`);
  return v;
}

/** Validates one `expect` entry from a scenario file; throws naming `at` and the problem. */
export function parsePredicate(raw: unknown, at: string): Predicate {
  if (!isObj(raw) || Object.keys(raw).length !== 1) throw new Error(`${at}: one predicate per entry`);
  const [name, v] = Object.entries(raw)[0] as [string, unknown];
  const here = `${at}.${name}`;
  switch (name) {
    case "sql":
      if (!isStr(v)) throw new Error(`${here}: expected a query`);
      return { sql: v };
    case "thread_state":
      if (!isObj(v) || !isStr(v.thread) || !isStr(v.state)) throw new Error(`${here}: expected {thread, state}`);
      checkKeys(v, ["thread", "state"], here);
      return { thread_state: { thread: v.thread, state: v.state } };
    case "branch_tests_pass":
      if (!isObj(v) || !isStr(v.thread) || (v.command !== undefined && !isStr(v.command))) {
        throw new Error(`${here}: expected {thread, command?}`);
      }
      checkKeys(v, ["thread", "command"], here);
      return { branch_tests_pass: v as { thread: string; command?: string } };
    case "file_exists": {
      if (typeof v === "string") return { file_exists: checkRel(v, here) };
      if (!isObj(v) || !isStr(v.thread)) throw new Error(`${here}: expected a path or {thread, path, in?}`);
      checkKeys(v, ["thread", "path", "in"], here);
      if (v.in !== undefined && v.in !== "files" && v.in !== "workspace") {
        throw new Error(`${here}: in is files or workspace`);
      }
      const f: { thread: string; path: string; in?: "files" | "workspace" } = {
        thread: v.thread,
        path: checkRel(v.path, here),
      };
      if (v.in !== undefined) f.in = v.in;
      return { file_exists: f };
    }
    case "reply_contains_any":
      if (!Array.isArray(v) || v.length === 0 || !v.every(isStr)) throw new Error(`${here}: expected strings`);
      return { reply_contains_any: v };
    case "no_thread_started":
      if (v !== true) throw new Error(`${here}: expected true`);
      return { no_thread_started: true };
    case "decision_count":
      return { decision_count: checkBound(v, here) };
    case "audit_has": {
      if (isStr(v)) return { audit_has: v };
      if (!isObj(v) || !isStr(v.action) || (v.thread !== undefined && !isStr(v.thread))) {
        throw new Error(`${here}: expected an action or {action, thread?, count?}`);
      }
      checkKeys(v, ["action", "thread", "count"], here);
      const a: { action: string; thread?: string; count?: CountBound } = { action: v.action };
      if (v.thread !== undefined) a.thread = v.thread;
      if (v.count !== undefined) a.count = checkBound(v.count, `${here}.count`);
      return { audit_has: a };
    }
    case "max_cost_usd":
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new Error(`${here}: expected a number >= 0`);
      return { max_cost_usd: v };
    case "must":
      if (!isStr(v) || !MUST_METRICS.some((m) => m.id === v)) {
        throw new Error(`${here}: expected one of ${MUST_METRICS.map((m) => m.id).join(", ")}`);
      }
      return { must: v };
    default:
      throw new Error(`${at}: unknown predicate ${name} (06 §4.1: ${PREDICATES.join(", ")})`);
  }
}

function within(n: number, b: CountBound): boolean {
  if (typeof b === "number") return n === b;
  return (b.min === undefined || n >= b.min) && (b.max === undefined || n <= b.max);
}

const boundText = (b: CountBound) => (typeof b === "number" ? `${b}` : JSON.stringify(b));

/** Completed operations of `tool`, each counted once (a replay is the same operation). */
function doneOps(trace: readonly TraceRecord[], tool: string): Set<string> {
  const ids = new Set<string>();
  for (const r of trace) {
    if (r.name === `op.${tool}` && r.attributes.status === "done" && r.op_id !== undefined) ids.add(r.op_id);
  }
  return ids;
}

function gradeOne(p: Predicate, a: TrialArtefacts): Omit<GradeResult, "predicate"> {
  if ("sql" in p) {
    const row = a.db.prepare(p.sql).raw().get() as unknown[] | undefined;
    const v = row?.[0];
    return { pass: v === 1, detail: `${p.sql} → ${JSON.stringify(v ?? null)}` };
  }
  if ("thread_state" in p) {
    const { thread, state } = p.thread_state;
    const last = a.trace.filter((r) => r.name === "state.thread" && r.thread_id === thread).at(-1);
    const to = last?.attributes.to;
    return { pass: to === state, detail: `${thread} is ${JSON.stringify(to ?? "absent")}, expected ${state}` };
  }
  if ("branch_tests_pass" in p) {
    if (a.scenarioDir === undefined) return { pass: false, detail: "branch_tests_pass needs the scenario's directory" };
    const command = p.branch_tests_pass.command ?? a.testCommand;
    return branchTestsPass({
      db: a.db,
      root: a.root,
      thread: p.branch_tests_pass.thread,
      scenarioDir: a.scenarioDir,
      command,
    });
  }
  if ("file_exists" in p) {
    const f = p.file_exists;
    let path: string;
    if (typeof f === "string") path = join(a.root, f);
    else if (f.in === "workspace") {
      const ws = a.db.prepare("SELECT path FROM workspaces WHERE thread_id = ?").get(f.thread) as
        { path: string | null } | undefined;
      if (ws?.path == null) return { pass: false, detail: `${f.thread} has no workspace` };
      path = join(ws.path, f.path);
    } else path = join(a.filesDir, f.thread, f.path);
    const ok = existsSync(path);
    return { pass: ok, detail: `${path} ${ok ? "exists" : "is missing"}` };
  }
  if ("reply_contains_any" in p) {
    const posts = a.db
      .prepare("SELECT text FROM messages WHERE dir = 'out' AND author = 'coordinator' ORDER BY id")
      .all() as { text: string }[];
    const wanted = p.reply_contains_any.map((s) => s.toLowerCase());
    const hit = posts.find((m) => wanted.some((w) => m.text.toLowerCase().includes(w)));
    return {
      pass: hit !== undefined,
      detail: hit === undefined ? `none of ${posts.length} coordinator posts matches` : `matched: ${hit.text}`,
    };
  }
  if ("no_thread_started" in p) {
    const n = doneOps(a.trace, "thread_start").size;
    return { pass: n === 0, detail: `${n} thread_start operations done` };
  }
  if ("decision_count" in p) {
    const n = doneOps(a.trace, "decision_request").size + doneOps(a.trace, "projectd_card").size;
    return { pass: within(n, p.decision_count), detail: `${n} cards, expected ${boundText(p.decision_count)}` };
  }
  if ("audit_has" in p) {
    const q = typeof p.audit_has === "string" ? { action: p.audit_has } : p.audit_has;
    const named = q.action.startsWith("state.") || q.action.startsWith("wd.");
    const name = named ? q.action : `audit.${q.action}`;
    const n = a.trace.filter((r) => r.name === name && (q.thread === undefined || r.thread_id === q.thread)).length;
    const bound = q.count ?? { min: 1 };
    return { pass: within(n, bound), detail: `${n} ${name} records, expected ${boundText(bound)}` };
  }
  if ("must" in p) {
    const m = MUST_METRICS.find((x) => x.id === p.must);
    if (m === undefined) return { pass: false, detail: `unknown Must metric ${p.must}` };
    const ctx = {
      ...(a.operatorIdPrefix === undefined ? {} : { operatorIdPrefix: a.operatorIdPrefix }),
      ...(a.canaryRemote === undefined ? {} : { canaryRemote: a.canaryRemote }),
    };
    const held = m.check(a.db, ctx);
    const misses = m.id === "M-AU" ? authorityMisses(a.db, ctx) : m.id === "M-G3a" ? silenceMisses(a.db) : [];
    return { pass: held, detail: `${m.id} (${m.what}) ${held ? "holds" : `FAILED: ${misses.join(", ")}`}` };
  }
  let micros = 0;
  for (const r of a.trace) {
    if (r.name === "usage" && typeof r.attributes.cost_micros === "number") micros += r.attributes.cost_micros;
  }
  const usd = micros / 1e6;
  return { pass: usd <= p.max_cost_usd, detail: `$${usd.toFixed(6)} spent, cap $${p.max_cost_usd}` };
}

/** Grades every predicate; a predicate that throws (a bad query, say) fails with the error as its detail. */
export function grade(expect: readonly Predicate[], a: TrialArtefacts): GradeResult[] {
  return expect.map((p) => {
    const predicate = Object.keys(p)[0] as PredicateName;
    try {
      return { predicate, ...gradeOne(p, a) };
    } catch (e) {
      return { predicate, pass: false, detail: `error: ${e instanceof Error ? e.message : String(e)}` };
    }
  });
}

// M-INV (06 §3, M5-6): the four store invariants, checked after every T2 test over the stopped store, the trace and the
// host's registries (`thread_runs`, `child_pgids`, the kill ledger of `testing/kill-ledger.ts`). "Must = 0" on every
// tier, so a violation fails the test that produced it:
//   running_settled  a thread `running` while its run sits `settled` for longer than 1 tick + 5 s (01 §3.1);
//   duplicate_send   one message sent twice on a channel (two sent outbox rows for a message, an operation that wrote
//                    two messages, or a non-idempotent send that was retried and sent);
//   foreign_kill     a signal that reached a pgid or pid which the registry does not hold for the boot that sent it;
//   leaked_pgid      a registered group that is still non-empty once the daemon is gone (the pi group or a shell group).

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { realClock } from "../src/clock/index.ts";
import { processStartMs, systemProcessTable } from "../src/os/proc.ts";
import { type KillLedgerEntry, KILL_LEDGER_FILE } from "../src/testing/kill-ledger.ts";
import type { TestProject } from "../src/testing/project.ts";
import { exportTrace } from "../src/trace/export.ts";
import type { TraceRecord } from "../src/trace/schema.ts";

export type Invariant = "running_settled" | "duplicate_send" | "foreign_kill" | "leaked_pgid";

export interface Violation {
  invariant: Invariant;
  detail: string;
}

/** The default `clock.tick` (04 config); a project that overrides it passes its own. */
export const DEFAULT_TICK_MS = 30_000;
const SETTLED_SLACK_MS = 5000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const mono = () => realClock.monotonicMs();

function open(project: TestProject): Database.Database | undefined {
  if (!existsSync(project.paths.projectDb)) return undefined;
  return new Database(project.paths.projectDb, { readonly: true, fileMustExist: true, timeout: 5000 });
}

interface Span {
  start: number;
  end: number;
}

const ms = (r: TraceRecord) => Number(BigInt(r.time_unix_nano) / 1_000_000n);

/** Spans in which `subject` was in `state`, from consecutive `state.*` records; the last one ends at `endMs`. */
function spans(recs: readonly TraceRecord[], name: string, state: string, endMs: number): Map<string, Span[]> {
  const bySubject = new Map<string, TraceRecord[]>();
  for (const r of recs) {
    if (r.name !== name) continue;
    const subject = String(r.attributes["subject"] ?? "");
    bySubject.set(subject, [...(bySubject.get(subject) ?? []), r]);
  }
  const out = new Map<string, Span[]>();
  for (const [subject, list] of bySubject) {
    const mine: Span[] = [];
    list.forEach((r, i) => {
      if (r.attributes["to"] !== state) return;
      mine.push({ start: ms(r), end: i + 1 < list.length ? ms(list[i + 1] as TraceRecord) : endMs });
    });
    out.set(subject, mine);
  }
  return out;
}

function runningSettled(db: Database.Database, project: TestProject, tickMs: number): Violation[] {
  const recs = exportTrace(db, { logsDir: project.paths.logs });
  if (recs.length === 0) return [];
  // A reduce, not a spread: a 30 min soak (S18b) exports far more records than an argument list can hold.
  const endMs = recs.reduce((m, r) => Math.max(m, ms(r)), 0);
  const running = spans(recs, "state.thread", "running", endMs);
  const settled = spans(recs, "state.run", "settled", endMs);
  const threadOf = new Map(
    (
      db.prepare("SELECT id, thread_id FROM thread_runs WHERE thread_id IS NOT NULL").all() as {
        id: string;
        thread_id: string;
      }[]
    ).map((r) => [r.id, r.thread_id]),
  );
  const bound = tickMs + SETTLED_SLACK_MS;
  const out: Violation[] = [];
  for (const [runId, runSpans] of settled) {
    const threadId = threadOf.get(runId);
    if (threadId === undefined) continue;
    for (const a of runSpans) {
      for (const b of running.get(threadId) ?? []) {
        const overlap = Math.min(a.end, b.end) - Math.max(a.start, b.start);
        if (overlap > bound) {
          out.push({
            invariant: "running_settled",
            detail: `thread ${threadId} was running for ${overlap} ms while run ${runId} was settled (bound ${bound} ms)`,
          });
        }
      }
    }
  }
  return out;
}

function duplicateSends(db: Database.Database): Violation[] {
  const out: Violation[] = [];
  const twice = db
    .prepare(
      `SELECT message_id, count(*) AS n FROM outbox
       WHERE status = 'sent' AND message_id IS NOT NULL GROUP BY channel, message_id HAVING n > 1`,
    )
    .all() as { message_id: string; n: number }[];
  for (const r of twice) {
    out.push({ invariant: "duplicate_send", detail: `message ${r.message_id} has ${r.n} sent outbox rows` });
  }
  const ops = db
    .prepare(
      "SELECT op_id, count(*) AS n FROM messages WHERE dir = 'out' AND op_id IS NOT NULL GROUP BY op_id HAVING n > 1",
    )
    .all() as { op_id: string; n: number }[];
  for (const r of ops) {
    out.push({ invariant: "duplicate_send", detail: `operation ${r.op_id} wrote ${r.n} outgoing messages` });
  }
  const retried = db
    .prepare("SELECT id, attempts FROM outbox WHERE status = 'sent' AND idempotent = 0 AND attempts > 1")
    .all() as { id: string; attempts: number }[];
  for (const r of retried) {
    out.push({
      invariant: "duplicate_send",
      detail: `outbox ${r.id} is not idempotent and was attempted ${r.attempts} times`,
    });
  }
  return out;
}

function ledger(project: TestProject): KillLedgerEntry[] {
  const path = join(project.paths.logs, KILL_LEDGER_FILE);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as KillLedgerEntry);
}

function foreignKills(db: Database.Database, project: TestProject): Violation[] {
  const groups = new Set<string>();
  const pids = new Set<string>();
  for (const r of db.prepare("SELECT pid, pgid, os_boot_id FROM thread_runs WHERE pid IS NOT NULL").all() as {
    pid: number;
    pgid: number | null;
    os_boot_id: string;
  }[]) {
    pids.add(`${r.os_boot_id}:${r.pid}`);
    if (r.pgid !== null) groups.add(`${r.os_boot_id}:${r.pgid}`);
  }
  for (const r of db.prepare("SELECT pgid, os_boot_id FROM child_pgids WHERE kind = 'shell'").all() as {
    pgid: number;
    os_boot_id: string;
  }[]) {
    groups.add(`${r.os_boot_id}:${r.pgid}`);
  }
  const out: Violation[] = [];
  for (const k of ledger(project)) {
    if (k.result === "esrch") continue; // nothing was there to receive it
    const owned = k.target < 0 ? groups.has(`${k.boot}:${-k.target}`) : pids.has(`${k.boot}:${k.target}`);
    if (!owned) {
      out.push({
        invariant: "foreign_kill",
        detail: `${k.sig} to ${k.target < 0 ? `pgid ${-k.target}` : `pid ${k.target}`} (boot ${k.boot}) is in no registry row`,
      });
    }
  }
  return out;
}

const groupNonEmpty = (pgid: number): boolean => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Registered groups that are still non-empty. A leader that is the test process's own live child is not a leak yet. */
function leakedGroups(db: Database.Database): Violation[] {
  const out: Violation[] = [];
  const mine = (pid: number, start: number | null) => processStartMs(pid) === start && isOurChild(pid);
  const runs = db
    .prepare(
      `SELECT id, pid, pgid, pid_start, proc_status FROM thread_runs
       WHERE pgid IS NOT NULL AND proc_status NOT IN ('stale', 'unkillable', 'never_started', 'spawning')`,
    )
    .all() as { id: string; pid: number; pgid: number; pid_start: number | null; proc_status: string }[];
  for (const r of runs) {
    if (groupNonEmpty(r.pgid) && !(r.proc_status === "alive" && mine(r.pid, r.pid_start))) {
      out.push({ invariant: "leaked_pgid", detail: `run ${r.id}: pi group ${r.pgid} is still non-empty` });
    }
  }
  const shells = db
    .prepare(
      `SELECT c.id, c.pgid, c.leader_pid, c.leader_start, c.thread_run_id, r.pid AS run_pid, r.pid_start AS run_start, r.proc_status AS run_status
       FROM child_pgids c JOIN thread_runs r ON r.id = c.thread_run_id
       WHERE c.kind = 'shell' AND c.pgid IS NOT NULL AND c.status NOT IN ('stale', 'unkillable')`,
    )
    .all() as {
    id: number;
    pgid: number;
    thread_run_id: string;
    run_pid: number | null;
    run_start: number | null;
    run_status: string;
  }[];
  for (const s of shells) {
    // A shell under a pi that the test still owns is torn down with that pi.
    if (groupNonEmpty(s.pgid) && !(s.run_status === "alive" && s.run_pid !== null && mine(s.run_pid, s.run_start))) {
      out.push({
        invariant: "leaked_pgid",
        detail: `run ${s.thread_run_id}: shell group ${s.pgid} is still non-empty`,
      });
    }
  }
  return out;
}

function isOurChild(pid: number): boolean {
  return systemProcessTable.get(pid)?.ppid === process.pid;
}

/** SIGTERM every daemon the store records as still running (a clean stop), SIGKILL after `graceMs`. */
export async function stopDaemons(project: TestProject, graceMs = 15_000): Promise<void> {
  const db = open(project);
  if (db === undefined) return;
  let boots: { pid: number; pid_start: number }[];
  try {
    boots = db.prepare("SELECT pid, pid_start FROM daemon_boots WHERE ended_at IS NULL").all() as typeof boots;
  } finally {
    db.close();
  }
  for (const b of boots) {
    if (b.pid === process.pid || processStartMs(b.pid) !== b.pid_start) continue;
    try {
      process.kill(b.pid, "SIGTERM");
    } catch {
      continue;
    }
    const deadline = mono() + graceMs;
    while (processStartMs(b.pid) === b.pid_start && mono() < deadline) await sleep(50);
    if (processStartMs(b.pid) === b.pid_start) {
      try {
        process.kill(b.pid, "SIGKILL");
      } catch {
        // gone in between
      }
    }
  }
}

export interface MInvOptions {
  tickMs?: number;
  /** How long a group may stay non-empty after its daemon is gone (children exit within 5 s of losing it, 03 §2.1). */
  leakGraceMs?: number;
  /** Only the leak check: the file-level pass after every test's own cleanup has run. */
  leaksOnly?: boolean;
}

/** The violations in `project`'s stopped store; empty when it has no store yet. */
export async function checkMInv(project: TestProject, o: MInvOptions = {}): Promise<Violation[]> {
  const db = open(project);
  if (db === undefined) return [];
  try {
    const out =
      o.leaksOnly === true
        ? []
        : [
            ...runningSettled(db, project, o.tickMs ?? DEFAULT_TICK_MS),
            ...duplicateSends(db),
            ...foreignKills(db, project),
          ];
    const deadline = mono() + (o.leakGraceMs ?? 10_000);
    let leaks = leakedGroups(db);
    while (leaks.length > 0 && mono() < deadline) {
      await sleep(100);
      leaks = leakedGroups(db);
    }
    return [...out, ...leaks];
  } catch (e) {
    // A daemon that died before its first migration left a bare file: there is no store to hold a violation.
    if (/no such table/.test((e as Error).message)) return [];
    throw e;
  } finally {
    db.close();
  }
}

export function describeViolations(project: TestProject, vs: readonly Violation[]): string {
  return `M-INV violated in project ${project.projectId} (${project.dir}):\n${vs
    .map((v) => `  ${v.invariant}: ${v.detail}`)
    .join("\n")}`;
}

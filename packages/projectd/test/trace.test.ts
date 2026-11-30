// M3-10 (T1): usage rows, `run_stamp`, and the ordered `schema_version: 1` trace export (04 §7.3, §8.3; 02 §11).

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openProjectDb } from "../src/store/db.ts";
import { FakeClock } from "../src/testing/clock.ts";
import { exportTrace, traceJsonl, unixNano } from "../src/trace/export.ts";
import { auditOpReplay, auditRung, auditStateChange, type TraceRecord } from "../src/trace/schema.ts";
import { canonicalJson } from "../src/canonical.ts";
import { readLimitsSnapshot, readRunStamp, writeRunStamp } from "../src/trace/stamp.ts";
import { recordTurnUsage, usageTotals } from "../src/trace/usage.ts";
import { writeAudit } from "../src/audit/audit.ts";
import { PI_PIN } from "../src/version.ts";
import { tempDir } from "./helpers.ts";
import { deliver, seedBoot, seedDispatch, seedEvent, seedRun, seedThread } from "./trace-fixture.ts";

const LIMITS = { watchdog: { idle_base: "90s", factor: 2 }, cost: { thread_cap: 5 } };
const T0 = Date.UTC(2026, 10, 29, 12);

function store() {
  const dir = tempDir();
  const clock = new FakeClock({ wallMs: T0 });
  const { db } = openProjectDb(join(dir, "project.db"), join(dir, "backups"), clock);
  db.prepare("INSERT INTO meta (k, v) VALUES ('project_id', 'p1')").run();
  const boot = seedBoot(db, clock);
  return { dir, clock, db, boot };
}

const u = (input: number, cost: number) => ({
  input_tokens: input,
  output_tokens: 10,
  cache_tokens: 3,
  cost_micros: cost,
});

describe("usage rows (01 §7, R-E5)", () => {
  it("one row per turn_end, numbered per dispatch, with dispatches.turns and the thread taken from the owner", () => {
    const { db, clock, boot } = store();
    seedThread(db, clock, "t1", 1);
    seedRun(db, clock, "RC", null, boot);
    seedRun(db, clock, "RT", "t1", boot);
    seedEvent(db, clock, { id: "E1", target: "coordinator", kind: "operator_message", origin: "operator" });
    seedEvent(db, clock, { id: "E2", target: "t1", kind: "brief", origin: "coordinator" });
    seedDispatch(db, clock, { id: "D1", runId: "RC", owner: "coordinator", runGen: 1, scopeEventId: "E1" });
    seedDispatch(db, clock, { id: "D2", runId: "RT", owner: "t1", runGen: 1, scopeEventId: "E2" });

    const a = recordTurnUsage(db, clock, { dispatchId: "D1", usage: u(100, 1000) });
    clock.advance(1000);
    const b = recordTurnUsage(db, clock, { dispatchId: "D1", usage: u(200, 2000), pool: "operator_reserve" });
    const c = recordTurnUsage(db, clock, { dispatchId: "D2", usage: u(400, 4000) });
    expect([a.turn, a.thread_id, b.turn, b.pool, c.turn, c.thread_id]).toEqual([
      1,
      null,
      2,
      "operator_reserve",
      1,
      "t1",
    ]);
    expect(db.prepare("SELECT id, turns FROM dispatches ORDER BY id").all()).toEqual([
      { id: "D1", turns: 2 },
      { id: "D2", turns: 1 },
    ]);
    expect(() => recordTurnUsage(db, clock, { dispatchId: "nope", usage: u(1, 1) })).toThrow(/unknown dispatch/);

    expect(usageTotals(db, { runId: "RC" })).toEqual({
      turns: 2,
      input_tokens: 300,
      output_tokens: 20,
      cache_tokens: 6,
      cost_micros: 3000,
    });
    expect(usageTotals(db, { threadId: "t1" }).cost_micros).toBe(4000);
    expect(usageTotals(db, { sinceMs: T0 }).cost_micros).toBe(6000); // strictly after T0, like the 24 h window
    expect(usageTotals(db, { sinceMs: 0, pool: "operator_reserve" }).cost_micros).toBe(2000);
    expect(usageTotals(db, { runId: "none" })).toEqual({
      turns: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_tokens: 0,
      cost_micros: 0,
    });
  });

  it("attributes a dispatch's cost to the operator message it delivered (R-E5)", () => {
    const { db, clock, boot } = store();
    seedRun(db, clock, "RC", null, boot);
    db.prepare(
      "INSERT INTO messages (id, dir, channel, author, text, created_at) VALUES ('M1', 'in', 'cli', 'operator', 'hi', ?)",
    ).run(T0);
    seedEvent(db, clock, {
      id: "E1",
      target: "coordinator",
      kind: "operator_message",
      origin: "operator",
      messageId: "M1",
    });
    seedDispatch(db, clock, { id: "D1", runId: "RC", owner: "coordinator", runGen: 1, scopeEventId: "E1" });
    deliver(db, clock, "E1", "D1");
    recordTurnUsage(db, clock, { dispatchId: "D1", usage: u(100, 1500) });
    expect(usageTotals(db, { messageId: "M1" }).cost_micros).toBe(1500);
    expect(usageTotals(db, { messageId: "M2" }).cost_micros).toBe(0);
  });
});

describe("run_stamp (04 §7.3, R-E10)", () => {
  it("writes the audit row with room for prompt hashes and stores the limits snapshot once per hash", () => {
    const { db, clock } = store();
    const s1 = writeRunStamp(db, clock, { runId: "R1", model: "pp-faux/faux-1", limits: LIMITS, configRevision: 3 });
    const reordered = { cost: { thread_cap: 5 }, watchdog: { factor: 2, idle_base: "90s" } };
    const s2 = writeRunStamp(db, clock, {
      runId: "R2",
      model: "pp-faux/faux-1",
      limits: reordered,
      configRevision: 3,
      runGen: 2,
      thinking: "low",
      instructionsHash: "ih",
      rolePromptHash: "rp",
      promptHashes: { "coordinator.md": "aa", "resume.md": "bb" },
      pkgSha: "abc123",
    });
    expect(s1.limits_snapshot_hash).toBe(s2.limits_snapshot_hash);
    expect(s1).toEqual({
      pkg_version: expect.any(String) as unknown,
      pkg_sha: null,
      pi_version: PI_PIN,
      build: "test",
      role_prompt_hash: null,
      prompt_hashes: {},
      instructions_hash: null,
      capabilities_hash: null,
      model: "pp-faux/faux-1",
      thinking: null,
      limits_snapshot_hash: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
      config_revision: 3,
    });
    expect(readRunStamp(db, "R2")).toEqual(s2);
    expect(s2.prompt_hashes).toEqual({ "coordinator.md": "aa", "resume.md": "bb" });
    expect(readRunStamp(db, "R9")).toBeUndefined();
    expect(readLimitsSnapshot(db, s1.limits_snapshot_hash)).toEqual(LIMITS);
    expect(db.prepare("SELECT count(*) AS n FROM meta WHERE k LIKE 'limits:%'").get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT subject, run_gen FROM audit WHERE action = 'run_stamp' ORDER BY id").all()).toEqual([
      { subject: "R1", run_gen: null },
      { subject: "R2", run_gen: 2 },
    ]);
  });

  it("canonical JSON sorts keys at every depth and keeps array order", () => {
    expect(canonicalJson({ b: [2, 1, { d: 1, c: null }], a: "x" })).toBe('{"a":"x","b":[2,1,{"c":null,"d":1}]}');
  });
});

/** A coordinator answer and a thread start, written the way the M3 writers will write them. */
function scenario() {
  const s = store();
  const { db, clock, boot, dir } = s;
  const logs = join(dir, "logs");
  mkdirSync(logs);
  seedThread(db, clock, "t1", 1);
  seedRun(db, clock, "RC", null, boot);
  seedRun(db, clock, "RT", "t1", boot);
  writeRunStamp(db, clock, { runId: "RC", model: "pp-faux/faux-1", limits: LIMITS, configRevision: 0 });
  writeRunStamp(db, clock, { runId: "RT", model: "pp-faux/faux-2", limits: LIMITS, configRevision: 0 });
  db.prepare(
    "INSERT INTO messages (id, dir, channel, author, text, created_at) VALUES ('M1', 'in', 'cli', 'operator', 'secret question', ?)",
  ).run(clock.wallMs());
  seedEvent(db, clock, {
    id: "E1",
    target: "coordinator",
    kind: "operator_message",
    origin: "operator",
    messageId: "M1",
  });
  seedDispatch(db, clock, { id: "D1", runId: "RC", owner: "coordinator", runGen: 1, scopeEventId: "E1" });
  deliver(db, clock, "E1", "D1");
  auditStateChange(db, clock, {
    machine: "coordinator",
    subject: "coordinator",
    from: "idle",
    to: "dispatching",
    cause: null,
    runGen: 1,
  });

  clock.advance(10);
  const rpc = [
    { seq: 0, ts_mono: 10, ts_wall: clock.wallMs(), dir: "out", type: "prompt", id: "r1", bytes: 99 },
    { seq: 1, ts_mono: 10, ts_wall: clock.wallMs(), dir: "in", type: "agent_start", bytes: 20 },
    {
      seq: 2,
      ts_mono: 10,
      ts_wall: clock.wallMs(),
      dir: "in",
      type: "turn_end",
      role: "assistant",
      stopReason: "toolUse",
      usage: u(100, 1000),
      bytes: 400,
    },
  ];
  writeFileSync(join(logs, "rpc-RC.jsonl"), rpc.map((l) => `${JSON.stringify(l)}\n`).join("") + '{"torn');
  recordTurnUsage(db, clock, { dispatchId: "D1", usage: u(100, 1000) });

  clock.advance(5);
  const now = clock.wallMs();
  db.prepare(
    `INSERT INTO operations (id, scope, dispatch_id, run_gen, actor, tool, class, identity_digest, args_digest, args,
       status, created_at, completed_at)
     VALUES ('O1', 'E1', 'D1', 1, 'coordinator', 'reply', 'db', 'i', 'a', '{"text":"secret answer"}', 'done', ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO messages (id, dir, channel, author, kind, text, event_id, op_id, created_at)
     VALUES ('M2', 'out', 'cli', 'coordinator', 'chat', 'secret answer', 'E1', 'O1', ?)`,
  ).run(now);
  db.prepare(
    `INSERT INTO outbox (id, channel, message_id, body, idempotent, status, attempts, next_attempt_at, created_at)
     VALUES ('X1', 'ntfy', 'M2', 'secret answer', 1, 'pending', 0, ?, ?)`,
  ).run(now, now);
  db.prepare("UPDATE events SET status = 'acked', acked_at = ?, ack_op_id = 'O1' WHERE id = 'E1'").run(now);
  db.prepare("UPDATE deliveries SET outcome = 'acked' WHERE event_id = 'E1'").run();

  clock.advance(5);
  auditOpReplay(db, clock, { opId: "O1", actor: "coordinator", runGen: 1 });
  db.prepare("UPDATE outbox SET status = 'sent', attempts = 1, sent_at = ? WHERE id = 'X1'").run(clock.wallMs());
  seedEvent(db, clock, { id: "E2", target: "t1", kind: "brief", origin: "coordinator" });
  seedDispatch(db, clock, { id: "D2", runId: "RT", owner: "t1", runGen: 1, scopeEventId: "E2" });
  deliver(db, clock, "E2", "D2");
  auditStateChange(db, clock, {
    machine: "thread",
    subject: "t1",
    from: "ready",
    to: "running",
    cause: null,
    runGen: 1,
  });
  auditStateChange(db, clock, { machine: "run", subject: "RT", from: "dispatching", to: "streaming", cause: null });

  clock.advance(5);
  recordTurnUsage(db, clock, { dispatchId: "D2", usage: u(300, 3000) });
  auditRung(db, clock, { rung: "R4", subject: "t1", runGen: 1, successor: "resume", detail: { idle_ms: 180000 } });
  writeAudit(db, clock, { actor: "projectd", action: "clock_gap", detail: { kind: "stall", dm_ms: 1, dw_ms: 2 } });
  return { ...s, logs };
}

/** A table row whose first cell names `name` (several names may share a row). */
const rowNaming = (name: string) => new RegExp(`\\n\\| [^|\\n]*\`${name.replace(/[.<>]/g, (c) => `\\${c}`)}\``);

const ordered = (rs: readonly TraceRecord[]) =>
  rs.every((r, i) => {
    const p = rs[i - 1];
    if (p === undefined) return r.seq === 0;
    const [a, b] = [BigInt(p.time_unix_nano), BigInt(r.time_unix_nano)];
    return r.seq === p.seq + 1 && (a < b || a === b);
  });

describe("trace export (04 §8.3, R-E3)", () => {
  it("merges every source into one schema_version 1 stream ordered by (time_unix_nano, seq)", () => {
    const { db, logs } = scenario();
    const rs = exportTrace(db, { logsDir: logs });
    expect(ordered(rs)).toBe(true);
    expect(rs.every((r) => r.schema_version === 1 && r.project_id === "p1")).toBe(true);
    expect(rs.map((r) => `${BigInt(r.time_unix_nano) / 1_000_000n - BigInt(T0)} ${r.name}`)).toEqual([
      "0 event.queued",
      "0 event.delivered",
      "0 audit.run_stamp",
      "0 audit.run_stamp",
      "0 state.coordinator",
      "10 rpc.prompt",
      "10 rpc.agent_start",
      "10 rpc.turn_end",
      "10 usage",
      "15 op.reply",
      "15 op.reply",
      "15 event.acked",
      "15 message.out",
      "15 outbox.pending",
      "20 event.queued",
      "20 event.delivered",
      "20 outbox.sent",
      "20 op.reply",
      "20 state.thread",
      "20 state.run",
      "25 usage",
      "25 wd.R4",
      "25 audit.clock_gap",
    ]);
    const byName = (n: string) => rs.filter((r) => r.name === n);
    expect(byName("usage")[0]).toMatchObject({
      run_id: "RC",
      run_gen: 1,
      dispatch_id: "D1",
      attributes: {
        input_tokens: 100,
        output_tokens: 10,
        cache_tokens: 3,
        cost_micros: 1000,
        model: "pp-faux/faux-1",
        turn: 1,
        pool: "normal",
      },
    });
    expect(byName("usage")[1]).toMatchObject({
      thread_id: "t1",
      run_id: "RT",
      attributes: { model: "pp-faux/faux-2" },
    });
    expect(byName("op.reply").map((r) => [r.attributes["status"], r.attributes["replayed"]])).toEqual([
      ["pending", false],
      ["done", false],
      ["done", true],
    ]);
    expect(byName("op.reply")[1]).toMatchObject({
      op_id: "O1",
      event_id: "E1",
      dispatch_id: "D1",
      run_id: "RC",
      run_gen: 1,
    });
    expect(byName("event.delivered")[0]).toMatchObject({
      event_id: "E1",
      dispatch_id: "D1",
      run_id: "RC",
      attributes: { kind: "operator_message", origin: "operator", mode: "initial", outcome: "acked" },
    });
    expect(byName("event.acked")[0]).toMatchObject({ event_id: "E1", op_id: "O1" });
    expect(byName("state.thread")[0]).toMatchObject({
      thread_id: "t1",
      run_gen: 1,
      attributes: { from: "ready", to: "running", cause: null, actor: "projectd", subject: "t1" },
    });
    expect(byName("state.run")[0]).toMatchObject({ run_id: "RT", thread_id: "t1" });
    expect(byName("wd.R4")[0]).toMatchObject({ thread_id: "t1", attributes: { successor: "resume", idle_ms: 180000 } });
    expect(byName("rpc.turn_end")[0]).toMatchObject({
      run_id: "RC",
      attributes: { rpc_seq: 2, dir: "in", usage: u(100, 1000), stopReason: "toolUse" },
    });
    expect(byName("message.out")[0]).toMatchObject({ event_id: "E1", op_id: "O1", attributes: { kind: "chat" } });
    expect(byName("outbox.sent")[0]?.attributes).toEqual({
      channel: "ntfy",
      outbox_id: "X1",
      message_id: "M2",
      attempts: 1,
    });
  });

  it("carries ids and codes, never content", () => {
    const { db, logs } = scenario();
    const out = traceJsonl(exportTrace(db, { logsDir: logs }));
    expect(out).not.toMatch(/secret|brief text/);
    const lines = out.trimEnd().split("\n");
    expect(lines.map((l) => (JSON.parse(l) as TraceRecord).seq)).toEqual(lines.map((_, i) => i));
    expect(out.endsWith("\n")).toBe(true);
  });

  it("filters by run, thread and since; seq restarts at 0 in each export", () => {
    const { db, logs } = scenario();
    const run = exportTrace(db, { logsDir: logs, filter: { runId: "RC" } });
    expect(new Set(run.map((r) => r.run_id))).toEqual(new Set(["RC"]));
    expect(run.map((r) => r.name)).toContain("rpc.turn_end");
    expect(ordered(run)).toBe(true);
    const thread = exportTrace(db, { logsDir: logs, filter: { threadId: "t1" } });
    expect(thread.map((r) => r.name)).toEqual([
      "audit.run_stamp",
      "event.queued",
      "event.delivered",
      "state.thread",
      "state.run",
      "usage",
      "wd.R4",
    ]);
    const since = exportTrace(db, { logsDir: logs, filter: { sinceMs: T0 + 20 } });
    expect(since[0]?.seq).toBe(0);
    expect(since.every((r) => BigInt(r.time_unix_nano) >= BigInt(T0 + 20) * 1_000_000n)).toBe(true);
    expect(
      exportTrace(db, { logsDir: join(logs, "missing"), projectId: "px" }).every((r) => r.project_id === "px"),
    ).toBe(true);
  });

  it("time_unix_nano is an exact decimal string beyond 2^53", () => {
    expect(unixNano(T0)).toBe(`${T0}000000`);
    expect(unixNano(1.5)).toBe("1500000");
  });

  it("every record name the export emits has a row in 02's event-schema appendix (R-E4)", () => {
    const { db, logs } = scenario();
    const doc = readFileSync(new URL("../../../docs/design/02-store.md", import.meta.url), "utf8");
    const appendix = doc.slice(doc.indexOf("## 12. Appendix: event schema"));
    expect(appendix.length).toBeGreaterThan(100);
    const generic = (n: string) =>
      n.startsWith("rpc.")
        ? "rpc.<type>"
        : n.startsWith("op.")
          ? "op.<tool>"
          : n.startsWith("audit.")
            ? "audit.<action>"
            : n.startsWith("wd.")
              ? "wd.<rung>"
              : n.startsWith("outbox.") && n !== "outbox.pending"
                ? "outbox.<status>"
                : n;
    const names = new Set(exportTrace(db, { logsDir: logs }).map((r) => generic(r.name)));
    expect(names.size).toBeGreaterThan(10);
    for (const name of names) expect(appendix, name).toMatch(rowNaming(name));
  });

  it("every audit action projectd writes has a row in the appendix", () => {
    const doc = readFileSync(new URL("../../../docs/design/02-store.md", import.meta.url), "utf8");
    const actions = doc.slice(doc.indexOf("**Audit actions**"));
    const src = new URL("../src/", import.meta.url);
    const written = new Set<string>(["run_stamp", "op_replay", "state.thread", "state.run", "state.coordinator"]);
    for (const f of readdirSync(src, { recursive: true, encoding: "utf8" })) {
      if (!f.endsWith(".ts")) continue;
      for (const m of readFileSync(new URL(f, src), "utf8").matchAll(/action: "([a-z_.]+)"/g))
        written.add(m[1] as string);
    }
    expect(written.size).toBeGreaterThan(5);
    for (const a of written) expect(actions, a).toMatch(rowNaming(a));
  });
});

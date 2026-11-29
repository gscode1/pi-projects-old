import { PpError } from "@pp/protocol";
import { describe, expect, it } from "vitest";
import { ackEvents } from "../src/inbox/acks.ts";
import { commitDispatch } from "../src/inbox/dispatch.ts";
import { acceptOperatorMessage } from "../src/inbox/events.ts";
import { requeueOpenDispatches } from "../src/inbox/settle.ts";
import { canonicalJson } from "../src/canonical.ts";
import { digestOf, normalizedJson } from "../src/ops/canonical.ts";
import { identityOf, normaliseTitle } from "../src/ops/identity.ts";
import { type OpCall, Operations, scopeOperations, sysScope } from "../src/ops/operations.ts";
import { inboxStore } from "./inbox-fixture.ts";

function setup() {
  const s = inboxStore();
  const ops = new Operations({ txns: s.txns, clock: s.clock, ids: s.ids });
  return { ...s, ops };
}

function caught(fn: () => unknown): PpError {
  try {
    fn();
  } catch (e) {
    if (e instanceof PpError) return e;
    throw e;
  }
  throw new Error("expected a PpError");
}

const call = (tool: string, args: Record<string, unknown>, scope = "S1"): OpCall => ({
  scope,
  tool,
  args,
  actor: "coordinator",
});

describe("canonical JSON and identity (02 §2)", () => {
  it("key order, NFC and surrounding whitespace do not change the digest", () => {
    const a = { b: 1, a: { y: [1, "x"], x: "Café " } };
    const b = { a: { x: " Café", y: [1, "x"] }, b: 1, c: undefined };
    expect(normalizedJson(a)).toBe(normalizedJson(b));
    expect(digestOf(a)).toBe(digestOf(b));
    expect(digestOf({ a: 1 })).not.toBe(digestOf({ a: 2 }));
    expect(() => normalizedJson({ a: Number.NaN })).toThrow(/canonical/);
    // The shared serialiser keeps values exactly (trace limits hash); identity normalises them first.
    expect(canonicalJson({ b: " x ", a: [1, { d: undefined, c: null }] })).toBe('{"a":[1,{"c":null}],"b":" x "}');
    expect(normalizedJson({ b: " x ", a: 1 })).toBe('{"a":1,"b":"x"}');
  });

  it("per-tool identity fields", () => {
    expect(normaliseTitle("  Fix   the\tBug ")).toBe("fix the bug");
    expect(identityOf("thread_start", { title: "Fix  Bug", brief: "x" })).toEqual({ title: "fix bug" });
    expect(identityOf("report", { kind: "done", summary: "s" })).toEqual({});
    expect(identityOf("wake_me", { in_minutes: 5, reason: "r" })).toEqual({ target: "none" });
    expect(identityOf("memory_set", { key: "k", value: "v", expected_revision: 0, source_id: "m" })).toEqual({
      key: "k",
      expected_revision: 0,
    });
    const utf8 = identityOf("files_put", { path: "a.txt", content: "hi" });
    const b64 = identityOf("files_put", {
      path: "a.txt",
      content: Buffer.from("hi").toString("base64"),
      encoding: "base64",
    });
    expect(utf8).toEqual(b64);
  });
});

describe("DB operations: replay, conflict, rollback (02 §2, D28)", () => {
  it("an identical repeat replays the stored result and runs once", () => {
    const s = setup();
    let runs = 0;
    const exec = () => ({ n: ++runs });
    const first = s.txns.tx("reply", (db) =>
      s.ops.runDb(db, call("decision_request", { question: "Q?", options: ["a", "b"] }), exec),
    );
    const again = s.txns.tx("reply", (db) =>
      s.ops.runDb(db, call("decision_request", { options: ["a", "b"], question: " Q? " }), exec),
    );
    expect(first).toMatchObject({ replayed: false, result: { n: 1 } });
    expect(again).toEqual({ opId: first.opId, result: { n: 1 }, replayed: true });
    expect(runs).toBe(1);
    expect(s.db.prepare(`SELECT op_id FROM audit WHERE action = 'op_replay'`).all()).toEqual([{ op_id: first.opId }]);
  });

  it("same identity with other args → E_CONFLICT with the previous call, no effect", () => {
    const s = setup();
    let runs = 0;
    const exec = () => ({ decision_id: `D${++runs}` });
    const first = s.ops.runDb(s.db, call("decision_request", { question: "Q?", options: ["a", "b"] }), exec);
    const e = caught(() => s.ops.runDb(s.db, call("decision_request", { question: "Q?", options: ["a", "c"] }), exec));
    expect(e.code).toBe("E_CONFLICT");
    expect(e.details).toEqual({
      op_id: first.opId,
      previous_args_summary: '{"options":["a","b"],"question":"Q?"}',
      previous_result: { decision_id: "D1" },
    });
    expect(runs).toBe(1);
    // Another scope is another operation (02 §2: the scope is part of the key).
    expect(
      s.ops.runDb(s.db, call("decision_request", { question: "Q?", options: ["a", "c"] }, "S2"), exec).replayed,
    ).toBe(false);
  });

  it("report and no_reply_needed are one per scope; all-args tools never conflict", () => {
    const s = setup();
    s.ops.runDb(s.db, call("report", { kind: "checkpoint", summary: "a" }), () => ({}));
    expect(caught(() => s.ops.runDb(s.db, call("report", { kind: "done", summary: "b" }), () => ({}))).code).toBe(
      "E_CONFLICT",
    );
    const r1 = s.ops.runDb(s.db, call("reply", { event_ids: ["E"], text: "one", kind: "info" }), () => ({}));
    const r2 = s.ops.runDb(s.db, call("reply", { event_ids: ["E"], text: "two", kind: "info" }), () => ({}));
    expect(r2.opId).not.toBe(r1.opId);
    s.ops.runDb(s.db, call("thread_start", { title: "Fix bug", type: "code", brief: "x" }), () => ({}));
    expect(
      caught(() =>
        s.ops.runDb(s.db, call("thread_start", { title: "fix  BUG", type: "readonly", brief: "x" }), () => ({})),
      ).code,
    ).toBe("E_CONFLICT");
  });

  it("a throw inside the call rolls the operation back with everything else", () => {
    const s = setup();
    const fail = () => {
      throw new PpError("E_STATE", "nope");
    };
    expect(
      caught(() =>
        s.txns.tx("reply", (db) => s.ops.runDb(db, call("thread_cancel", { thread_id: "t1", reason: "r" }), fail)),
      ).code,
    ).toBe("E_STATE");
    expect(s.db.prepare(`SELECT count(*) AS n FROM operations`).get()).toEqual({ n: 0 });
    expect(s.ops.runDb(s.db, call("thread_cancel", { thread_id: "t1", reason: "r" }), () => ({ ok: 1 })).replayed).toBe(
      false,
    );
    expect(() => s.ops.runDb(s.db, call("custom_thing", {}), () => ({}))).toThrow(/explicit identity/);
  });

  it("kill -9 after the reply effect, then redelivery: the identical reply is replayed, one message", () => {
    const s = setup();
    const a = acceptOperatorMessage(s.ctx, { channel: "cli", externalId: "c1", text: "hi" }).eventId;
    const b = acceptOperatorMessage(s.ctx, { channel: "cli", externalId: "c2", text: "and this" }).eventId;
    const reply = (dispatchId: string, scope: string) =>
      s.txns.tx("reply", (db) =>
        s.ops.runDb(
          db,
          { ...call("reply", { event_ids: [a], text: "hello", kind: "info" }, scope), dispatchId },
          (opId) => {
            const ack = ackEvents(s.ctx, { dispatchId, tool: "reply", eventIds: [a], opId });
            const id = s.ids();
            db.prepare(
              `INSERT INTO messages (id, dir, channel, author, kind, text, op_id, created_at)
               VALUES (?, 'out', 'cli', 'coordinator', 'info', 'hello', ?, ?)`,
            ).run(id, opId, s.clock.wallMs());
            return { message_id: id, unacked: ack.unacked };
          },
        ),
      );
    const d1 = s.txns.tx("dispatch", () =>
      commitDispatch(s.ctx, { owner: "coordinator", threadRunId: s.coordRun, mode: "initial", eventIds: [a, b] }),
    );
    const first = reply(d1.dispatchId, d1.scopeEventId);
    expect(first.result.unacked).toEqual([b]);
    // projectd restarts: the open dispatch is settled as `restart`; only the unacked id goes back to queued.
    expect(requeueOpenDispatches(s.ctx, 5)).toEqual([b]);
    s.db.prepare(`UPDATE thread_runs SET run_state = 'settled' WHERE id = ?`).run(s.coordRun);
    const d2 = s.txns.tx("dispatch", () =>
      commitDispatch(s.ctx, {
        owner: "coordinator",
        threadRunId: s.coordRun,
        mode: "resume",
        eventIds: [b],
        continues: d1.dispatchId,
      }),
    );
    expect(d2.scopeEventId).toBe(d1.scopeEventId);
    expect(scopeOperations(s.db, d2.scopeEventId).map((o) => o.tool)).toEqual(["reply"]);
    const second = reply(d2.dispatchId, d2.scopeEventId);
    expect(second).toEqual({ ...first, replayed: true });
    expect(s.db.prepare(`SELECT count(*) AS n FROM messages WHERE dir = 'out'`).get()).toEqual({ n: 1 });
    expect(s.db.prepare(`SELECT status, attempts FROM events WHERE id = ?`).get(b)).toEqual({
      status: "delivered",
      attempts: 0,
    });
  });
});

describe("external operations (02 §1.4, §1.5)", () => {
  const steps = (effect: () => Promise<string>) => ({
    intent: (opId: string) => ({ path: `/wt/${opId}` }),
    effect,
    complete: (_db: unknown, out: string) => ({ out }),
  });

  it("pending with an intent → effect → done; a repeat replays", async () => {
    const s = setup();
    const c = {
      ...call("worktree_create", { tid: "t1" }, sysScope("worktree_create", "t1")),
      actor: "projectd",
      identity: "t1",
    };
    let runs = 0;
    const r = await s.ops.runExternal(
      "worktree_create",
      c,
      steps(async () => `made ${++runs}`),
    );
    expect(r).toMatchObject({ result: { out: "made 1" }, replayed: false });
    const row = s.db.prepare(`SELECT status, class, intent, scope FROM operations WHERE id = ?`).get(r.opId);
    expect(row).toEqual({
      status: "done",
      class: "external",
      intent: `{"path":"/wt/${r.opId}"}`,
      scope: "sys:worktree_create:t1",
    });
    expect(
      await s.ops.runExternal(
        "worktree_create",
        c,
        steps(async () => `made ${++runs}`),
      ),
    ).toEqual({ ...r, replayed: true });
    expect(runs).toBe(1);
  });

  it("a concurrent identical call waits for the in-flight effect", async () => {
    const s = setup();
    const c = { ...call("files_put", { path: "a", content: "x" }), actor: "t1" };
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let runs = 0;
    const one = s.ops.runExternal(
      "files_put",
      c,
      steps(async () => (await gate, `w${++runs}`)),
    );
    const two = s.ops.runExternal(
      "files_put",
      c,
      steps(async () => `w${++runs}`),
    );
    release();
    const [a, b] = await Promise.all([one, two]);
    expect(a.replayed).toBe(false);
    expect(b).toEqual({ ...a, replayed: true });
    expect(runs).toBe(1);
  });

  it("a failed effect marks the row failed; the next call executes again with attempt + 1", async () => {
    const s = setup();
    const c = { ...call("files_put", { path: "a", content: "x" }), actor: "t1" };
    await expect(
      s.ops.runExternal(
        "files_put",
        c,
        steps(async () => {
          throw new Error("ENOSPC");
        }),
      ),
    ).rejects.toThrow("ENOSPC");
    expect(s.db.prepare(`SELECT status, attempt, error FROM operations`).get()).toEqual({
      status: "failed",
      attempt: 1,
      error: "Error: ENOSPC",
    });
    const r = await s.ops.runExternal(
      "files_put",
      c,
      steps(async () => "ok"),
    );
    expect(r.replayed).toBe(false);
    expect(s.db.prepare(`SELECT status, attempt FROM operations`).get()).toEqual({ status: "done", attempt: 2 });
  });

  it("uncertain → E_UNCERTAIN with a notice; the operator resolves it", async () => {
    const s = setup();
    const c = { ...call("files_put", { path: "a", content: "x" }), actor: "t1" };
    // Leave a pending row as a crash would.
    const opId = s.ids();
    s.db
      .prepare(
        `INSERT INTO operations (id, scope, actor, tool, class, identity_digest, args_digest, args, status, created_at)
       VALUES (?, 'S1', 't1', 'files_put', 'external', ?, ?, '{}', 'pending', 0)`,
      )
      .run(opId, digestOf(identityOf("files_put", c.args)), digestOf(c.args));
    await expect(
      s.ops.runExternal(
        "files_put",
        c,
        steps(async () => "x"),
      ),
    ).rejects.toMatchObject({ code: "E_INTERNAL" });
    expect(s.txns.tx("files_put", (db) => s.ops.markUncertain(db, opId, "probe failed"))).toBe(true);
    await expect(
      s.ops.runExternal(
        "files_put",
        c,
        steps(async () => "x"),
      ),
    ).rejects.toMatchObject({ code: "E_UNCERTAIN" });
    expect(s.outMessages()[0]?.text).toMatch(new RegExp(`^Operation ${opId} \\(files_put\\) by t1 may have run`));
    expect(scopeOperations(s.db, "S1")).toEqual([
      { op_id: opId, tool: "files_put", status: "uncertain", args_summary: "{}", result: null },
    ]);

    const m = acceptOperatorMessage(s.ctx, { channel: "cli", externalId: "r", text: "pp op resolve", kind: "command" });
    s.ops.resolveUncertain(s.db, opId, "not_done", m.messageId);
    const r = await s.ops.runExternal(
      "files_put",
      c,
      steps(async () => "x"),
    );
    expect(r).toMatchObject({ opId, replayed: false });
    expect(caught(() => s.ops.resolveUncertain(s.db, opId, "done", m.messageId)).code).toBe("E_STATE");
  });

  it("resolve --done stores operator_confirmed, which later calls replay", async () => {
    const s = setup();
    const c = { ...call("files_put", { path: "a", content: "x" }), actor: "t1" };
    const opId = s.ids();
    s.db
      .prepare(
        `INSERT INTO operations (id, scope, actor, tool, class, identity_digest, args_digest, args, status, created_at)
       VALUES (?, 'S1', 't1', 'files_put', 'external', ?, ?, ?, 'uncertain', 0)`,
      )
      .run(opId, digestOf(identityOf("files_put", c.args)), digestOf(c.args), normalizedJson(c.args));
    const m = acceptOperatorMessage(s.ctx, { channel: "cli", externalId: "r", text: "resolve", kind: "command" });
    s.ops.resolveUncertain(s.db, opId, "done", m.messageId);
    expect(
      await s.ops.runExternal(
        "files_put",
        c,
        steps(async () => "x"),
      ),
    ).toEqual({
      opId,
      result: { operator_confirmed: true },
      replayed: true,
    });
  });
});

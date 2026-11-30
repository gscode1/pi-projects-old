// M4-6: hints and the digest flush rules (01 §5.3, 02 §1.2; D106-D108, D306), driven by the fake clock.

import { describe, expect, it } from "vitest";
import { ackAllDelivered } from "../src/inbox/acks.ts";
import { commitDispatch, coordinatorDeliverable, selectCoordinatorEvents } from "../src/inbox/dispatch.ts";
import {
  addHint,
  FLUSH_TRIGGERS,
  flushDigest,
  flushDue,
  HINT_TEXT_MAX_BYTES,
  rideAlong,
  startWaitExpiries,
} from "../src/inbox/digest.ts";
import { acceptOperatorMessage } from "../src/inbox/events.ts";
import { settleDispatch } from "../src/inbox/settle.ts";
import { Operations } from "../src/ops/operations.ts";
import { inboxStore } from "./inbox-fixture.ts";

type Store = ReturnType<typeof inboxStore>;

/** A hint about no thread by default, so several queue side by side; `threadId` opts into per-thread coalescing. */
function hint(s: Store, text = "t1 checkpoint", extra: Partial<Parameters<typeof addHint>[1]> = {}) {
  s.clock.advance(1);
  return s.txns.tx("report", () => addHint(s.ctx, { origin: "thread", text, ...extra }));
}

function members(s: Store, digestId: string): string[] {
  return (
    s.db
      .prepare(
        `SELECT m.event_id AS id FROM digest_members m JOIN events e ON e.id = m.event_id
         WHERE m.digest_id = ? AND m.open = 1 ORDER BY e.created_at, e.id`,
      )
      .all(digestId) as { id: string }[]
  ).map((r) => r.id);
}

function flushes(s: Store): Record<string, unknown>[] {
  return (
    s.db.prepare(`SELECT detail FROM audit WHERE action = 'digest_flush' ORDER BY id`).all() as { detail: string }[]
  ).map((r) => JSON.parse(r.detail) as Record<string, unknown>);
}

function dispatch(s: Store, eventIds: string[]) {
  s.settleRun(s.coordRun);
  return commitDispatch(s.ctx, { owner: "coordinator", threadRunId: s.coordRun, mode: "initial", eventIds });
}

function ackAll(s: Store, dispatchId: string, scope: string) {
  const ops = new Operations({ txns: s.txns, clock: s.clock, ids: s.ids });
  const opId = ops.runDb(s.db, { scope, tool: "no_reply_needed", args: {}, actor: "coordinator" }, () => ({})).opId;
  return ackAllDelivered(s.ctx, dispatchId, opId);
}

function store(): Store {
  const s = inboxStore();
  s.thread(1);
  return s;
}

describe("hints are events rows (01 §5.4, D75)", () => {
  it("a hint is a queued `kind='hint'` row with trust data, priority 3 and the writer as origin", () => {
    const s = store();
    const { hintId, digestId } = hint(s, "t1 checkpoint: tests green", {
      threadId: "t1",
      data: { report_id: "r1" },
    });
    expect(digestId).toBeNull();
    expect(s.event(hintId)).toMatchObject({ status: "queued", origin: "thread", trust: "data", priority: 3 });
    const row = s.db.prepare(`SELECT kind, target, thread_id, payload FROM events WHERE id = ?`).get(hintId);
    expect(row).toEqual({
      kind: "hint",
      target: "coordinator",
      thread_id: "t1",
      payload: JSON.stringify({ report_id: "r1", text: "t1 checkpoint: tests green", thread_id: "t1" }),
    });
    // Never delivered alone: a queued hint is not something K1/K3 can dispatch.
    expect(coordinatorDeliverable(s.db, s.clock.wallMs())).toBe(false);
    expect(selectCoordinatorEvents(s.ctx)).toEqual([]);
  });

  it("the text is a summary of at most 1 KiB, cut on a character boundary", () => {
    const s = store();
    const { hintId } = hint(s, "é".repeat(1000));
    const text = (
      JSON.parse(s.db.prepare(`SELECT payload FROM events WHERE id = ?`).pluck().get(hintId) as string) as {
        text: string;
      }
    ).text;
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(HINT_TEXT_MAX_BYTES);
    expect(text.endsWith("é…")).toBe(true);
  });
});

describe("flush triggers (01 §5.3)", () => {
  it.each(FLUSH_TRIGGERS)("%s flushes every queued hint at once, in the hint's own transaction", (trigger) => {
    const s = store();
    const a = hint(s).hintId;
    const b = hint(s, "t1 state change", { origin: "projectd" }).hintId;
    expect(flushDue(s.db, s.clock.wallMs())).toBeNull();
    const { hintId: c, digestId } = hint(s, `t1 ${trigger}`, { flush: trigger });
    expect(digestId).not.toBeNull();
    const dg = digestId as string;
    expect(members(s, dg)).toEqual([a, b, c]);
    expect([a, b, c].map((id) => s.event(id).status)).toEqual(["in_digest", "in_digest", "in_digest"]);
    expect(s.event(dg)).toMatchObject({ status: "queued", origin: "projectd", trust: "data", priority: 3 });
    expect(flushes(s)).toEqual([{ reason: trigger, members: [a, b, c], merged: false }]);
    expect(selectCoordinatorEvents(s.ctx)).toEqual([dg]);
  });
});

describe("no timer: other hints ride along with the next dispatch (D306)", () => {
  it("a thread's newer hint without a trigger supersedes its older queued ones; triggers and other threads stay", () => {
    const s = store();
    s.thread(2);
    const a = hint(s, "t1 checkpoint 1", { threadId: "t1" }).hintId;
    const other = hint(s, "t2 checkpoint", { threadId: "t2" }).hintId;
    const general = hint(s, "projectd note").hintId;
    const b = hint(s, "t1 checkpoint 2", { threadId: "t1" }).hintId;
    expect([a, other, general, b].map((id) => s.event(id).status)).toEqual([
      "superseded",
      "queued",
      "queued",
      "queued",
    ]);
    const done = hint(s, "t1 done", { threadId: "t1", flush: "done" });
    expect(members(s, done.digestId as string)).toEqual([other, general, b, done.hintId]);
  });

  it("a hint without a trigger never flushes by itself, however long or many", () => {
    const s = store();
    const ids = Array.from({ length: 25 }, () => hint(s).hintId);
    s.clock.advance(24 * 60 * 60_000);
    expect(flushDue(s.db, s.clock.wallMs())).toBeNull();
    expect(flushDigest(s.ctx)).toBeNull();
    expect(coordinatorDeliverable(s.db, s.clock.wallMs())).toBe(false);
    expect(ids.every((id) => s.event(id).status === "queued")).toBe(true);
  });

  it("queued hints join the dispatch of any other event, in one digest", () => {
    const s = store();
    const a = hint(s).hintId;
    const b = hint(s, "t1 state change", { origin: "projectd" }).hintId;
    const op = s.db
      .transaction(() => acceptOperatorMessage(s.ctx, { channel: "cli", externalId: "m1", text: "hi" }))
      .immediate().eventId;
    const ids = s.txns.tx("dispatch", () => rideAlong(s.ctx, selectCoordinatorEvents(s.ctx)));
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(op);
    const dg = ids[1] as string;
    expect(members(s, dg)).toEqual([a, b]);
    expect(flushes(s)).toEqual([{ reason: "ride_along", members: [a, b], merged: false }]);
    const d = dispatch(s, ids);
    expect(d.delivered.map((x) => x.event_id)).toEqual([op, dg, a, b]);
  });

  it("a queued digest is added once and grows with the new hints", () => {
    const s = store();
    const a = hint(s, "x", { flush: "done" });
    const b = hint(s).hintId;
    const n = s.txns.tx("dispatch", () => {
      // A notice is selected first (priority 2); the queued digest rides along with b in it.
      const notice = s.ctx.ids();
      s.db
        .prepare(
          `INSERT INTO events (id, target, origin, kind, priority, payload, trust, available_at, created_at)
           VALUES (?, 'coordinator', 'projectd', 'notice', 2, '{"text":"n"}', 'data', 0, ?)`,
        )
        .run(notice, s.clock.wallMs());
      return { notice, ids: rideAlong(s.ctx, selectCoordinatorEvents(s.ctx)) };
    });
    expect(n.ids).toEqual([n.notice, a.digestId]);
    expect(members(s, a.digestId as string)).toEqual([a.hintId, b]);
  });

  it("nothing rides along in one-event mode, while digests are held, or with nothing selected", () => {
    const s = store();
    hint(s);
    expect(s.txns.tx("dispatch", () => rideAlong(s.ctx, []))).toEqual([]);
    s.db.prepare(`INSERT INTO coord_failures (at, cause) VALUES (?, 'rpc_exit')`).run(s.clock.wallMs());
    expect(s.txns.tx("dispatch", () => rideAlong(s.ctx, ["E1"]))).toEqual(["E1"]);
    s.db.prepare(`DELETE FROM coord_failures`).run();
    s.db.prepare(`UPDATE project SET fault_class = 'auth' WHERE id = 1`).run();
    expect(s.txns.tx("dispatch", () => rideAlong(s.ctx, ["E1"]))).toEqual(["E1"]);
  });

  it("a held hint (K8 available_at) does not ride along until it is available", () => {
    const s = store();
    const { hintId } = hint(s);
    s.db.prepare(`UPDATE events SET available_at = ? WHERE id = ?`).run(s.clock.wallMs() + 10 * 60_000, hintId);
    expect(flushDigest(s.ctx, { rideAlong: true })).toBeNull();
    s.clock.advance(10 * 60_000);
    expect(members(s, flushDigest(s.ctx, { rideAlong: true }) as string)).toEqual([hintId]);
  });
});

describe("one digest (02 §1.2, D106)", () => {
  it("hints flushed while the digest is still queued join it; after it is delivered a new digest starts", () => {
    const s = store();
    const a = hint(s, "x", { flush: "done" });
    const dg = a.digestId as string;
    const b = hint(s, "y", { flush: "failed" });
    expect(b.digestId).toBe(dg);
    expect(members(s, dg)).toEqual([a.hintId, b.hintId]);
    expect(JSON.parse(s.db.prepare(`SELECT payload FROM events WHERE id = ?`).pluck().get(dg) as string)).toEqual({
      members: [a.hintId, b.hintId],
    });
    expect(flushes(s)[1]).toMatchObject({ reason: "failed", merged: true });

    const d = dispatch(s, [dg]);
    expect(d.delivered.map((x) => x.event_id)).toEqual([dg, a.hintId, b.hintId]);
    const c = hint(s, "z", { flush: "waiting_coordinator" });
    expect(c.digestId).not.toBe(dg);
    expect(members(s, c.digestId as string)).toEqual([c.hintId]);
  });

  it("unacked members go back to queued at settle and join the next digest", () => {
    const s = store();
    const a = hint(s);
    const b = hint(s, "x", { flush: "done" });
    const d = dispatch(s, [b.digestId as string]);
    // No terminal tool: the run acks nothing (D303).
    settleDispatch(s.ctx, { dispatchId: d.dispatchId, cause: "run_end_miss", deadAfterAttempts: 5 });
    expect([s.event(a.hintId).status, s.event(b.hintId).status]).toEqual(["queued", "queued"]);
    // The member still carries its trigger: it is due again at once.
    const next = flushDigest(s.ctx) as string;
    expect(members(s, next)).toEqual([a.hintId, b.hintId]);
  });
});

describe("one-event mode (D62, D87, D106)", () => {
  it("each digest carries the oldest hint; a trigger drains every older hint, one digest per run", () => {
    const s = store();
    s.db.prepare(`INSERT INTO coord_failures (at, cause) VALUES (?, 'rpc_exit')`).run(s.clock.wallMs());
    const h1 = hint(s).hintId;
    const h2 = hint(s).hintId;
    const h3 = hint(s, "t1 waiting", { flush: "waiting_coordinator" });
    expect(members(s, h3.digestId as string)).toEqual([h1]);
    const h4 = hint(s).hintId; // after the trigger: it has none of its own, so it waits for a dispatch to ride along
    const order: string[] = [];
    for (let i = 0; i < 3; i++) {
      // Nothing new while a one-member digest is queued.
      expect(flushDigest(s.ctx)).toBeNull();
      const [dg] = s.txns.tx("dispatch", () => selectCoordinatorEvents(s.ctx)) as [string];
      const d = dispatch(s, [dg]);
      expect(d.delivered).toHaveLength(2);
      order.push((d.delivered[1] as { event_id: string }).event_id);
      ackAll(s, d.dispatchId, d.scopeEventId);
      settleDispatch(s.ctx, { dispatchId: d.dispatchId, cause: "passed", deadAfterAttempts: 5 });
      // Back in normal mode only after a passed run; keep one-event mode for the whole drain.
      s.db.prepare(`INSERT INTO coord_failures (at, cause) VALUES (?, 'rpc_exit')`).run(s.clock.wallMs());
      s.clock.advance(1);
      if (i < 2) expect(flushDigest(s.ctx)).not.toBeNull();
    }
    expect(order).toEqual([h1, h2, h3.hintId]);
    // h4 has no trigger: it never flushes by itself (D306).
    s.clock.advance(24 * 60 * 60_000);
    expect(flushDigest(s.ctx)).toBeNull();
    expect(s.event(h4).status).toBe("queued");
    expect(s.db.prepare(`SELECT count(*) FROM audit WHERE action = 'digest_split'`).pluck().get()).toBe(0);
  });
});

describe("project fault: digests are not dispatched (01 §2.3, D72); capped: nothing is (D294)", () => {
  it("a fault holds the flush and a queued digest; the trigger survives until the mode ends", () => {
    const s = store();
    const queued = hint(s, "x", { flush: "done" }).digestId as string;
    s.db.prepare(`UPDATE project SET fault_class = 'auth'`).run();
    expect(coordinatorDeliverable(s.db, s.clock.wallMs())).toBe(false);
    expect(selectCoordinatorEvents(s.ctx)).toEqual([]);
    const later = hint(s, "y", { flush: "failed" });
    expect(later.digestId).toBeNull();
    expect(flushDue(s.db, s.clock.wallMs())).toBeNull();
    s.db.prepare(`UPDATE project SET fault_class = NULL`).run();
    expect(coordinatorDeliverable(s.db, s.clock.wallMs())).toBe(true);
    expect(flushDigest(s.ctx)).toBe(queued);
    expect(members(s, queued)).toHaveLength(2);
  });

  it("capped dispatches nothing to the coordinator, operator messages included, until it ends", () => {
    const s = store();
    hint(s, "x", { flush: "done" });
    const op = s.db
      .transaction(() => acceptOperatorMessage(s.ctx, { channel: "cli", externalId: "m1", text: "hi" }))
      .immediate().eventId;
    s.db.prepare(`UPDATE project SET capped = 1`).run();
    expect(coordinatorDeliverable(s.db, s.clock.wallMs())).toBe(false);
    expect(selectCoordinatorEvents(s.ctx)).toEqual([]);
    s.db.prepare(`UPDATE project SET capped = 0`).run();
    expect(coordinatorDeliverable(s.db, s.clock.wallMs())).toBe(true);
    expect(selectCoordinatorEvents(s.ctx)).toEqual([op]);
  });
});

describe("waiting_coordinator expiry starts at delivery (D76)", () => {
  it("delivering the entry's hint sets wait_expires_at once; other hints and other states do not", () => {
    const s = store();
    s.thread(2);
    s.db.prepare(`UPDATE threads SET state = 'waiting_coordinator' WHERE id IN ('t1', 't2')`).run();
    hint(s, "t2 checkpoint", { threadId: "t2" });
    const w = hint(s, "t1 asks", { threadId: "t1", flush: "waiting_coordinator" });
    s.clock.advance(60_000);
    const d = dispatch(s, [w.digestId as string]);
    const EXPIRY = 30 * 60_000;
    expect(startWaitExpiries(s.ctx, d.dispatchId, EXPIRY)).toEqual(["t1"]);
    const expires = () =>
      s.db.prepare(`SELECT id, wait_expires_at FROM threads ORDER BY seq`).all() as {
        id: string;
        wait_expires_at: number | null;
      }[];
    expect(expires()).toEqual([
      { id: "t1", wait_expires_at: s.clock.wallMs() + EXPIRY },
      { id: "t2", wait_expires_at: null },
    ]);
    // A redelivery does not restart the clock.
    settleDispatch(s.ctx, { dispatchId: d.dispatchId, cause: "provider_error", deadAfterAttempts: 5 });
    s.clock.advance(60_000);
    const d2 = dispatch(s, [flushDigest(s.ctx) as string]);
    expect(startWaitExpiries(s.ctx, d2.dispatchId, EXPIRY)).toEqual([]);
    expect(expires()[0]?.wait_expires_at).toBe(s.clock.wallMs() - 60_000 + EXPIRY);
  });
});

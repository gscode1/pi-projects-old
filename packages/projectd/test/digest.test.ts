// M4-6: hints and the digest flush rules (01 §5.3, 02 §1.2; D106-D108), driven by the fake clock.

import { describe, expect, it } from "vitest";
import { ackEvents } from "../src/inbox/acks.ts";
import { commitDispatch, coordinatorDeliverable, selectCoordinatorEvents } from "../src/inbox/dispatch.ts";
import {
  addHint,
  type DigestLimits,
  FLUSH_TRIGGERS,
  flushDigest,
  flushDue,
  HINT_TEXT_MAX_BYTES,
  startWaitExpiries,
} from "../src/inbox/digest.ts";
import { acceptOperatorMessage } from "../src/inbox/events.ts";
import { settleDispatch } from "../src/inbox/settle.ts";
import { Operations } from "../src/ops/operations.ts";
import { inboxStore } from "./inbox-fixture.ts";

const LIMITS: DigestLimits = { windowMs: 5 * 60_000, maxHints: 10 };
type Store = ReturnType<typeof inboxStore>;

function hint(s: Store, text = "t1 checkpoint", extra: Partial<Parameters<typeof addHint>[1]> = {}) {
  s.clock.advance(1);
  return s.txns.tx("report", () => addHint(s.ctx, { origin: "thread", threadId: "t1", text, ...extra }, LIMITS));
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

function ackAll(s: Store, dispatchId: string, scope: string, ids: string[]) {
  const ops = new Operations({ txns: s.txns, clock: s.clock, ids: s.ids });
  const opId = ops.runDb(
    s.db,
    { scope, tool: "no_reply_needed", args: { ids }, actor: "coordinator" },
    () => ({}),
  ).opId;
  return ackEvents(s.ctx, { dispatchId, tool: "no_reply_needed", eventIds: ids, opId });
}

function store(): Store {
  const s = inboxStore();
  s.thread(1);
  return s;
}

describe("hints are events rows (01 §5.4, D75)", () => {
  it("a hint is a queued `kind='hint'` row with trust data, priority 3 and the writer as origin", () => {
    const s = store();
    const { hintId, digestId } = hint(s, "t1 checkpoint: tests green", { data: { report_id: "r1" } });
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
    expect(flushDue(s.db, s.clock.wallMs(), LIMITS)).toBeNull();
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

describe("window and count (01 §5.3, P44)", () => {
  it("the digest flushes when the oldest queued hint has waited digest.window, not before", () => {
    const s = store();
    const a = hint(s).hintId;
    const start = s.clock.wallMs();
    s.clock.advance(60_000);
    const b = hint(s).hintId;
    s.clock.advance(start + LIMITS.windowMs - 1 - s.clock.wallMs());
    expect(flushDue(s.db, s.clock.wallMs(), LIMITS)).toBeNull();
    expect(flushDigest(s.ctx, LIMITS)).toBeNull();
    s.clock.advance(1);
    expect(flushDue(s.db, s.clock.wallMs(), LIMITS)).toBe("window");
    const dg = flushDigest(s.ctx, LIMITS) as string;
    expect(members(s, dg)).toEqual([a, b]);
    expect(flushes(s)[0]).toMatchObject({ reason: "window" });
    // The window restarts with the next hint.
    s.clock.advance(LIMITS.windowMs - 1);
    hint(s);
    s.clock.advance(LIMITS.windowMs - 1);
    expect(flushDigest(s.ctx, LIMITS)).toBeNull();
    s.clock.advance(1);
    expect(flushDigest(s.ctx, LIMITS)).not.toBeNull();
  });

  it("the digest flushes at digest.max_hints queued hints", () => {
    const s = store();
    const ids = Array.from({ length: LIMITS.maxHints - 1 }, () => hint(s));
    expect(ids.every((h) => h.digestId === null)).toBe(true);
    const last = hint(s);
    expect(last.digestId).not.toBeNull();
    expect(members(s, last.digestId as string)).toEqual([...ids.map((h) => h.hintId), last.hintId]);
    expect(flushes(s)[0]).toMatchObject({ reason: "max_hints" });
  });

  it("the limits are read per call (live config)", () => {
    const s = store();
    hint(s);
    hint(s);
    expect(flushDue(s.db, s.clock.wallMs(), { windowMs: LIMITS.windowMs, maxHints: 2 })).toBe("max_hints");
    expect(flushDue(s.db, s.clock.wallMs(), { windowMs: 1, maxHints: 10 })).toBe("window");
  });

  it("a held hint (K8 available_at) neither counts nor flushes until it is available", () => {
    const s = store();
    const { hintId } = hint(s);
    s.db.prepare(`UPDATE events SET available_at = ? WHERE id = ?`).run(s.clock.wallMs() + 10 * 60_000, hintId);
    s.clock.advance(LIMITS.windowMs);
    expect(flushDigest(s.ctx, LIMITS)).toBeNull();
    s.clock.advance(5 * 60_000);
    expect(members(s, flushDigest(s.ctx, LIMITS) as string)).toEqual([hintId]);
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
    const c = hint(s, "z", { flush: "ask_coordinator" });
    expect(c.digestId).not.toBe(dg);
    expect(members(s, c.digestId as string)).toEqual([c.hintId]);
  });

  it("unacked members go back to queued at settle and join the next digest", () => {
    const s = store();
    const a = hint(s);
    const b = hint(s, "x", { flush: "done" });
    const d = dispatch(s, [b.digestId as string]);
    ackAll(s, d.dispatchId, d.scopeEventId, [a.hintId]);
    settleDispatch(s.ctx, { dispatchId: d.dispatchId, cause: "run_end_miss", deadAfterAttempts: 5 });
    expect(s.event(b.hintId).status).toBe("queued");
    // The member still carries its trigger: it is due again at once.
    const next = flushDigest(s.ctx, LIMITS) as string;
    expect(members(s, next)).toEqual([b.hintId]);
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
    const h4 = hint(s).hintId; // after the trigger: still waits behind it
    const order: string[] = [];
    for (let i = 0; i < 4; i++) {
      // Nothing new while a one-member digest is queued.
      expect(flushDigest(s.ctx, LIMITS)).toBeNull();
      const [dg] = s.txns.tx("dispatch", () => selectCoordinatorEvents(s.ctx)) as [string];
      const d = dispatch(s, [dg]);
      expect(d.delivered).toHaveLength(2);
      order.push((d.delivered[1] as { event_id: string }).event_id);
      ackAll(s, d.dispatchId, d.scopeEventId, [dg]);
      settleDispatch(s.ctx, { dispatchId: d.dispatchId, cause: "passed", deadAfterAttempts: 5 });
      // Back in normal mode only after a passed run; keep one-event mode for the whole drain.
      s.db.prepare(`INSERT INTO coord_failures (at, cause) VALUES (?, 'rpc_exit')`).run(s.clock.wallMs());
      s.clock.advance(1);
      if (i < 2) expect(flushDigest(s.ctx, LIMITS)).not.toBeNull();
      if (i === 2) {
        // h4 came after the trigger and is younger than the window: it waits for the window.
        expect(flushDigest(s.ctx, LIMITS)).toBeNull();
        s.clock.advance(LIMITS.windowMs);
        expect(flushDigest(s.ctx, LIMITS)).not.toBeNull();
      }
    }
    expect(order).toEqual([h1, h2, h3.hintId, h4]);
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
    expect(flushDue(s.db, s.clock.wallMs(), LIMITS)).toBeNull();
    s.db.prepare(`UPDATE project SET fault_class = NULL`).run();
    expect(coordinatorDeliverable(s.db, s.clock.wallMs())).toBe(true);
    expect(flushDigest(s.ctx, LIMITS)).toBe(queued);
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
    const w = hint(s, "t1 asks", { flush: "waiting_coordinator" });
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
    const d2 = dispatch(s, [flushDigest(s.ctx, LIMITS) as string]);
    expect(startWaitExpiries(s.ctx, d2.dispatchId, EXPIRY)).toEqual([]);
    expect(expires()[0]?.wait_expires_at).toBe(s.clock.wallMs() - 60_000 + EXPIRY);
  });
});

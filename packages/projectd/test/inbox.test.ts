import { readFileSync } from "node:fs";
import { PpError } from "@pp/protocol";
import { describe, expect, it } from "vitest";
import { ackAllDelivered, ackEvents, unackedIds } from "../src/inbox/acks.ts";
import { COALESCE_MAX, commitDispatch, selectCoordinatorEvents, selectThreadEvents } from "../src/inbox/dispatch.ts";
import { acceptOperatorMessage, createDigest, enqueueEvent } from "../src/inbox/events.ts";
import { EVENT_KINDS, type EventKind } from "../src/inbox/kinds.ts";
import { requeueOpenDispatches, settleDispatch } from "../src/inbox/settle.ts";
import { Operations } from "../src/ops/operations.ts";
import { inboxStore } from "./inbox-fixture.ts";

const DEAD_AFTER = 5;

function errCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    if (e instanceof PpError) return e.code;
    throw e;
  }
  return undefined;
}

/** A DB operation to ack with (`events.ack_op_id` references `operations`). */
function opFor(s: ReturnType<typeof inboxStore>, scope: string, tool: string, args: Record<string, unknown>) {
  const ops = new Operations({ txns: s.txns, clock: s.clock, ids: s.ids });
  return ops.runDb(s.db, { scope, tool, args, actor: "coordinator" }, () => ({})).opId;
}

function send(s: ReturnType<typeof inboxStore>, n: number, text = `hello ${n}`) {
  return acceptOperatorMessage(s.ctx, { channel: "cli", externalId: `c${n}`, text });
}

describe("event kinds (01 §5.4, D75)", () => {
  it("EVENT_KINDS is the 01 §5.4 table", () => {
    const doc = readFileSync(new URL("../../../docs/design/01-runtime.md", import.meta.url), "utf8");
    const section = doc.slice(doc.indexOf("### 5.4"), doc.indexOf("## 6."));
    const rows = section
      .split("\n")
      .filter((l) => l.startsWith("| `") && !l.startsWith("| `kind`"))
      .map((l) => l.split("|").map((c) => c.trim()));
    const fromDoc = Object.fromEntries(
      rows.map((c) => {
        const ticks = (cell: string) => [...cell.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]);
        const target = c[2] ?? "";
        const targets = (["coordinator", "thread"] as const).filter((t) => target.includes(t));
        return [
          ticks(c[1] ?? "")[0],
          { targets, origins: ticks(c[3] ?? ""), trust: ticks(c[4] ?? "")[0], priority: Number(c[5]) },
        ];
      }),
    );
    const ours = Object.fromEntries(
      Object.entries(EVENT_KINDS).map(([k, v]) => [
        k,
        { targets: [...v.targets], origins: [...v.origins], trust: v.trust, priority: v.priority },
      ]),
    );
    expect(ours).toEqual(fromDoc);
  });

  it("enqueue sets origin, trust and priority from the table only", () => {
    const s = inboxStore();
    const { threadId } = s.thread(1);
    for (const kind of Object.keys(EVENT_KINDS) as EventKind[]) {
      const spec = EVENT_KINDS[kind];
      const target = (spec.targets as readonly string[]).includes("coordinator") ? "coordinator" : threadId;
      const id = enqueueEvent(s.ctx, { kind, target: target as "coordinator", payload: {} });
      const row = s.event(id);
      expect([row.origin, row.trust, row.priority, row.status]).toEqual([
        spec.origins[0],
        spec.trust,
        spec.priority,
        "queued",
      ]);
    }
    expect(
      s.event(enqueueEvent(s.ctx, { kind: "hint", target: "coordinator", origin: "thread", payload: {} })).origin,
    ).toBe("thread");
  });

  it("rejects a target or origin the table does not allow", () => {
    const s = inboxStore();
    const { threadId } = s.thread(1);
    expect(() => enqueueEvent(s.ctx, { kind: "operator_message", target: threadId as "t1", payload: {} })).toThrow(
      /cannot target/,
    );
    expect(() => enqueueEvent(s.ctx, { kind: "brief", target: "coordinator", payload: {} })).toThrow(/cannot target/);
    expect(() =>
      enqueueEvent(s.ctx, { kind: "notice", target: "coordinator", origin: "operator", payload: {} }),
    ).toThrow(/origin operator/);
    expect(() => enqueueEvent(s.ctx, { kind: "notice", target: "x1" as "t1", payload: {} })).toThrow(/invalid/);
  });

  it("operator message in: message + event + audit, deduped on (channel, external_id)", () => {
    const s = inboxStore();
    const a = send(s, 1, "hi");
    const b = send(s, 1, "hi again");
    expect(b).toEqual({ ...a, duplicate: true });
    expect(a.duplicate).toBe(false);
    const msg = s.db.prepare(`SELECT event_id, author, dir FROM messages WHERE id = ?`).get(a.messageId);
    expect(msg).toEqual({ event_id: a.eventId, author: "operator", dir: "in" });
    expect(s.event(a.eventId).origin).toBe("operator");
    expect(s.db.prepare(`SELECT count(*) AS n FROM audit WHERE action = 'message_in'`).get()).toEqual({ n: 1 });
    expect(errCode(() => acceptOperatorMessage(s.ctx, { channel: "cli", externalId: "c9", text: "  " }))).toBe(
      "E_SCHEMA",
    );
  });
});

describe("K3 selection (01 §2.1, D62)", () => {
  it("coalesces every queued operator event, at most 50, else one by priority", () => {
    const s = inboxStore();
    const t = enqueueEvent(s.ctx, { kind: "timer", target: "coordinator", payload: {} });
    s.clock.advance(1);
    const card = enqueueEvent(s.ctx, { kind: "decision_answer", target: "coordinator", payload: {} });
    enqueueEvent(s.ctx, { kind: "hint", target: "coordinator", payload: {} });
    expect(selectCoordinatorEvents(s.ctx)).toEqual([card]);
    const msgs = Array.from({ length: COALESCE_MAX + 3 }, (_, i) => send(s, i).eventId);
    expect(selectCoordinatorEvents(s.ctx)).toEqual(msgs.slice(0, COALESCE_MAX));
    expect(selectCoordinatorEvents(s.ctx, { single: true })).toEqual([msgs[0]]);
    expect(t).toBeDefined();
  });

  it("never selects a hint alone or an event held until later", () => {
    const s = inboxStore();
    enqueueEvent(s.ctx, { kind: "hint", target: "coordinator", payload: {} });
    enqueueEvent(s.ctx, { kind: "timer", target: "coordinator", payload: {}, availableAt: s.clock.wallMs() + 1000 });
    expect(selectCoordinatorEvents(s.ctx)).toEqual([]);
    s.clock.advance(1000);
    expect(selectCoordinatorEvents(s.ctx)).toHaveLength(1);
  });

  it("one-event mode after a K6 failure until a coordinator run passes", () => {
    const s = inboxStore();
    const a = send(s, 1).eventId;
    const b = send(s, 2).eventId;
    const now = () => s.clock.wallMs();
    expect(selectCoordinatorEvents(s.ctx)).toEqual([a, b]);
    s.db.prepare(`INSERT INTO coord_failures (at, cause) VALUES (?, 'rpc_exit')`).run(now());
    expect(selectCoordinatorEvents(s.ctx)).toEqual([a]);
    s.clock.advance(10);
    const d = s.txns.tx("dispatch", () =>
      commitDispatch(s.ctx, { owner: "coordinator", threadRunId: s.coordRun, mode: "initial", eventIds: [a] }),
    );
    const op = opFor(s, d.scopeEventId, "reply", { text: "ok" });
    ackEvents(s.ctx, { dispatchId: d.dispatchId, tool: "reply", eventIds: [a], opId: op });
    settleDispatch(s.ctx, { dispatchId: d.dispatchId, cause: "passed", deadAfterAttempts: DEAD_AFTER });
    expect(selectCoordinatorEvents(s.ctx)).toEqual([b]);
    const c = send(s, 3).eventId;
    expect(selectCoordinatorEvents(s.ctx)).toEqual([b, c]);
  });

  it("a thread run coalesces its events in priority order (O4)", () => {
    const s = inboxStore();
    const { threadId } = s.thread(1);
    const timer = enqueueEvent(s.ctx, { kind: "timer", target: "t1", payload: {} });
    const brief = enqueueEvent(s.ctx, { kind: "brief", target: "t1", payload: {} });
    expect(selectThreadEvents(s.db, threadId, s.clock.wallMs())).toEqual([brief, timer]);
  });
});

describe("T-dispatch and acks (02 §1.1, 01 §4)", () => {
  it("commits dispatch, deliveries, delivered status and run_state; run_gen + 1", () => {
    const s = inboxStore();
    const a = send(s, 1).eventId;
    const b = send(s, 2).eventId;
    const d = s.txns.tx("dispatch", () =>
      commitDispatch(s.ctx, { owner: "coordinator", threadRunId: s.coordRun, mode: "initial", eventIds: [a, b] }),
    );
    expect(d.runGen).toBe(1);
    expect(d.scopeEventId).toBe(a);
    expect(d.delivered).toEqual([
      { event_id: a, origin: "operator" },
      { event_id: b, origin: "operator" },
    ]);
    expect(s.event(a).status).toBe("delivered");
    expect(s.db.prepare(`SELECT run_state FROM thread_runs WHERE id = ?`).get(s.coordRun)).toEqual({
      run_state: "dispatching",
    });
    expect(s.db.prepare(`SELECT coord_run_gen FROM project`).get()).toEqual({ coord_run_gen: 1 });
    expect(unackedIds(s.db, d.dispatchId)).toEqual([a, b]);
  });

  it("a child run that is not launching/settled is fenced: E_STALE_RUN, nothing written", () => {
    const s = inboxStore();
    const a = send(s, 1).eventId;
    s.db.prepare(`UPDATE thread_runs SET run_state = 'streaming' WHERE id = ?`).run(s.coordRun);
    expect(
      errCode(() =>
        commitDispatch(s.ctx, { owner: "coordinator", threadRunId: s.coordRun, mode: "initial", eventIds: [a] }),
      ),
    ).toBe("E_STALE_RUN");
    expect(s.event(a).status).toBe("queued");
  });

  it("acks: E_NOT_DELIVERED, E_NEEDS_REPLY rejects the whole call, reply acks operator ids", () => {
    const s = inboxStore();
    const op1 = send(s, 1).eventId;
    const other = send(s, 2).eventId;
    const d = s.txns.tx("dispatch", () =>
      commitDispatch(s.ctx, { owner: "coordinator", threadRunId: s.coordRun, mode: "initial", eventIds: [op1] }),
    );
    const op = opFor(s, d.scopeEventId, "reply", { text: "x" });
    expect(
      errCode(() => ackEvents(s.ctx, { dispatchId: d.dispatchId, tool: "reply", eventIds: [op1, other], opId: op })),
    ).toBe("E_NOT_DELIVERED");
    for (const tool of ["thread_start", "no_reply_needed", "thread_send", "thread_cancel"] as const) {
      expect(errCode(() => ackEvents(s.ctx, { dispatchId: d.dispatchId, tool, eventIds: [op1], opId: op }))).toBe(
        "E_NEEDS_REPLY",
      );
    }
    expect(s.event(op1).status).toBe("delivered");
    const r = ackEvents(s.ctx, { dispatchId: d.dispatchId, tool: "reply", eventIds: [op1], opId: op });
    expect(r).toEqual({ acked: [op1], unacked: [] });
    expect(s.event(op1)).toMatchObject({ status: "acked", ack_op_id: op });
  });

  it("FB1: thread_start listing an operator id and a timer id acks neither", () => {
    const s = inboxStore();
    const msg = send(s, 1).eventId;
    const timer = enqueueEvent(s.ctx, { kind: "timer", target: "coordinator", payload: {} });
    const d = s.txns.tx("dispatch", () =>
      commitDispatch(s.ctx, { owner: "coordinator", threadRunId: s.coordRun, mode: "initial", eventIds: [msg, timer] }),
    );
    const op = opFor(s, d.scopeEventId, "thread_start", { title: "abc" });
    expect(
      errCode(() =>
        s.txns.tx("thread_start", () =>
          ackEvents(s.ctx, { dispatchId: d.dispatchId, tool: "thread_start", eventIds: [timer, msg], opId: op }),
        ),
      ),
    ).toBe("E_NEEDS_REPLY");
    expect([s.event(msg).status, s.event(timer).status]).toEqual(["delivered", "delivered"]);
    const r = ackEvents(s.ctx, { dispatchId: d.dispatchId, tool: "thread_start", eventIds: [timer], opId: op });
    expect(r).toEqual({ acked: [timer], unacked: [msg] });
  });
});

describe("attempts count only attributable failed dispatches (D61)", () => {
  function coordinatorDispatch(
    s: ReturnType<typeof inboxStore>,
    ids: string[],
    mode: "initial" | "nudge" = "initial",
    continues?: string,
  ) {
    s.settleRun(s.coordRun);
    return s.txns.tx("dispatch", () =>
      commitDispatch(s.ctx, {
        owner: "coordinator",
        threadRunId: s.coordRun,
        mode,
        eventIds: ids,
        ...(continues === undefined ? {} : { continues }),
      }),
    );
  }

  it("coordinator: a run-end miss counts only for an event delivered alone", () => {
    const s = inboxStore();
    const a = send(s, 1).eventId;
    const b = send(s, 2).eventId;
    const both = coordinatorDispatch(s, [a, b]);
    const r1 = settleDispatch(s.ctx, { dispatchId: both.dispatchId, cause: "run_end_miss", deadAfterAttempts: 5 });
    expect(r1).toEqual({ fenced: false, requeued: [a, b], dead: [], attributable: false });
    expect([s.event(a).attempts, s.event(a).status]).toEqual([0, "queued"]);

    const alone = coordinatorDispatch(s, [a]);
    settleDispatch(s.ctx, { dispatchId: alone.dispatchId, cause: "run_end_miss", deadAfterAttempts: 5 });
    expect(s.event(a).attempts).toBe(1);
    // K4b re-prompt (nudge-mode redelivery, same scope) that misses again → K6: counts again.
    const nudge = coordinatorDispatch(s, [a], "nudge", alone.dispatchId);
    expect(nudge.scopeEventId).toBe(alone.scopeEventId);
    settleDispatch(s.ctx, { dispatchId: nudge.dispatchId, cause: "coord_failure", deadAfterAttempts: 5 });
    expect(s.event(a).attempts).toBe(2);
    expect(s.db.prepare(`SELECT outcome FROM deliveries WHERE dispatch_id = ?`).get(alone.dispatchId)).toEqual({
      outcome: "unacked",
    });
  });

  it("coordinator: provider errors (K8), cap stops, faults, gaps, operator stops and restarts never count", () => {
    const s = inboxStore();
    const a = send(s, 1).eventId;
    for (const cause of ["provider_error", "cap_stop", "fault", "gap", "operator_stop", "prompt_rejected"] as const) {
      const d = coordinatorDispatch(s, [a]);
      const hold = s.clock.wallMs() + 60_000;
      const r = settleDispatch(s.ctx, {
        dispatchId: d.dispatchId,
        cause,
        deadAfterAttempts: 1,
        ...(cause === "provider_error" ? { availableAt: hold } : {}),
      });
      expect(r.attributable).toBe(false);
      expect(s.event(a).status).toBe("queued");
      if (cause === "provider_error") {
        expect(s.event(a).available_at).toBe(hold);
        s.clock.advance(60_000);
      }
    }
    coordinatorDispatch(s, [a]);
    expect(requeueOpenDispatches(s.ctx, 1)).toEqual([a]);
    expect(s.event(a)).toMatchObject({ status: "queued", attempts: 0 });
  });

  it("thread: every O7 miss adds 1 to each event the dispatch delivered; an accepted report acks them", () => {
    const s = inboxStore();
    const { threadId, runId } = s.thread(1);
    const brief = enqueueEvent(s.ctx, { kind: "brief", target: "t1", payload: {} });
    const timer = enqueueEvent(s.ctx, { kind: "timer", target: "t1", payload: {} });
    const dispatch = () => {
      s.settleRun(runId);
      return s.txns.tx("dispatch", () =>
        commitDispatch(s.ctx, {
          owner: threadId,
          threadRunId: runId,
          mode: "initial",
          eventIds: selectThreadEvents(s.db, threadId, s.clock.wallMs()),
        }),
      );
    };
    const d1 = dispatch();
    expect(d1.runGen).toBe(1);
    settleDispatch(s.ctx, { dispatchId: d1.dispatchId, cause: "report_miss", deadAfterAttempts: 5 });
    expect([s.event(brief).attempts, s.event(timer).attempts]).toEqual([1, 1]);
    const d2 = dispatch();
    const reportOp = opFor(s, d2.scopeEventId, "report", { kind: "done", summary: "ok" });
    expect(ackAllDelivered(s.ctx, d2.dispatchId, reportOp)).toEqual([brief, timer]);
    settleDispatch(s.ctx, { dispatchId: d2.dispatchId, cause: "passed", deadAfterAttempts: 5 });
    expect(s.event(brief)).toMatchObject({ status: "acked", ack_op_id: reportOp, attempts: 1 });
    expect(() =>
      settleDispatch(s.ctx, { dispatchId: d2.dispatchId, cause: "report_miss", deadAfterAttempts: 5 }),
    ).not.toThrow();
  });

  it("settling twice is a fenced, audited no-op; a cause for the wrong role throws", () => {
    const s = inboxStore();
    const a = send(s, 1).eventId;
    const d = coordinatorDispatch(s, [a]);
    expect(() =>
      settleDispatch(s.ctx, { dispatchId: d.dispatchId, cause: "report_miss", deadAfterAttempts: 5 }),
    ).toThrow(/does not apply/);
    settleDispatch(s.ctx, { dispatchId: d.dispatchId, cause: "run_end_miss", deadAfterAttempts: 5 });
    const again = settleDispatch(s.ctx, { dispatchId: d.dispatchId, cause: "run_end_miss", deadAfterAttempts: 5 });
    expect(again.fenced).toBe(true);
    expect(s.event(a).attempts).toBe(1);
    expect(s.db.prepare(`SELECT count(*) AS n FROM audit WHERE action = 'fenced'`).get()).toEqual({ n: 1 });
  });

  it("dead at dead_after_attempts, with a template reply naming the operator message in the same transaction", () => {
    const s = inboxStore();
    const text = "please summarise the open threads and tell me which one is blocked on review and why it stalled";
    const msg = send(s, 1, text);
    for (let i = 1; i <= DEAD_AFTER; i++) {
      const d = coordinatorDispatch(s, [msg.eventId]);
      const r = s.txns.tx("run_end", () =>
        settleDispatch(s.ctx, { dispatchId: d.dispatchId, cause: "coord_failure", deadAfterAttempts: DEAD_AFTER }),
      );
      expect(r.dead).toEqual(i === DEAD_AFTER ? [msg.eventId] : []);
    }
    expect(s.event(msg.eventId)).toMatchObject({ status: "dead", attempts: DEAD_AFTER });
    expect(s.outMessages()).toEqual([
      {
        author: "projectd",
        kind: "notice",
        event_id: msg.eventId,
        text: `I could not get the coordinator to answer your message (2026-01-01 00:00 UTC): ${text.slice(0, 80)}; resend it or see \`pp status\``,
      },
    ]);
    expect(selectCoordinatorEvents(s.ctx)).toEqual([]);
  });

  it("a dead non-operator event gets an operator notice (and a push row when ntfy is on)", () => {
    const s = inboxStore();
    const { threadId, runId } = s.thread(1);
    const brief = enqueueEvent(s.ctx, { kind: "brief", target: "t1", payload: {} });
    const ctx = { ...s.ctx, push: true };
    for (let i = 0; i < 2; i++) {
      s.settleRun(runId);
      const d = commitDispatch(ctx, { owner: threadId, threadRunId: runId, mode: "initial", eventIds: [brief] });
      settleDispatch(ctx, { dispatchId: d.dispatchId, cause: "report_miss", deadAfterAttempts: 2 });
    }
    expect(s.event(brief).status).toBe("dead");
    const [notice] = s.outMessages();
    expect(notice?.text).toMatch(new RegExp(`^Inbox event ${brief} \\(brief for t1\\) was dropped after 2 failed`));
    expect(s.db.prepare(`SELECT channel, body, idempotent FROM outbox`).all()).toEqual([
      { channel: "ntfy", body: "1 items need you", idempotent: 1 },
    ]);
  });
});

describe("digests (02 §1.2)", () => {
  it("members are delivered with the digest; acking the digest acks them; unacked members return at settle", () => {
    const s = inboxStore();
    const h1 = enqueueEvent(s.ctx, { kind: "hint", target: "coordinator", origin: "thread", payload: {} });
    const h2 = enqueueEvent(s.ctx, { kind: "hint", target: "coordinator", payload: {} });
    const dg = createDigest(s.ctx, [h1, h2]);
    expect(s.event(h1).status).toBe("in_digest");
    expect(selectCoordinatorEvents(s.ctx)).toEqual([dg]);
    const d = s.txns.tx("dispatch", () =>
      commitDispatch(s.ctx, { owner: "coordinator", threadRunId: s.coordRun, mode: "initial", eventIds: [dg] }),
    );
    expect(d.delivered.map((x) => x.event_id)).toEqual([dg, h1, h2]);
    const op = opFor(s, d.scopeEventId, "no_reply_needed", { reason: "fine" });
    const r = ackEvents(s.ctx, { dispatchId: d.dispatchId, tool: "no_reply_needed", eventIds: [h1], opId: op });
    expect(r).toEqual({ acked: [h1], unacked: [dg, h2] });
    settleDispatch(s.ctx, { dispatchId: d.dispatchId, cause: "run_end_miss", deadAfterAttempts: 5 });
    expect([s.event(dg).status, s.event(h1).status, s.event(h2).status]).toEqual(["superseded", "acked", "queued"]);
    expect(s.event(h2).attempts).toBe(0);
    // The unacked member joins the next digest (the partial unique index allows it once membership closed).
    const dg2 = createDigest(s.ctx, [h2]);
    s.settleRun(s.coordRun);
    const d2 = commitDispatch(s.ctx, {
      owner: "coordinator",
      threadRunId: s.coordRun,
      mode: "initial",
      eventIds: [dg2],
    });
    const op2 = opFor(s, d2.scopeEventId, "no_reply_needed", { reason: "fine" });
    expect(
      ackEvents(s.ctx, { dispatchId: d2.dispatchId, tool: "no_reply_needed", eventIds: [dg2], opId: op2 }),
    ).toEqual({ acked: [h2, dg2], unacked: [] });
    expect(s.event(dg2).status).toBe("acked");
  });

  describe("one-event mode (D87)", () => {
    function hints(s: ReturnType<typeof inboxStore>, n: number): string[] {
      return Array.from({ length: n }, () => {
        s.clock.advance(1);
        return enqueueEvent(s.ctx, { kind: "hint", target: "coordinator", origin: "thread", payload: {} });
      });
    }

    it("a multi-member digest is superseded; its members return to queued and the oldest goes alone", () => {
      const s = inboxStore();
      const [h1, h2, h3] = hints(s, 3) as [string, string, string];
      const dg = createDigest(s.ctx, [h3, h1, h2]);
      const [one] = selectCoordinatorEvents(s.ctx, { single: true }) as [string];
      expect(one).not.toBe(dg);
      expect([s.event(dg).status, s.event(h1).status, s.event(h2).status, s.event(h3).status]).toEqual([
        "superseded",
        "in_digest",
        "queued",
        "queued",
      ]);
      expect(s.db.prepare(`SELECT event_id, open FROM digest_members WHERE digest_id = ?`).all(one)).toEqual([
        { event_id: h1, open: 1 },
      ]);
      expect(s.db.prepare(`SELECT count(*) AS n FROM digest_members WHERE digest_id = ? AND open = 1`).get(dg)).toEqual(
        {
          n: 0,
        },
      );
      // A one-member digest is delivered as is.
      expect(selectCoordinatorEvents(s.ctx, { single: true })).toEqual([one]);
    });

    it("a multi-member digest is never counted", () => {
      const s = inboxStore();
      const [h1, h2] = hints(s, 2) as [string, string];
      const dg = createDigest(s.ctx, [h1, h2]);
      const d = commitDispatch(s.ctx, {
        owner: "coordinator",
        threadRunId: s.coordRun,
        mode: "initial",
        eventIds: [dg],
      });
      const r = settleDispatch(s.ctx, { dispatchId: d.dispatchId, cause: "coord_failure", deadAfterAttempts: 1 });
      expect(r.attributable).toBe(false);
      expect([s.event(h1), s.event(h2), s.event(dg)].map((e) => [e.status, e.attempts])).toEqual([
        ["queued", 0],
        ["queued", 0],
        ["superseded", 0],
      ]);
    });

    it("a poison hint in one-member digests reaches dead with the plain operator notice", () => {
      const s = inboxStore();
      const [poison, other] = hints(s, 2) as [string, string];
      s.db.prepare(`INSERT INTO coord_failures (at, cause) VALUES (?, 'rpc_exit')`).run(s.clock.wallMs());
      createDigest(s.ctx, [poison, other]);
      for (let i = 1; i <= DEAD_AFTER; i++) {
        s.settleRun(s.coordRun);
        const d = s.txns.tx("dispatch", () => {
          const ids = selectCoordinatorEvents(s.ctx);
          return commitDispatch(s.ctx, {
            owner: "coordinator",
            threadRunId: s.coordRun,
            mode: "initial",
            eventIds: ids,
          });
        });
        expect(d.delivered.map((x) => x.event_id).slice(1)).toEqual([poison]);
        const r = settleDispatch(s.ctx, {
          dispatchId: d.dispatchId,
          cause: i % 2 === 0 ? "coord_failure" : "run_end_miss",
          deadAfterAttempts: DEAD_AFTER,
        });
        expect(r.attributable).toBe(true);
        expect(r.dead).toEqual(i === DEAD_AFTER ? [poison] : []);
        if (i < DEAD_AFTER) createDigest(s.ctx, [poison, other]);
      }
      expect(s.event(poison)).toMatchObject({ status: "dead", attempts: DEAD_AFTER });
      expect(s.event(other)).toMatchObject({ status: "queued", attempts: 0 });
      const [notice] = s.outMessages();
      expect(notice).toMatchObject({ author: "projectd", kind: "notice", event_id: poison });
      expect(notice?.text).toMatch(
        new RegExp(`^Inbox event ${poison} \\(hint for coordinator\\) was dropped after 5 `),
      );
    });
  });
});

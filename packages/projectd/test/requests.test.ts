// D273, D304 (T1): operator requests and the settle rule over a real store: linking and inheritance, the settle
// predicate, an outcome `reply` naming finished threads settling it, and `E_UNSETTLED` at every terminal tool that
// would leave one unsettled. D287: a `reply(kind=question)` covers a request until the operator's next message, and
// restarts the wait expiry of the threads it names once per open ticket.

import { describe, expect, it } from "vitest";
import type { ChildRequest, RequestOutcome } from "../src/agent/channel.ts";
import type { CardEnv } from "../src/cards/env.ts";
import { fireWaitExpiry } from "../src/cards/expiry.ts";
import { CoordinatorTools, type ToolRun } from "../src/coord/tools.ts";
import { commitDispatch } from "../src/inbox/dispatch.ts";
import { acceptOperatorMessage, createDigest, enqueueEvent } from "../src/inbox/events.ts";
import { Operations } from "../src/ops/operations.ts";
import { threadRecord } from "../src/requests/record.ts";
import { linkRequest, requestLines, statusRequests, unsettledRequests } from "../src/requests/store.ts";
import { inboxStore } from "./inbox-fixture.ts";

function setup(text = "fix it and create PRs") {
  const s = inboxStore();
  const op = s.db
    .transaction(() => acceptOperatorMessage(s.ctx, { channel: "cli", externalId: "m1", text }))
    .immediate();
  const notice = enqueueEvent(s.ctx, { kind: "notice", target: "coordinator", payload: { text: "fyi" } });
  const c = s.txns.tx("dispatch", () =>
    commitDispatch(s.ctx, {
      owner: "coordinator",
      threadRunId: s.coordRun,
      mode: "initial",
      eventIds: [op.eventId, notice],
    }),
  );
  const run: ToolRun = { dispatchId: c.dispatchId, runGen: c.runGen, scope: c.scopeEventId, terminalAccepted: false };
  const tools = new CoordinatorTools({
    db: s.db,
    txns: s.txns,
    clock: s.clock,
    ids: s.ids,
    ops: new Operations({ txns: s.txns, clock: s.clock, ids: s.ids }),
    push: () => false,
    onOutbound: () => undefined,
    run: () => run,
  });
  let n = 0;
  const call = (m: string, args: unknown) => {
    run.terminalAccepted = false;
    return tools.handle({
      id: ++n,
      m,
      p: { tool_call_id: `c${n}`, args, raw_args: args },
    } as ChildRequest) as RequestOutcome;
  };
  const link = (seq: number, state: string, o: { follows?: string } = {}) => {
    const t = s.thread(seq);
    s.db.prepare("UPDATE threads SET state = ? WHERE id = ?").run(state, t.threadId);
    return s.txns.tx("thread_start", () =>
      linkRequest(s.db, s.clock, { threadId: t.threadId, dispatchId: c.dispatchId, ...o }),
    );
  };
  /** Ends the first dispatch so a later one can commit; the tools then run in the new one. */
  const nextDispatch = (eventIds: string[]) => {
    s.db.prepare("UPDATE dispatches SET outcome = 'passed', settled_at = 1").run();
    s.settleRun(s.coordRun);
    const next = s.txns.tx("dispatch", () =>
      commitDispatch(s.ctx, { owner: "coordinator", threadRunId: s.coordRun, mode: "initial", eventIds }),
    );
    Object.assign(run, { dispatchId: next.dispatchId, runGen: next.runGen, scope: next.scopeEventId });
    return next;
  };
  return { s, op: op.eventId, notice, c, call, link, nextDispatch };
}

const code = (r: RequestOutcome) => (r.ok ? "ok" : r.e.code);
const reply = (t: ReturnType<typeof setup>, o: Record<string, unknown>) =>
  t.call("reply", { text: "result", kind: "outcome", refs: { thread_ids: ["t1"] }, ...o });
const status = (t: ReturnType<typeof setup>) =>
  (t.s.db.prepare("SELECT status FROM requests WHERE event_id = ?").get(t.op) as { status: string }).status;

describe("request linking (D273 rule 1)", () => {
  it("an operator message delivered with a thread_start becomes a request, shown in the operator's words", () => {
    const t = setup();
    expect(t.link(1, "running")).toBe(t.op);
    expect(status(t)).toBe("open");
    expect(statusRequests(t.s.db)).toEqual([
      { event_id: t.op, said: "fix it and create PRs", since: expect.any(Number) },
    ]);
    const row = { event_id: t.op, status: "open" as const, card_id: null, asked_msg_id: null, created_at: 0 };
    expect(requestLines(t.s.db, row, t.s.clock.wallMs())).toContain('"fix it and create PRs"');
    expect(requestLines(t.s.db, row, t.s.clock.wallMs())).toContain("threads: t1 (running)");
  });

  it("a follow-up inherits the request through follows and reopens a settled one", () => {
    const t = setup();
    t.link(1, "done");
    t.s.db.prepare("UPDATE requests SET status = 'done'").run();
    // A later dispatch with no operator message: the follow-up carries the request from its parent.
    const e = enqueueEvent(t.s.ctx, { kind: "notice", target: "coordinator", payload: { text: "n" } });
    const c2 = t.nextDispatch([e]);
    const t2 = t.s.thread(2);
    t.s.txns.tx("thread_start", () =>
      linkRequest(t.s.db, t.s.clock, { threadId: t2.threadId, follows: "t1", dispatchId: c2.dispatchId }),
    );
    expect(t.s.db.prepare("SELECT request_event_id AS r FROM threads WHERE id = 't2'").get()).toEqual({ r: t.op });
    expect(status(t)).toBe("open");
  });

  it("a thread started from a terminal hint's run inherits that thread's request", () => {
    const t = setup();
    t.link(1, "done");
    const hint = enqueueEvent(t.s.ctx, {
      kind: "hint",
      target: "coordinator",
      origin: "thread",
      threadId: "t1",
      payload: { text: "t1 done" },
    });
    const digest = t.s.txns.tx("dispatch", () => createDigest(t.s.ctx, [hint]));
    const c2 = t.nextDispatch([digest]);
    const t2 = t.s.thread(2);
    t.s.txns.tx("thread_start", () =>
      linkRequest(t.s.db, t.s.clock, { threadId: t2.threadId, dispatchId: c2.dispatchId }),
    );
    expect(t.s.db.prepare("SELECT request_event_id AS r FROM threads WHERE id = 't2'").get()).toEqual({ r: t.op });
  });
});

describe("settle predicate and the terminal tools (D273 rules 2-3)", () => {
  it("a live thread settles for now; without one the request is unsettled", () => {
    const t = setup();
    t.link(1, "running");
    expect(unsettledRequests(t.s.db)).toEqual([]);
    t.s.db.prepare("UPDATE threads SET state = 'done'").run();
    expect(unsettledRequests(t.s.db)).toHaveLength(1);
  });

  it("no_reply_needed and an info reply are refused with E_UNSETTLED, quoting the operator", () => {
    const t = setup();
    t.link(1, "done");
    const r = t.call("reply", { text: "ok", kind: "info" });
    expect(r).toMatchObject({
      ok: false,
      e: { code: "E_UNSETTLED", message: expect.stringContaining("fix it and create PRs") },
    });
    expect(t.s.event(t.op).status).toBe("delivered");
    expect(t.s.outMessages()).toEqual([]);
    // A later run with no operator message (t1's done hint, say) cannot end quietly either: the incident (D273).
    t.nextDispatch([enqueueEvent(t.s.ctx, { kind: "notice", target: "coordinator", payload: { text: "t1 done" } })]);
    expect(code(t.call("no_reply_needed", {}))).toBe("E_UNSETTLED");
    expect(code(t.call("reply", { text: "noted", kind: "ack" }))).toBe("E_UNSETTLED");
  });

  it("an outcome naming the request's finished threads settles it, with the state of record appended (D304)", () => {
    const t = setup();
    t.link(1, "done");
    // An outcome naming no thread of the request leaves it unsettled.
    expect(code(reply(t, { refs: { thread_ids: [] } }))).toBe("E_UNSETTLED");
    expect(status(t)).toBe("open");
    const ok = reply(t, { text: "1 of 2: fixed; the PR is not open, push it with pp deliver t1." });
    expect(code(ok)).toBe("ok");
    expect(status(t)).toBe("done");
    expect(t.s.db.prepare("SELECT settled_msg_id AS m FROM requests WHERE event_id = ?").get(t.op)).toEqual({
      m: ok.ok ? (ok.r as { message_id: string }).message_id : "",
    });
    expect(t.s.outMessages()[0]?.text).toContain("State of record (projectd, from the store):");
    expect(unsettledRequests(t.s.db)).toEqual([]);
  });

  it("an outcome while another thread of the request still works leaves it open (covered by that thread)", () => {
    const t = setup();
    t.link(1, "done");
    t.link(2, "running", { follows: "t1" });
    expect(code(reply(t, { text: "0 of 1: t1 saved the summary only; t2 writes report.md." }))).toBe("ok");
    expect(status(t)).toBe("open");
    expect(unsettledRequests(t.s.db)).toEqual([]);
    // When t2 is done, the request is unsettled until an outcome names it.
    t.s.db.prepare("UPDATE threads SET state = 'done' WHERE id = 't2'").run();
    expect(unsettledRequests(t.s.db)).toHaveLength(1);
    t.nextDispatch([enqueueEvent(t.s.ctx, { kind: "notice", target: "coordinator", payload: { text: "t2 done" } })]);
    expect(code(reply(t, { text: "1 of 1: report.md is saved.", refs: { thread_ids: ["t2"] } }))).toBe("ok");
    expect(status(t)).toBe("done");
  });

  it("a question covers the request until the operator's next message (D287)", () => {
    const t = setup();
    t.link(1, "done");
    expect(code(t.call("reply", { text: "Which repo?", kind: "info" }))).toBe("E_UNSETTLED");
    const q = t.call("reply", { text: "Which repo?", kind: "question" });
    expect(code(q)).toBe("ok");
    const asked = (
      t.s.db.prepare("SELECT asked_msg_id AS a FROM requests WHERE event_id = ?").get(t.op) as { a: string | null }
    ).a;
    expect(asked).toBe(q.ok ? (q.r as { message_id: string }).message_id : "");
    expect(unsettledRequests(t.s.db)).toEqual([]);
    expect(status(t)).toBe("open");
    // The operator writes: the question is answered, so the coordinator must settle the request again.
    t.s.db
      .transaction(() => acceptOperatorMessage(t.s.ctx, { channel: "cli", externalId: "m2", text: "the api repo" }))
      .immediate();
    expect(unsettledRequests(t.s.db)).toHaveLength(1);
  });

  it("a coordinator card from before D287 still covers its request while it is open", () => {
    const t = setup();
    t.link(1, "done");
    t.s.db
      .prepare(
        `INSERT INTO operations (id, scope, actor, tool, class, identity_digest, args_digest, args, status, created_at)
         VALUES ('op1', 's', 'coordinator', 'decision_request', 'db', 'i', 'a', '{}', 'done', 1)`,
      )
      .run();
    t.s.db
      .prepare(
        `INSERT INTO decisions (id, question, options, recommended, reason, origin, status, op_id, created_at)
         VALUES ('card1', 'Open the PR. Done?', '["Done","Drop it"]', 0, 'r', 'coordinator', 'open', 'op1', 1)`,
      )
      .run();
    t.s.db.prepare("UPDATE requests SET card_id = 'card1' WHERE event_id = ?").run(t.op);
    expect(unsettledRequests(t.s.db)).toEqual([]);
    t.s.db.prepare("UPDATE decisions SET status = 'resolved' WHERE id = 'card1'").run();
    expect(unsettledRequests(t.s.db)).toHaveLength(1);
  });

  it("operator reopen: a follow-up of a settled request reopens it", () => {
    const t = setup();
    t.link(1, "done");
    expect(code(reply(t, { text: "done: tests pass" }))).toBe("ok");
    expect(status(t)).toBe("done");
    // The operator says it is not done: the coordinator follows up, which reopens the request.
    const e = enqueueEvent(t.s.ctx, { kind: "notice", target: "coordinator", payload: { text: "n" } });
    const c2 = t.nextDispatch([e]);
    const t2 = t.s.thread(2);
    t.s.txns.tx("thread_start", () =>
      linkRequest(t.s.db, t.s.clock, { threadId: t2.threadId, follows: "t1", dispatchId: c2.dispatchId }),
    );
    expect(status(t)).toBe("open");
    // With nothing live on it again, the reopened request is unsettled.
    t.s.db.prepare("UPDATE threads SET state = 'done' WHERE id = 't2'").run();
    expect(unsettledRequests(t.s.db)).toHaveLength(1);
  });

  it("invariant: whenever a terminal tool is accepted, no open request lacks a live thread or an open question", () => {
    const t = setup();
    t.link(1, "done");
    for (const r of [t.call("reply", { text: "x", kind: "ack" }), reply(t, { refs: { thread_ids: ["t9"] } })]) {
      expect(code(r)).toBe("E_UNSETTLED");
      expect(unsettledRequests(t.s.db)).toHaveLength(1);
    }
  });
});

describe("a question restarts a waiting thread's escalation, once per ticket (D287, T18)", () => {
  const MIN = 60_000;
  function waiting(t: ReturnType<typeof setup>) {
    t.link(1, "waiting_coordinator");
    const now = t.s.clock.wallMs();
    t.s.db.prepare("UPDATE threads SET state_cause = 'ask', wait_expires_at = ? WHERE id = 't1'").run(now + 5 * MIN);
    const ticket = (id: string) => {
      t.s.db
        .prepare(
          `INSERT INTO operations (id, scope, actor, tool, class, identity_digest, args_digest, args, status, created_at)
           VALUES (?, ?, 't1', 'ask_coordinator', 'db', ?, 'x', '{}', 'done', 0)`,
        )
        .run(`op-${id}`, `sys:test:${id}`, id);
      t.s.db
        .prepare(
          `INSERT INTO tickets (id, thread_id, question, status, op_id, created_at)
           VALUES (?, 't1', 'which repo?', 'open', ?, ?)`,
        )
        .run(id, `op-${id}`, t.s.clock.wallMs());
    };
    const expiry = () =>
      (t.s.db.prepare("SELECT wait_expires_at AS w FROM threads WHERE id = 't1'").get() as { w: number }).w;
    let n = 0;
    // Each question is new text: an identical repeat would be the same operation, replayed (02 §2).
    const ask = () =>
      code(
        t.call("reply", {
          text: `Which repo? ${++n}`,
          kind: "question",
          refs: { thread_ids: ["t1"] },
        }),
      );
    const env: CardEnv = {
      db: t.s.db,
      txns: t.s.txns,
      clock: t.s.clock,
      ids: t.s.ids,
      ops: new Operations({ txns: t.s.txns, clock: t.s.clock, ids: t.s.ids }),
    };
    const fire = () => t.s.txns.tx("decision", (db) => fireWaitExpiry(env, db, "t1"));
    return { now, ticket, expiry, ask, fire };
  }

  it("the first question about a ticket moves the expiry to now + the wait window; a repeat does not", () => {
    const t = setup();
    const w = waiting(t);
    w.ticket("k1");
    expect(w.ask()).toBe("ok");
    expect(w.expiry()).toBe(w.now + 30 * MIN);
    expect(t.s.db.prepare("SELECT asked_msg_id IS NOT NULL AS a FROM tickets WHERE id = 'k1'").get()).toEqual({ a: 1 });
    t.s.clock.advance(10 * MIN);
    expect(w.ask()).toBe("ok");
    expect(w.expiry()).toBe(w.now + 30 * MIN);
    // Unanswered: the T18 card still comes when the restarted wait runs out.
    t.s.clock.advance(19 * MIN);
    expect(w.fire()).toBe("not_due");
    t.s.clock.advance(1 * MIN);
    expect(w.fire()).toBe("card");
  });

  it("a new ticket restarts it again; a question naming no thread, or a thread not waiting, changes nothing", () => {
    const t = setup();
    const w = waiting(t);
    w.ticket("k1");
    expect(code(t.call("reply", { text: "Which repo?", kind: "question" }))).toBe("ok");
    expect(w.expiry()).toBe(w.now + 5 * MIN);
    expect(w.ask()).toBe("ok");
    t.s.clock.advance(10 * MIN);
    w.ticket("k2");
    expect(w.ask()).toBe("ok");
    expect(w.expiry()).toBe(w.now + 40 * MIN);
    t.s.db.prepare("UPDATE threads SET state = 'running' WHERE id = 't1'").run();
    w.ticket("k3");
    expect(w.ask()).toBe("ok");
    expect(t.s.db.prepare("SELECT asked_msg_id AS a FROM tickets WHERE id = 'k3'").get()).toEqual({ a: null });
  });
});

describe("state of record (D273 rule 5)", () => {
  it("is built from store facts: state, last report, branch and where it is, files", () => {
    const t = setup();
    t.link(1, "done");
    t.s.db
      .prepare(
        `INSERT INTO workspaces (thread_id, kind, path, branch, status, head_sha) VALUES ('t1', 'worktree', '/w', 'pp/1-x', 'kept', 'abcdef0123456789')`,
      )
      .run();
    expect(threadRecord(t.s.db, "t1")).toBe(
      "t1 (code) done; last report: none; branch pp/1-x head abcdef0123, not seen on the remote; no files saved",
    );
    t.s.db.prepare("UPDATE workspaces SET push_remote = 'origin', pushed_sha = 'abcdef0123456789'").run();
    expect(threadRecord(t.s.db, "t1")).toContain("on origin at abcdef0123 (seen by projectd)");
  });
});

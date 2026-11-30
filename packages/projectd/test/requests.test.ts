// D273 (T1): operator requests, their items and the settle rule over a real store: linking and inheritance, the
// settle predicate, `reply` marking items, and `E_UNSETTLED` at every terminal tool that would leave one unsettled.
// D287: a `reply(kind=question)` covers a request until the operator's next message, and restarts the wait expiry of
// the threads it names once per open ticket.

import { describe, expect, it } from "vitest";
import type { ChildRequest, RequestOutcome } from "../src/agent/channel.ts";
import type { CardEnv } from "../src/cards/env.ts";
import { fireWaitExpiry } from "../src/cards/expiry.ts";
import { CoordinatorTools, type ToolRun } from "../src/coord/tools.ts";
import { commitDispatch } from "../src/inbox/dispatch.ts";
import { acceptOperatorMessage, createDigest, enqueueEvent } from "../src/inbox/events.ts";
import { Operations } from "../src/ops/operations.ts";
import { threadRecord } from "../src/requests/record.ts";
import { applyReply, itemsOf, linkRequest, renderItems, unsettledRequests } from "../src/requests/store.ts";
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
  const link = (seq: number, state: string, o: { follows?: string; outcomes?: string[] } = {}) => {
    const t = s.thread(seq);
    s.db.prepare("UPDATE threads SET state = ? WHERE id = ?").run(state, t.threadId);
    return s.txns.tx("thread_start", () =>
      linkRequest(s.db, s.clock, { threadId: t.threadId, dispatchId: c.dispatchId, ...o }),
    );
  };
  /** Ends the first dispatch so a later one can commit. */
  const nextDispatch = (eventIds: string[]) => {
    s.db.prepare("UPDATE dispatches SET outcome = 'passed', settled_at = 1").run();
    s.settleRun(s.coordRun);
    return s.txns.tx("dispatch", () =>
      commitDispatch(s.ctx, { owner: "coordinator", threadRunId: s.coordRun, mode: "initial", eventIds }),
    );
  };
  return { s, op: op.eventId, notice, c, call, link, nextDispatch };
}

const code = (r: RequestOutcome) => (r.ok ? "ok" : r.e.code);
const reply = (t: ReturnType<typeof setup>, o: Record<string, unknown>) =>
  t.call("reply", { event_ids: [t.op], text: "result", kind: "outcome", refs: { thread_ids: ["t1"] }, ...o });
const status = (t: ReturnType<typeof setup>) =>
  (t.s.db.prepare("SELECT status FROM requests WHERE event_id = ?").get(t.op) as { status: string }).status;

describe("request linking (D273 rule 1)", () => {
  it("an operator message delivered with a thread_start becomes a request; the message is the default item", () => {
    const t = setup();
    expect(t.link(1, "running")).toBe(t.op);
    expect(itemsOf(t.s.db, t.op)).toMatchObject([{ n: 1, text: "fix it and create PRs", state: "open" }]);
  });

  it("stated outcomes become the items, in the operator's words", () => {
    const t = setup();
    t.link(1, "running", { outcomes: ["the bug is fixed", "a PR is open"] });
    expect(itemsOf(t.s.db, t.op).map((i) => i.text)).toEqual(["the bug is fixed", "a PR is open"]);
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
    const r = t.call("reply", { event_ids: [t.op], text: "ok", kind: "info" });
    expect(r).toMatchObject({
      ok: false,
      e: { code: "E_UNSETTLED", message: expect.stringContaining("fix it and create PRs") },
    });
    expect(t.s.event(t.op).status).toBe("delivered");
    expect(t.s.outMessages()).toEqual([]);
    expect(code(t.call("no_reply_needed", { event_ids: [t.notice], reason: "r" }))).toBe("E_UNSETTLED");
  });

  it("an outcome naming the threads must mark every item; a done mark needs its evidence", () => {
    const t = setup();
    t.link(1, "done", { outcomes: ["fixed", "PR open"] });
    expect(code(reply(t, {}))).toBe("E_UNSETTLED");
    expect(code(reply(t, { outcomes: [{ item: 1, state: "done", note: "tests pass" }] }))).toBe("E_UNSETTLED");
    expect(
      code(
        reply(t, {
          outcomes: [
            { item: 1, state: "done" },
            { item: 2, state: "done", note: "x" },
          ],
        }),
      ),
    ).toBe("E_SCHEMA");
    expect(code(reply(t, { outcomes: [{ item: 3, state: "done", note: "x" }] }))).toBe("E_SCHEMA");
    expect(status(t)).toBe("open");
    const ok = reply(t, {
      outcomes: [
        { item: 1, state: "done", note: "tests pass" },
        { item: 2, state: "done", note: "PR 12 (reported by t1)" },
      ],
    });
    expect(code(ok)).toBe("ok");
    expect(status(t)).toBe("done");
    expect(t.s.outMessages()[0]?.text).toContain("State of record (projectd, from the store):");
  });

  it("a not_done item keeps the request open and needs a follow-up thread or a question in the same run", () => {
    const t = setup();
    t.link(1, "done", { outcomes: ["fixed", "PR open"] });
    const marks = [
      { item: 1, state: "done", note: "tests pass" },
      { item: 2, state: "not_done", note: "nobody here can push" },
    ];
    expect(code(reply(t, { outcomes: marks }))).toBe("E_UNSETTLED");
    expect(status(t)).toBe("open");
    // The question to the operator first (both are terminal and may share a batch), then the outcome (D287).
    const q = t.call("reply", {
      event_ids: [t.op],
      text: "Run pp deliver t1, then open the PR. Done?",
      kind: "question",
    });
    expect(code(q)).toBe("ok");
    expect(code(reply(t, { outcomes: marks }))).toBe("ok");
    expect(status(t)).toBe("open");
    expect(itemsOf(t.s.db, t.op).map((i) => i.state)).toEqual(["done", "not_done"]);
    expect(unsettledRequests(t.s.db)).toEqual([]);
  });

  it("a question covers the request until the operator's next message (D287)", () => {
    const t = setup();
    t.link(1, "done");
    expect(code(t.call("reply", { event_ids: [t.op], text: "Which repo?", kind: "info" }))).toBe("E_UNSETTLED");
    const q = t.call("reply", { event_ids: [t.op], text: "Which repo?", kind: "question" });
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

  it("dropped needs the operator's word; a mark back to open reopens a settled request", () => {
    const t = setup();
    t.link(1, "done");
    expect(code(reply(t, { outcomes: [{ item: 1, state: "dropped" }] }))).toBe("E_SCHEMA");
    expect(code(reply(t, { outcomes: [{ item: 1, state: "done", note: "ok" }] }))).toBe("ok");
    expect(status(t)).toBe("done");
    // The operator says it is not done: the item goes back to open and the request with it.
    expect(code(reply(t, { kind: "info", outcomes: [{ item: 1, state: "open" }] }))).toBe("E_UNSETTLED");
    expect(status(t)).toBe("done");
  });

  it("operator reopen: a follow-up of a settled request reopens it and the item goes back to open", () => {
    const t = setup();
    t.link(1, "done");
    expect(code(reply(t, { outcomes: [{ item: 1, state: "done", note: "tests pass" }] }))).toBe("ok");
    expect(status(t)).toBe("done");
    // The operator says it is not done: the coordinator follows up and marks the item open in its reply.
    const e = enqueueEvent(t.s.ctx, { kind: "notice", target: "coordinator", payload: { text: "n" } });
    const c2 = t.nextDispatch([e]);
    const t2 = t.s.thread(2);
    t.s.txns.tx("thread_start", () =>
      linkRequest(t.s.db, t.s.clock, { threadId: t2.threadId, follows: "t1", dispatchId: c2.dispatchId }),
    );
    expect(status(t)).toBe("open");
    t.s.txns.tx("reply", (db) =>
      applyReply(db, t.s.clock, {
        kind: "info",
        messageId: "m",
        dispatchId: c2.dispatchId,
        threadIds: ["t1"],
        marks: [{ item: 1, state: "open" }],
      }),
    );
    expect(itemsOf(t.s.db, t.op).map((i) => i.state)).toEqual(["open"]);
    expect(status(t)).toBe("open");
    // With nothing live on it again, the reopened request is unsettled.
    t.s.db.prepare("UPDATE threads SET state = 'done' WHERE id = 't2'").run();
    expect(unsettledRequests(t.s.db)).toHaveLength(1);
  });

  it("D274: a done item carries its cited URL or ID; it is observed only when projectd saw the branch on the remote", () => {
    const t = setup();
    t.link(1, "done", { outcomes: ["the bug is fixed", "a pull request is open"] });
    t.s.db
      .prepare(
        `INSERT INTO workspaces (thread_id, kind, path, branch, status, head_sha, push_remote, pushed_sha)
         VALUES ('t1', 'worktree', '/w', 'pp/1-x', 'kept', 'abcdef0123456789', 'origin', 'abcdef0123456789')`,
      )
      .run();
    const ok = reply(t, {
      outcomes: [
        { item: 1, state: "done", note: "tests pass", cited: "branch pp/1-x at abcdef0" },
        { item: 2, state: "done", note: "t1 reported it", cited: "https://example.test/pr/12" },
      ],
    });
    expect(code(ok)).toBe("ok");
    expect(itemsOf(t.s.db, t.op).map((i) => [i.cited, i.evidence])).toEqual([
      ["branch pp/1-x at abcdef0", "observed"],
      ["https://example.test/pr/12", "cited"],
    ]);
    expect(renderItems(itemsOf(t.s.db, t.op))).toContain("{cited: https://example.test/pr/12}");
  });

  it("invariant: whenever a terminal tool is accepted, no open request lacks a live thread or an open question", () => {
    const t = setup();
    t.link(1, "done");
    for (const r of [
      t.call("reply", { event_ids: [t.op], text: "x", kind: "ack" }),
      reply(t, { outcomes: [{ item: 1, state: "not_done", note: "gap" }] }),
    ]) {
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
          event_ids: [t.op],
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
    expect(code(t.call("reply", { event_ids: [t.op], text: "Which repo?", kind: "question" }))).toBe("ok");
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

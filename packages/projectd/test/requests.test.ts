// D273 (T1): operator requests, their items and the settle rule over a real store: linking and inheritance, the
// settle predicate, `reply` marking items, and `E_UNSETTLED` at every terminal tool that would leave one unsettled.

import { describe, expect, it } from "vitest";
import type { ChildRequest, RequestOutcome } from "../src/agent/channel.ts";
import { CoordinatorTools, type ToolRun } from "../src/coord/tools.ts";
import { commitDispatch } from "../src/inbox/dispatch.ts";
import { acceptOperatorMessage, createDigest, enqueueEvent } from "../src/inbox/events.ts";
import { Operations } from "../src/ops/operations.ts";
import { threadRecord } from "../src/requests/record.ts";
import { applyReply, attachCard, itemsOf, linkRequest, renderItems, unsettledRequests } from "../src/requests/store.ts";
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
  it("a live thread or an open card settles for now; neither is unsettled", () => {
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

  it("a not_done item keeps the request open and needs a follow-up thread or a card in the same run", () => {
    const t = setup();
    t.link(1, "done", { outcomes: ["fixed", "PR open"] });
    const marks = [
      { item: 1, state: "done", note: "tests pass" },
      { item: 2, state: "not_done", note: "nobody here can push" },
    ];
    expect(code(reply(t, { outcomes: marks }))).toBe("E_UNSETTLED");
    expect(status(t)).toBe("open");
    // A decision card first (both are terminal tools and may share a batch), then the outcome.
    t.s.db
      .prepare(
        `INSERT INTO operations (id, scope, actor, tool, class, identity_digest, args_digest, args, status, created_at)
         VALUES ('op1', 's', 'coordinator', 'decision_request', 'db', 'i', 'a', '{}', 'done', 1)`,
      )
      .run();
    t.s.db
      .prepare(
        `INSERT INTO decisions (id, question, options, recommended, reason, origin, status, op_id, created_at)
         VALUES ('card1', 'Run pp deliver t1, then open the PR. Done?', '["Done","Drop it"]', 0, 'r', 'coordinator', 'open', 'op1', 1)`,
      )
      .run();
    t.s.txns.tx("decision", (db) => attachCard(db, "card1"));
    expect(code(reply(t, { outcomes: marks }))).toBe("ok");
    expect(status(t)).toBe("open");
    expect(itemsOf(t.s.db, t.op).map((i) => i.state)).toEqual(["done", "not_done"]);
    expect(unsettledRequests(t.s.db)).toEqual([]);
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

  it("invariant: whenever a terminal tool is accepted, no open request lacks a live thread and an open card", () => {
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

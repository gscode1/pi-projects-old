// M4-10 (T1): the decision-card core (D10, D65, D66; 01 T18/T19/T22/T23/O3, §1.5-§1.6): `decision_request` and
// `decision_close`, ticket links that hold T18, card posts `messages(kind='card')`, projectd card options and the
// `decision.answer` socket method with its CAS.

import { DecisionView } from "@pp/protocol";
import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import type { ChildRequest } from "../src/agent/channel.ts";
import { answerDecision, addCardMethods } from "../src/cards/methods.ts";
import { cardCoordinatorHandlers } from "../src/cards/coordinator.ts";
import { createProjectdCard } from "../src/cards/create.ts";
import type { CardEnv } from "../src/cards/env.ts";
import { expireWaits, fireWaitExpiry } from "../src/cards/expiry.ts";
import { decisionOutcome } from "../src/cards/run-end.ts";
import { listDecisions } from "../src/cards/rows.ts";
import { CoordinatorTools, type ToolRun } from "../src/coord/tools.ts";
import { commitDispatch } from "../src/inbox/dispatch.ts";
import { acceptOperatorMessage } from "../src/inbox/events.ts";
import type { MethodTable } from "../src/opsock/methods.ts";
import { Operations } from "../src/ops/operations.ts";
import type { ThreadState } from "../src/thread/machine.ts";
import { inboxStore } from "./inbox-fixture.ts";

const MIN = 60_000;

function setup() {
  const s = inboxStore();
  const ops = new Operations({ txns: s.txns, clock: s.clock, ids: s.ids });
  let readied = 0;
  const env: CardEnv = { db: s.db, txns: s.txns, clock: s.clock, ids: s.ids, ops, onReady: () => readied++ };
  const threads = [s.thread(1), s.thread(2)];

  const message = (text: string) =>
    s.db.transaction(() => acceptOperatorMessage(s.ctx, { channel: "cli", externalId: s.ids(), text })).immediate();
  const op = message("should t1 use sqlite?");
  const c = s.txns.tx("dispatch", () =>
    commitDispatch(s.ctx, { owner: "coordinator", threadRunId: s.coordRun, mode: "initial", eventIds: [op.eventId] }),
  );
  const run: ToolRun = { dispatchId: c.dispatchId, runGen: c.runGen, scope: c.scopeEventId, terminalAccepted: false };
  const tools = new CoordinatorTools({
    db: s.db,
    txns: s.txns,
    clock: s.clock,
    ids: s.ids,
    ops,
    push: () => false,
    onOutbound: () => undefined,
    run: () => run,
    handlers: new Map(cardCoordinatorHandlers(env)),
  });
  let n = 0;
  const call = (m: string, args: unknown) => {
    const p: ChildRequest["p"] = { tool_call_id: `c${++n}`, args, raw_args: args };
    run.terminalAccepted = false;
    const out = tools.handle({ id: n, m, p });
    // Card handlers are synchronous; only thread_start (M4-3) may return a promise.
    if (out instanceof Promise) throw new Error(`${m} returned a promise`);
    return out;
  };

  const setState = (
    tid: string,
    state: ThreadState,
    cause: string | null = null,
    waitExpiresAt: number | null = null,
  ) =>
    s.db
      .prepare("UPDATE threads SET state = ?, state_cause = ?, wait_expires_at = ? WHERE id = ?")
      .run(state, cause, waitExpiresAt, tid);
  const thread = (tid: string) =>
    s.db
      .prepare(
        `SELECT state, state_cause, deadline_ms, extensions, cap_raises, restarts_used, provider_error_streak
         FROM threads WHERE id = ?`,
      )
      .get(tid) as {
      state: string;
      state_cause: string | null;
      deadline_ms: number;
      extensions: number;
      cap_raises: number;
      restarts_used: number;
      provider_error_streak: number;
    };
  const ticket = (tid: string, options: string[] | null = null): string => {
    const id = s.ids();
    const opId = s.ids();
    s.db
      .prepare(
        `INSERT INTO operations (id, scope, actor, tool, class, identity_digest, args_digest, args, status, created_at)
         VALUES (?, ?, ?, 'ask_coordinator', 'db', ?, 'x', '{}', 'done', 0)`,
      )
      .run(opId, `sys:test:${id}`, tid, id);
    s.db
      .prepare(
        `INSERT INTO tickets (id, thread_id, question, options, status, op_id, created_at)
         VALUES (?, ?, 'sqlite or postgres?', ?, 'open', ?, ?)`,
      )
      .run(id, tid, options === null ? null : JSON.stringify(options), opId, s.clock.wallMs());
    return id;
  };
  const ticketRow = (id: string) =>
    s.db.prepare("SELECT status, decision_id, answer_event_id FROM tickets WHERE id = ?").get(id) as {
      status: string;
      decision_id: string | null;
      answer_event_id: string | null;
    };
  const card = (id: string) =>
    s.db.prepare("SELECT * FROM decisions WHERE id = ?").get(id) as {
      status: string;
      resolved_by: string | null;
      answer: number | null;
      answered_by_message_id: string | null;
      origin: string;
      options: string;
    };
  const events = (target: string, kind: string) =>
    s.db
      .prepare("SELECT id, payload, status FROM events WHERE target = ? AND kind = ? ORDER BY id")
      .all(target, kind) as { id: string; payload: string; status: string }[];
  const hints = () => events("coordinator", "hint").map((h) => JSON.parse(h.payload) as Record<string, unknown>);
  const request = (extra: Record<string, unknown> = {}) =>
    call("decision_request", {
      event_ids: [op.eventId],
      question: "Which database should t1 use?",
      options: ["sqlite", "postgres"],
      recommended: 0,
      reason: "the brief does not say",
      ...extra,
    });

  return {
    s,
    env,
    ops,
    op,
    run,
    call,
    request,
    message,
    setState,
    thread,
    ticket,
    ticketRow,
    card,
    events,
    hints,
    t1: threads[0]?.threadId ?? "t1",
    t2: threads[1]?.threadId ?? "t2",
    readied: () => readied,
  };
}

type Out = ReturnType<ReturnType<typeof setup>["call"]>;
const err = (r: Out) => (r.ok ? undefined : r.e.code);
const res = (r: Out) => (r.ok ? (r.r as Record<string, unknown>) : { error: r.e });
const decisionId = (r: Out) => String(res(r)["decision_id"]);

describe("decision_request (04 §1.3, D10, D65; T22/T23)", () => {
  it("a waiting thread: card + post + ticket links + T22, and the operator event is acked", () => {
    const x = setup();
    x.setState(x.t1, "waiting_coordinator", "ask");
    const k1 = x.ticket(x.t1, ["sqlite", "postgres"]);
    const k2 = x.ticket(x.t1);
    const r = x.request({ thread_id: x.t1 });
    expect(r.ok).toBe(true);
    expect(res(r)).toMatchObject({ unacked: [], replayed: false });
    const id = decisionId(r);
    expect(x.card(id)).toMatchObject({ status: "open", origin: "coordinator" });
    expect(x.thread(x.t1)).toMatchObject({ state: "waiting_operator", state_cause: "decision" });
    expect(x.ticketRow(k1).decision_id).toBe(id);
    expect(x.ticketRow(k2).decision_id).toBe(id);
    const posts = x.s.db
      .prepare("SELECT kind, author, decision_id, text FROM messages WHERE dir = 'out' AND kind = 'card'")
      .all() as { kind: string; author: string; decision_id: string; text: string }[];
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ author: "projectd", decision_id: id });
    expect(posts[0]?.text).toContain("[0] sqlite  (recommended)");
    expect(x.s.event(x.op.eventId).status).toBe("acked");
  });

  it("ticket_id links only that ticket and names its thread", () => {
    const x = setup();
    x.setState(x.t1, "waiting_coordinator", "ask");
    const k1 = x.ticket(x.t1);
    const k2 = x.ticket(x.t1);
    const id = decisionId(x.request({ ticket_id: k2 }));
    expect(x.ticketRow(k1).decision_id).toBeNull();
    expect(x.ticketRow(k2).decision_id).toBe(id);
    expect(listDecisions(x.s.db)[0]).toMatchObject({ thread_id: x.t1, ticket_ids: [k2] });
  });

  it("a running thread keeps its state (T23); O3 applies at run end for checkpoint and waiting only", () => {
    const x = setup();
    const id = decisionId(x.request({ thread_id: x.t1 }));
    expect(x.thread(x.t1).state).toBe("running");
    expect(decisionOutcome(x.s.db, x.t1, "checkpoint")).toEqual({
      next: "stop",
      row: "T9",
      to: "waiting_operator",
      cause: "decision",
    });
    expect(decisionOutcome(x.s.db, x.t1, "waiting", "T14")).toMatchObject({ row: "T14" });
    expect(decisionOutcome(x.s.db, x.t1, "done")).toBeNull();
    expect(decisionOutcome(x.s.db, x.t2, "checkpoint")).toBeNull();
    // Answered while running: the answer waits in the inbox for the next dispatch (01 §1.5), no state change.
    expect(answerDecision(x.env, { decision_id: id, option: 1 }).status).toBe("resolved");
    expect(x.thread(x.t1).state).toBe("running");
    expect(x.events(x.t1, "decision_answer")).toHaveLength(1);
    expect(decisionOutcome(x.s.db, x.t1, "checkpoint")).toBeNull();
  });

  it("without a thread the card blocks nothing (D10)", () => {
    const x = setup();
    const id = decisionId(x.request());
    expect(x.thread(x.t1).state).toBe("running");
    expect(listDecisions(x.s.db, "open")).toMatchObject([{ decision_id: id, ticket_ids: [] }]);
  });

  it.each([
    ["E_NOT_FOUND", { thread_id: "t9" }],
    ["E_NO_TICKET", { ticket_id: "nope" }],
    ["E_SCHEMA", { recommended: 2 }],
    ["E_NOT_DELIVERED", { event_ids: ["01JA0000000000000000000000"] }],
  ])("%s rolls back the whole call", (code, extra) => {
    const x = setup();
    expect(err(x.request(extra))).toBe(code);
    expect(listDecisions(x.s.db)).toEqual([]);
    expect(x.s.event(x.op.eventId).status).toBe("delivered");
  });

  it("E_STATE for a terminal thread; E_NO_TICKET for another thread's ticket", () => {
    const x = setup();
    const k = x.ticket(x.t2);
    expect(err(x.request({ thread_id: x.t1, ticket_id: k }))).toBe("E_NO_TICKET");
    x.setState(x.t1, "done");
    expect(err(x.request({ thread_id: x.t1 }))).toBe("E_STATE");
  });

  it("an identical repeat is one card (02 §2), replayed", () => {
    const x = setup();
    const a = x.request({ thread_id: x.t1 });
    const b = x.request({ thread_id: x.t1 });
    expect(res(b)).toMatchObject({ decision_id: decisionId(a), replayed: true, unacked: [] });
    expect(listDecisions(x.s.db)).toHaveLength(1);
    expect(err(x.request({ thread_id: x.t1, reason: "other" }))).toBe("E_CONFLICT");
  });
});

describe("T-decision: decision.answer (T19, D65, P4)", () => {
  it("a blocking card: tickets satisfied by one answer event, digest hint, ack post, T19 → ready", () => {
    const x = setup();
    x.setState(x.t1, "waiting_coordinator", "ask");
    const k = x.ticket(x.t1, ["sqlite", "postgres"]);
    const id = decisionId(x.request({ thread_id: x.t1 }));
    const r = answerDecision(x.env, { decision_id: id, option: 1 });
    expect(r).toEqual({ status: "resolved", note: "answered: postgres" });
    expect(x.card(id)).toMatchObject({ status: "resolved", resolved_by: "operator", answer: 1 });
    const [ev] = x.events(x.t1, "decision_answer");
    expect(JSON.parse(ev?.payload ?? "{}")).toMatchObject({ decision_id: id, option: 1, label: "postgres" });
    expect(x.ticketRow(k)).toMatchObject({ status: "satisfied", answer_event_id: ev?.id });
    expect(x.thread(x.t1)).toMatchObject({ state: "ready", state_cause: null });
    expect(x.readied()).toBe(1);
    expect(x.hints().some((h) => h["flush"] === "card_answered" && h["decision_id"] === id)).toBe(true);
    const ack = x.s.db
      .prepare("SELECT decision_id FROM messages WHERE dir = 'out' AND kind = 'ack' AND author = 'projectd'")
      .all();
    expect(ack).toEqual([{ decision_id: id }]);

    // The loser of the CAS changes nothing and is told when (01 §1.5).
    const again = answerDecision(x.env, { decision_id: id, option: 0 });
    expect(again.status).toBe("already_resolved");
    expect(again.note).toMatch(/^already answered at .*: postgres$/);
    expect(x.events(x.t1, "decision_answer")).toHaveLength(1);
  });

  it("with two open cards the thread waits until the last one is answered", () => {
    const x = setup();
    x.setState(x.t1, "ready");
    const a = decisionId(x.request({ thread_id: x.t1 }));
    const b = decisionId(x.request({ thread_id: x.t1, question: "And the ORM?" }));
    answerDecision(x.env, { decision_id: a, option: 0 });
    expect(x.thread(x.t1).state).toBe("waiting_operator");
    answerDecision(x.env, { decision_id: b, option: 1 });
    expect(x.thread(x.t1).state).toBe("ready");
  });

  it("a non-blocking card's answer is a card event to the coordinator (D10)", () => {
    const x = setup();
    const id = decisionId(x.request());
    answerDecision(x.env, { decision_id: id, option: 0, text: "and keep it simple" });
    const [ev] = x.events("coordinator", "card_event");
    expect(JSON.parse(ev?.payload ?? "{}")).toMatchObject({
      decision_id: id,
      label: "sqlite",
      text: "and keep it simple",
    });
  });

  it("E_NOT_FOUND for an unknown card, E_SCHEMA for an option past the card's", () => {
    const x = setup();
    const id = decisionId(x.request());
    expect(() => answerDecision(x.env, { decision_id: "01JA0000000000000000000000", option: 0 })).toThrow(
      expect.objectContaining({ code: "E_NOT_FOUND" }),
    );
    expect(() => answerDecision(x.env, { decision_id: id, option: 2 })).toThrow(
      expect.objectContaining({ code: "E_SCHEMA" }),
    );
  });
});

describe("decision_close (01 §1.5, 03 §6.1)", () => {
  it("closes a coordinator card from a later operator message; that message closes no other card", () => {
    const x = setup();
    x.setState(x.t1, "waiting_coordinator", "ask");
    const id = decisionId(x.request({ thread_id: x.t1 }));
    const other = decisionId(x.request({ question: "Another one?" }));
    const later = x.message("use postgres");
    const r = x.call("decision_close", { decision_id: id, option: 1, operator_message_id: later.messageId });
    expect(res(r)).toEqual({ decision_id: id, status: "resolved", replayed: false });
    expect(x.card(id)).toMatchObject({ resolved_by: "operator", answer: 1, answered_by_message_id: later.messageId });
    expect(x.thread(x.t1).state).toBe("ready");
    // It does not ack the operator event: that still needs reply (§5.2).
    expect(x.s.event(later.eventId).status).toBe("queued");
    const reuse = x.call("decision_close", { decision_id: other, option: 0, operator_message_id: later.messageId });
    expect(err(reuse)).toBe("E_INVALID_SOURCE");
    // An identical repeat replays; the card is not open any more for another option.
    const repeat = x.call("decision_close", { decision_id: id, option: 1, operator_message_id: later.messageId });
    expect(res(repeat)).toMatchObject({ status: "resolved", replayed: true });
  });

  it("rejects a projectd card, an earlier or non-operator message and a closed card", () => {
    const x = setup();
    const id = decisionId(x.request());
    expect(err(x.call("decision_close", { decision_id: id, option: 0, operator_message_id: x.op.messageId }))).toBe(
      "E_INVALID_SOURCE",
    );
    const reply = x.s.db.prepare("SELECT id FROM messages WHERE dir = 'out' LIMIT 1").get() as { id: string };
    expect(err(x.call("decision_close", { decision_id: id, option: 0, operator_message_id: reply.id }))).toBe(
      "E_INVALID_SOURCE",
    );
    answerDecision(x.env, { decision_id: id, option: 0 });
    const m = x.message("ok");
    expect(err(x.call("decision_close", { decision_id: id, option: 0, operator_message_id: m.messageId }))).toBe(
      "E_STATE",
    );

    x.setState(x.t1, "waiting_operator", "deadline");
    const p = x.s.txns.tx("decision", (db) =>
      createProjectdCard(x.env, db, { threadId: x.t1, cause: "deadline", since: 1 }),
    );
    const m2 = x.message("extend");
    const r = x.call("decision_close", { decision_id: p.decisionId, option: 0, operator_message_id: m2.messageId });
    expect(err(r)).toBe("E_NOT_ALLOWED");
  });
});

describe("T18 and ticket links (D65, D76)", () => {
  it("an expired ask wait gets a projectd card with the ticket's options + cancel; its answer satisfies the ticket", () => {
    const x = setup();
    const now = x.s.clock.wallMs();
    x.setState(x.t1, "waiting_coordinator", "ask", now + 30 * MIN);
    const k = x.ticket(x.t1, ["a", "b", "c", "d"]);
    expireWaits(x.env);
    expect(x.thread(x.t1).state).toBe("waiting_coordinator");
    x.s.clock.advance(30 * MIN);
    expireWaits(x.env);
    expect(x.thread(x.t1)).toMatchObject({ state: "waiting_operator", state_cause: "ask" });
    const [view] = listDecisions(x.s.db, "open");
    expect(view).toMatchObject({
      origin: "projectd",
      thread_id: x.t1,
      options: ["a", "b", "c", "d", "cancel the thread"],
    });
    expect(Value.Check(DecisionView, view)).toBe(true);
    expect(x.ticketRow(k).decision_id).toBe(view?.decision_id);
    expect(x.hints().some((h) => h["flush"] === "card_created")).toBe(true);
    // The tick again: the thread is no longer waiting for the coordinator, so no second card.
    expireWaits(x.env);
    expect(listDecisions(x.s.db)).toHaveLength(1);
    answerDecision(x.env, { decision_id: view?.decision_id ?? "", option: 2 });
    expect(x.ticketRow(k).status).toBe("satisfied");
    expect(x.thread(x.t1).state).toBe("ready");
  });

  it("an open card linked to an open ticket holds T18; once answered, T18 may fire", () => {
    const x = setup();
    const k = x.ticket(x.t1);
    const id = decisionId(x.request({ ticket_id: k })); // running: T23
    // The run ended into waiting_coordinator(ask) (e.g. O7); the linked card is still open.
    x.setState(x.t1, "waiting_coordinator", "ask", x.s.clock.wallMs());
    expect(x.s.txns.tx("decision", (db) => fireWaitExpiry(x.env, db, x.t1))).toBe("held_by_card");
    expect(x.thread(x.t1).state).toBe("waiting_coordinator");
    // A reply(kind=question) links nothing: only the card holds the expiry. Answer it and reopen the ticket.
    answerDecision(x.env, { decision_id: id, option: 0 });
    x.s.db.prepare("UPDATE tickets SET status = 'open' WHERE id = ?").run(k);
    expect(x.s.txns.tx("decision", (db) => fireWaitExpiry(x.env, db, x.t1))).toBe("card");
  });

  it("other causes get resume / re-brief / cancel", () => {
    const x = setup();
    x.setState(x.t1, "waiting_coordinator", "no_report", x.s.clock.wallMs());
    expireWaits(x.env);
    expect(listDecisions(x.s.db, "open")[0]?.options).toEqual([
      "resume",
      "re-brief (pp decide --text)",
      "cancel the thread",
    ]);
  });
});

describe("projectd card options (01 §1.6, D66)", () => {
  function projectdCard(x: ReturnType<typeof setup>, cause: string, state: ThreadState = "waiting_operator") {
    x.setState(x.t1, state, cause);
    return x.s.txns.tx("decision", (db) => createProjectdCard(x.env, db, { threadId: x.t1, cause, since: 1 }))
      .decisionId;
  }

  it("resume: a notice and ready; provider_error resets the streak", () => {
    const x = setup();
    x.s.db.prepare("UPDATE threads SET provider_error_streak = 3 WHERE id = ?").run(x.t1);
    const id = projectdCard(x, "provider_error");
    answerDecision(x.env, { decision_id: id, option: 0 });
    expect(x.thread(x.t1)).toMatchObject({ state: "ready", provider_error_streak: 0 });
    expect(JSON.parse(x.events(x.t1, "notice")[0]?.payload ?? "{}")).toEqual({ text: "operator: resume" });
  });

  it("re-brief needs text; the text reaches the thread as the answer", () => {
    const x = setup();
    const id = projectdCard(x, "no_progress");
    expect(() => answerDecision(x.env, { decision_id: id, option: 1 })).toThrow(
      expect.objectContaining({ code: "E_SCHEMA" }),
    );
    expect(x.card(id).status).toBe("open");
    answerDecision(x.env, { decision_id: id, option: 1, text: "focus on the parser only" });
    expect(JSON.parse(x.events(x.t1, "decision_answer")[0]?.payload ?? "{}")).toMatchObject({
      text: "focus on the parser only",
    });
    expect(x.thread(x.t1).state).toBe("ready");
  });

  it("extend adds the extension percent of the type deadline; raise adds a cap step", () => {
    const x = setup();
    const before = x.thread(x.t1).deadline_ms;
    answerDecision(x.env, { decision_id: projectdCard(x, "deadline"), option: 0 });
    // code: 8 h × 50 %.
    expect(x.thread(x.t1)).toMatchObject({ state: "ready", deadline_ms: before + 240 * MIN, extensions: 1 });
    answerDecision(x.env, { decision_id: projectdCard(x, "thread_cost"), option: 0 });
    expect(x.thread(x.t1)).toMatchObject({ state: "ready", cap_raises: 1 });
  });

  it("cancel: T24, the thread's other cards and tickets cancelled, a late answer says so", () => {
    const x = setup();
    const k = x.ticket(x.t1);
    const id = projectdCard(x, "deadline");
    const other = x.s.txns.tx("decision", (db) =>
      createProjectdCard(x.env, db, { threadId: x.t1, cause: "thread_cost", since: 2 }),
    ).decisionId;
    answerDecision(x.env, { decision_id: id, option: 1 });
    expect(x.thread(x.t1).state).toBe("cancelled");
    expect(x.card(other).status).toBe("cancelled");
    expect(x.ticketRow(k).status).toBe("cancelled");
    const late = answerDecision(x.env, { decision_id: other, option: 0 });
    expect(late.status).toBe("cancelled");
    expect(late.note).toMatch(/^thread cancelled at /);
  });

  it("T25 restart card: yes → T26 ready with the budget reset; no keeps failed", () => {
    const x = setup();
    x.s.db.prepare("UPDATE threads SET restarts_used = 2 WHERE id = ?").run(x.t1);
    const no = projectdCard(x, "restart", "failed");
    answerDecision(x.env, { decision_id: no, option: 1 });
    expect(x.thread(x.t1).state).toBe("failed");
    const yes = x.s.txns.tx("decision", (db) =>
      createProjectdCard(x.env, db, { threadId: x.t1, cause: "restart", since: 2 }),
    ).decisionId;
    answerDecision(x.env, { decision_id: yes, option: 0 });
    expect(x.thread(x.t1)).toMatchObject({ state: "ready", restarts_used: 0 });
  });

  it("the same cause and entry is one card (sys:card operation)", () => {
    const x = setup();
    x.setState(x.t1, "waiting_operator", "deadline");
    const mk = () =>
      x.s.txns.tx("decision", (db) => createProjectdCard(x.env, db, { threadId: x.t1, cause: "deadline", since: 7 }));
    const a = mk();
    const b = mk();
    expect(b).toEqual({ decisionId: a.decisionId, replayed: true });
  });
});

describe("operator-socket card methods (04 §3)", () => {
  it("decision.answer is ancestry-gated, decisions.list is open", () => {
    const x = setup();
    const table: MethodTable = addCardMethods(new Map(), () => x.env);
    expect(table.get("decision.answer")?.gate).toBe("ancestry");
    expect(table.get("decisions.list")?.gate).toBe("none");
  });
});

describe("T-decision race: pp decide against decision_close (01 §1.5, P4; M6-5)", () => {
  const winners = (x: ReturnType<typeof setup>, id: string) => ({
    audits: (
      x.s.db.prepare("SELECT detail FROM audit WHERE action = 'card_answered'").all() as { detail: string }[]
    ).filter((a) => (JSON.parse(a.detail) as { decision_id: string }).decision_id === id).length,
    acks: x.s.db
      .prepare("SELECT count(*) AS n FROM messages WHERE dir = 'out' AND kind = 'ack' AND decision_id = ?")
      .get(id) as { n: number },
  });

  it("pp decide first: decision_close gets E_STATE and changes nothing", () => {
    const x = setup();
    x.setState(x.t1, "waiting_coordinator", "ask");
    const id = decisionId(x.request({ thread_id: x.t1 }));
    const m = x.message("go with postgres");
    expect(answerDecision(x.env, { decision_id: id, option: 1 })).toMatchObject({ status: "resolved" });
    expect(err(x.call("decision_close", { decision_id: id, option: 0, operator_message_id: m.messageId }))).toBe(
      "E_STATE",
    );
    expect(x.card(id)).toMatchObject({ resolved_by: "operator", answer: 1, answered_by_message_id: null });
    expect(x.events(x.t1, "decision_answer")).toHaveLength(1);
    expect(winners(x, id).audits).toBe(1);
    expect(winners(x, id).acks.n).toBe(1);
  });

  it("decision_close first: pp decide is told when it was answered and changes nothing", () => {
    const x = setup();
    x.setState(x.t1, "waiting_coordinator", "ask");
    const id = decisionId(x.request({ thread_id: x.t1 }));
    const m = x.message("go with postgres");
    expect(
      res(x.call("decision_close", { decision_id: id, option: 1, operator_message_id: m.messageId })),
    ).toMatchObject({
      status: "resolved",
    });
    const late = answerDecision(x.env, { decision_id: id, option: 0 });
    expect(late.status).toBe("already_resolved");
    expect(late.note).toMatch(/^already answered at .*: postgres$/);
    expect(x.card(id)).toMatchObject({ answer: 1, answered_by_message_id: m.messageId });
    expect(x.events(x.t1, "decision_answer")).toHaveLength(1);
    expect(winners(x, id).audits).toBe(1);
    expect(winners(x, id).acks.n).toBe(1);
  });

  it("a card without a thread blocks nothing; its answer is one card event to the coordinator (D10)", () => {
    const x = setup();
    x.setState(x.t1, "running");
    const id = decisionId(x.request());
    expect(x.thread(x.t1).state).toBe("running");
    expect(answerDecision(x.env, { decision_id: id, option: 0 }).status).toBe("resolved");
    expect(answerDecision(x.env, { decision_id: id, option: 1 }).status).toBe("already_resolved");
    expect(x.thread(x.t1).state).toBe("running");
    expect(x.events("coordinator", "card_event")).toHaveLength(1);
    expect(x.readied()).toBe(0);
  });
});

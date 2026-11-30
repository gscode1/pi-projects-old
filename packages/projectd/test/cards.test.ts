// M4-10 (T1): the decision-card core (D10, D65, D66, D287; 01 T18/T19/O3, §1.5-§1.6): projectd cards, ticket links
// that hold T18, card posts `messages(kind='card')`, the card options, the `decision.answer` socket method with its
// CAS, and coordinator cards left open from before D287.

import { DecisionView } from "@pp/protocol";
import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { answerDecision, addCardMethods } from "../src/cards/methods.ts";
import { createProjectdCard } from "../src/cards/create.ts";
import type { CardEnv } from "../src/cards/env.ts";
import { expireWaits, fireWaitExpiry } from "../src/cards/expiry.ts";
import { decisionOutcome } from "../src/cards/run-end.ts";
import { listDecisions } from "../src/cards/rows.ts";
import type { MethodTable } from "../src/opsock/methods.ts";
import { Operations } from "../src/ops/operations.ts";
import type { ThreadState } from "../src/thread/machine.ts";
import { legacyCoordinatorCard } from "./card-fixture.ts";
import { inboxStore } from "./inbox-fixture.ts";

const MIN = 60_000;

function setup() {
  const s = inboxStore();
  const ops = new Operations({ txns: s.txns, clock: s.clock, ids: s.ids });
  let readied = 0;
  const env: CardEnv = { db: s.db, txns: s.txns, clock: s.clock, ids: s.ids, ops, onReady: () => readied++ };
  const threads = [s.thread(1), s.thread(2)];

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
  /** T18 for a thread waiting on its ask: the projectd card with the ticket's options, linked to its tickets. */
  const askCard = (tid: string, options: string[] = ["sqlite", "postgres"]): { id: string; ticket: string } => {
    setState(tid, "waiting_coordinator", "ask", s.clock.wallMs());
    const k = ticket(tid, options);
    expect(s.txns.tx("decision", (db) => fireWaitExpiry(env, db, tid))).toBe("card");
    return { id: ticketRow(k).decision_id ?? "", ticket: k };
  };
  const legacy = (c: Parameters<typeof legacyCoordinatorCard>[2] = {}) => legacyCoordinatorCard(s, env, c);

  return {
    s,
    env,
    ops,
    askCard,
    legacy,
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

describe("T-decision: decision.answer (T19, D65, P4)", () => {
  it("a blocking card: tickets satisfied by one answer event, digest hint, ack post, T19 → ready", () => {
    const x = setup();
    const { id, ticket: k } = x.askCard(x.t1);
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
    x.setState(x.t1, "waiting_operator", "deadline");
    const mk = (cause: string, since: number) =>
      x.s.txns.tx("decision", (db) => createProjectdCard(x.env, db, { threadId: x.t1, cause, since })).decisionId;
    const a = mk("deadline", 1);
    const b = mk("thread_cost", 2);
    answerDecision(x.env, { decision_id: a, option: 0 });
    expect(x.thread(x.t1).state).toBe("waiting_operator");
    answerDecision(x.env, { decision_id: b, option: 0 });
    expect(x.thread(x.t1).state).toBe("ready");
  });

  it("E_NOT_FOUND for an unknown card, E_SCHEMA for an option past the card's", () => {
    const x = setup();
    const { id } = x.askCard(x.t1);
    expect(() => answerDecision(x.env, { decision_id: "01JA0000000000000000000000", option: 0 })).toThrow(
      expect.objectContaining({ code: "E_NOT_FOUND" }),
    );
    expect(() => answerDecision(x.env, { decision_id: id, option: 3 })).toThrow(
      expect.objectContaining({ code: "E_SCHEMA" }),
    );
  });
});

describe("coordinator cards left open from before D287", () => {
  it("a card without a thread blocks nothing; its answer is one decision_answer event to the coordinator", () => {
    const x = setup();
    const id = x.legacy();
    expect(x.thread(x.t1).state).toBe("running");
    expect(answerDecision(x.env, { decision_id: id, option: 0, text: "and keep it simple" }).status).toBe("resolved");
    expect(answerDecision(x.env, { decision_id: id, option: 1 }).status).toBe("already_resolved");
    expect(x.thread(x.t1).state).toBe("running");
    const evs = x.events("coordinator", "decision_answer");
    expect(evs).toHaveLength(1);
    expect(JSON.parse(evs[0]?.payload ?? "{}")).toMatchObject({
      decision_id: id,
      label: "sqlite",
      text: "and keep it simple",
    });
    expect(x.readied()).toBe(0);
  });

  it("a thread's card: O3 at run end for checkpoint and waiting only; answered while running, held for the next run", () => {
    const x = setup();
    const id = x.legacy({ threadId: x.t1 });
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

  it("a thread waiting on it: the answer satisfies its linked ticket and T19 makes it ready", () => {
    const x = setup();
    x.setState(x.t1, "waiting_operator", "decision");
    const k = x.ticket(x.t1);
    const id = x.legacy({ threadId: x.t1, ticketIds: [k] });
    answerDecision(x.env, { decision_id: id, option: 0 });
    expect(x.ticketRow(k).status).toBe("satisfied");
    expect(x.thread(x.t1).state).toBe("ready");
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
    const id = x.legacy({ threadId: x.t1, ticketIds: [k] }); // a pre-D287 card on a running thread
    // The run ended into waiting_coordinator(ask) (e.g. O7); the linked card is still open.
    x.setState(x.t1, "waiting_coordinator", "ask", x.s.clock.wallMs());
    expect(x.s.txns.tx("decision", (db) => fireWaitExpiry(x.env, db, x.t1))).toBe("held_by_card");
    expect(x.thread(x.t1).state).toBe("waiting_coordinator");
    // Answer it and reopen the ticket: nothing holds the expiry any more.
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

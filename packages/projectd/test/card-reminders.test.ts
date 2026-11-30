// M6-5 (T1): card reminders (01 §1.1, §6, 03 §6.1, D65, D190): 1 h, 4 h and 24 h after creation as card posts, none
// for a closed card, a gap or restart moves a due reminder to now + 5 min, and the T-decision race has one winner.

import { describe, expect, it } from "vitest";
import { answerDecision } from "../src/cards/methods.ts";
import { insertCard } from "../src/cards/create.ts";
import type { CardEnv } from "../src/cards/env.ts";
import { deferCardReminders, REMINDER_DEFER_MS, remindCards } from "../src/cards/reminders.ts";
import { deferDueExpiries } from "../src/recover/sweep.ts";
import { Operations } from "../src/ops/operations.ts";
import { inboxStore } from "./inbox-fixture.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;

function setup() {
  const s = inboxStore();
  const ops = new Operations({ txns: s.txns, clock: s.clock, ids: s.ids });
  const env: CardEnv = { db: s.db, txns: s.txns, clock: s.clock, ids: s.ids, ops };
  /** A card with no thread (D10) or one thread's; created through the production insert. */
  const card = (threadId: string | null = null): string => {
    const opId = s.ids();
    s.db
      .prepare(
        `INSERT INTO operations (id, scope, actor, tool, class, identity_digest, args_digest, args, status, created_at)
         VALUES (?, ?, 'coordinator', 'decision_request', 'db', ?, 'x', '{}', 'done', 0)`,
      )
      .run(opId, `sys:test:${opId}`, opId);
    return s.txns.tx("decision", (db) =>
      insertCard(env, db, {
        opId,
        threadId,
        question: "ship it?",
        options: ["yes", "no"],
        recommended: 0,
        reason: "r",
        origin: "coordinator",
        ticketIds: [],
      }),
    );
  };
  const reminders = (id: string) =>
    s.db
      .prepare(
        "SELECT text, author, kind FROM messages WHERE dir = 'out' AND decision_id = ? AND text LIKE 'Reminder%'",
      )
      .all(id) as { text: string; author: string; kind: string }[];
  const row = (id: string) =>
    s.db.prepare("SELECT status, reminder_step, next_reminder_at FROM decisions WHERE id = ?").get(id) as {
      status: string;
      reminder_step: number;
      next_reminder_at: number | null;
    };
  return { s, env, card, reminders, row };
}

const at = (x: { s: { clock: { wallMs(): number; advance(ms: number): void } } }, t: number): void =>
  x.s.clock.advance(t - x.s.clock.wallMs());

describe("card reminders (01 §1.1, D190)", () => {
  it("a new card's first reminder is due 1 h after it", () => {
    const x = setup();
    const t0 = x.s.clock.wallMs();
    expect(x.row(x.card()).next_reminder_at).toBe(t0 + HOUR);
  });

  it("posts reminders at 1 h, 4 h and 24 h as card posts, then none (the daily one is the catch-up's)", () => {
    const x = setup();
    const t0 = x.s.clock.wallMs();
    const id = x.card();
    x.s.clock.advance(HOUR - 1);
    expect(remindCards(x.env)).toBe(0);
    x.s.clock.advance(1);
    expect(remindCards(x.env)).toBe(1);
    expect(remindCards(x.env)).toBe(0);
    expect(x.row(id)).toMatchObject({ reminder_step: 1, next_reminder_at: t0 + 4 * HOUR });
    at(x, t0 + 4 * HOUR);
    expect(remindCards(x.env)).toBe(1);
    at(x, t0 + 24 * HOUR);
    expect(remindCards(x.env)).toBe(1);
    expect(x.row(id)).toMatchObject({ status: "open", reminder_step: 3, next_reminder_at: null });
    at(x, t0 + 72 * HOUR);
    expect(remindCards(x.env)).toBe(0);
    const posts = x.reminders(id);
    expect(posts).toHaveLength(3);
    expect(posts[0]).toMatchObject({ author: "projectd", kind: "card" });
    expect(posts.map((p) => /open for (\d+) h/.exec(p.text)?.[1])).toEqual(["1", "4", "24"]);
    expect(posts[0]?.text).toContain(`Answer: pp decide ${id} <option>`);
    // The card post itself is the first of the stream, and nothing was answered or expired.
    expect(x.s.db.prepare("SELECT count(*) AS n FROM messages WHERE decision_id = ?").get(id)).toEqual({ n: 4 });
  });

  it("a late tick posts one reminder, and the next one is not already due", () => {
    const x = setup();
    const t0 = x.s.clock.wallMs();
    const id = x.card();
    at(x, t0 + 30 * HOUR);
    expect(remindCards(x.env)).toBe(1);
    expect(x.row(id).next_reminder_at).toBe(t0 + 30 * HOUR + MIN);
  });

  it("an answered or cancelled card is never reminded", () => {
    const x = setup();
    const a = x.card();
    const b = x.card();
    x.s.clock.advance(2 * HOUR);
    expect(answerDecision(x.env, { decision_id: a, option: 0 }).status).toBe("resolved");
    x.s.db.prepare("UPDATE decisions SET status = 'cancelled' WHERE id = ?").run(b);
    expect(remindCards(x.env)).toBe(0);
    expect(x.reminders(a).concat(x.reminders(b))).toEqual([]);
  });

  it("a reminder due at a clock gap moves to now + 5 min and fires once then (01 §6)", () => {
    const x = setup();
    const t0 = x.s.clock.wallMs();
    const due = x.card();
    x.s.clock.advance(30 * MIN);
    const later = x.card();
    at(x, t0 + HOUR + 10 * MIN);
    const now = x.s.clock.wallMs();
    expect(deferCardReminders(x.s.db, now)).toBe(1);
    expect(x.row(due).next_reminder_at).toBe(now + REMINDER_DEFER_MS);
    // `later` was due at t0 + 90 min, after the gap was seen: untouched.
    expect(x.row(later).next_reminder_at).toBe(t0 + 30 * MIN + HOUR);
    expect(remindCards(x.env)).toBe(0);
    x.s.clock.advance(REMINDER_DEFER_MS);
    expect(remindCards(x.env)).toBe(1);
    expect(x.reminders(due)).toHaveLength(1);
  });

  it("startup recovery defers due reminders the same way (02 §4 step 8)", () => {
    const x = setup();
    const id = x.card();
    x.s.clock.advance(3 * HOUR);
    expect(deferDueExpiries(x.s.txns, x.s.clock)).toMatchObject({ reminders: 1 });
    expect(x.row(id).next_reminder_at).toBe(x.s.clock.wallMs() + REMINDER_DEFER_MS);
    expect(remindCards(x.env)).toBe(0);
  });
});

// M8-3 (K1 full handoff, D225): `loadHandoff` reads the last 20 messages oldest first, the open threads, the open
// decision cards and the unacked ids from the store; a long message is cut.

import { describe, expect, it } from "vitest";
import { HANDOFF_MESSAGE_CHARS, loadHandoff } from "../src/coord/context.ts";
import { renderHandoff } from "../src/prompts/index.ts";
import { openProjectDb } from "../src/store/db.ts";
import { FakeClock } from "../src/testing/clock.ts";
import { createTestProject } from "../src/testing/project.ts";
import { tempDir } from "./helpers.ts";

function store() {
  const project = createTestProject(tempDir("pp-handoff-"));
  const clock = new FakeClock({ wallMs: Date.UTC(2026, 10, 29, 12) });
  const { db } = openProjectDb(project.paths.projectDb, project.paths.backups, clock);
  db.prepare("INSERT INTO project (id, root, vcs) VALUES (1, ?, 'none')").run(project.repo);
  return db;
}

describe("loadHandoff", () => {
  it("holds the last 20 messages oldest first, the open threads and cards, and the unacked ids", () => {
    const db = store();
    const msg = db.prepare(
      "INSERT INTO messages (id, dir, channel, author, kind, text, created_at) VALUES (?, 'in', 'cli', 'operator', 'chat', ?, ?)",
    );
    for (let i = 1; i <= 25; i++) msg.run(`m${String(i).padStart(2, "0")}`, `message ${i}`, 1000 + i);
    const thread = db.prepare(
      "INSERT INTO threads (id, seq, title, type, brief, state, state_since, deadline_ms, created_at) VALUES (?, ?, ?, 'code', 'b', ?, 1, 3600000, 1)",
    );
    thread.run("t1", 1, "open one", "running");
    thread.run("t2", 2, "finished", "done");
    thread.run("t3", 3, "waiting", "waiting_operator");
    db.prepare(
      `INSERT INTO operations (id, scope, actor, tool, class, identity_digest, args_digest, args, status, created_at)
       VALUES ('op1', 'sys:x:y', 'coordinator', 'decision_request', 'db', 'i', 'a', '{}', 'done', 1)`,
    ).run();
    const card = db.prepare(
      `INSERT INTO decisions (id, thread_id, question, options, recommended, reason, origin, status, op_id, created_at)
       VALUES (?, ?, ?, '["a","b"]', 0, 'r', 'coordinator', ?, 'op1', 1)`,
    );
    card.run("c1", "t3", "Which one?", "open");
    card.run("c2", null, "Already settled", "resolved");
    const ev = db.prepare(
      `INSERT INTO events (id, target, origin, kind, priority, status, payload, trust, created_at, available_at)
       VALUES (?, 'coordinator', 'operator', 'operator_message', 1, ?, '{}', 'authority', 1, 1)`,
    );
    ev.run("e1", "queued");
    ev.run("e2", "acked");

    const h = loadHandoff(db, 20);
    expect(h.messages.map((m) => m.text)).toEqual(Array.from({ length: 20 }, (_, i) => `message ${i + 6}`));
    expect(h.threads.map((t) => t.id)).toEqual(["t1", "t3"]);
    expect(h.cards.map((c) => [c.id, c.thread, c.options])).toEqual([["c1", "t3", ["a", "b"]]]);
    expect(h.unacked).toEqual(["e1"]);
    const text = renderHandoff(h);
    expect(text).toContain("message 25");
    expect(text).not.toContain("message 5\n");
    expect(text).toContain("These will be delivered next: e1.");
  });

  it("cuts a message over the limit", () => {
    const db = store();
    db.prepare(
      "INSERT INTO messages (id, dir, channel, author, kind, text, created_at) VALUES ('m', 'in', 'cli', 'operator', 'chat', ?, 1)",
    ).run("x".repeat(HANDOFF_MESSAGE_CHARS + 500));
    const [m] = loadHandoff(db, 20).messages;
    expect(m?.text.startsWith("x".repeat(HANDOFF_MESSAGE_CHARS))).toBe(true);
    expect(m?.text).toContain(`${HANDOFF_MESSAGE_CHARS + 500} characters`);
    expect(m?.text.length).toBeLessThan(HANDOFF_MESSAGE_CHARS + 100);
  });
});

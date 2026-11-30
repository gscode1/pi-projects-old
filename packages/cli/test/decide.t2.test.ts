// M6-5 (T2): `pp decide` end to end, headless (no tty: the sandbox runs `pp` with stdin ignored and no TERM, as `ssh host
// pp decide …` without -t would). A real projectd, a pi coordinator and a pi thread over pp-faux: the thread asks the
// coordinator, the coordinator leaves the question with the operator, and the wait expiry gives the T18 card (D287:
// cards are projectd's). Two `pp decide` race for it, one by thread (D288) and one by id prefix; the answer reaches
// the thread once (M-G4d), no card is asked twice (M-G4c), and the loser is told it lost (exit 5).

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { terminal, tool } from "@pp/faux/script";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { FAUX_INIT, git, sandbox } from "./sandbox.ts";

interface CardJson {
  decision_id: string;
  thread_id?: string;
  options: string[];
  status: string;
}

describe("pp decide", () => {
  it(
    "lists, answers by thread and loses a race headless; the answer reaches the thread once",
    { timeout: 120_000 },
    async () => {
      const s = sandbox();
      await git(s.repo, "init", "-q");
      writeFileSync(
        join(s.fauxDir, "coordinator.json"),
        JSON.stringify({
          steps: [
            tool("thread_start", { title: "Pick the database", type: "readonly", brief: "Pick one." }, "s0"),
            terminal("reply", { event_ids: "$delivered", text: "Started t1.", kind: "info" }, "r0"),
            terminal("no_reply_needed", { event_ids: "$delivered", reason: "t1 asks; the operator decides" }, "n0"),
            terminal(
              "reply",
              {
                event_ids: "$delivered",
                text: "noted the choice",
                kind: "outcome",
                refs: { thread_ids: ["t1"] },
                outcomes: [{ item: 1, state: "done", note: "t1 reported done" }],
              },
              "o0",
            ),
            terminal("no_reply_needed", { event_ids: "$delivered", reason: "settled" }, "n1"),
          ],
        }),
      );
      writeFileSync(
        join(s.fauxDir, "t1.json"),
        JSON.stringify({
          steps: [
            tool("ask_coordinator", { question: "Which database?", options: ["sqlite", "postgres"] }, "a0"),
            terminal("report", { kind: "waiting", summary: "asked which database" }, "w0"),
            terminal("report", { kind: "done", summary: "used the answer" }, "d0"),
          ],
        }),
      );
      expect((await s.pp(["init", ...FAUX_INIT.slice(1)])).code).toBe(0);
      expect((await s.pp(["config", "set", "waits.coordinator_expiry", "1s"])).code).toBe(0);
      expect((await s.pp(["decide"])).stdout).toBe("no open cards\n");
      expect((await s.pp(["decide", "0"])).code).toBe(4);
      expect((await s.pp(["send", "pick a database"])).code).toBe(0);

      let cards: CardJson[] = [];
      for (let i = 0; i < 600 && cards.length === 0; i++) {
        const r = await s.pp(["--json", "decide"]);
        expect(r.code, r.stderr).toBe(0);
        cards = (JSON.parse(r.stdout) as { data: { decisions: CardJson[] } }).data.decisions;
        if (cards.length === 0) await new Promise((r) => setTimeout(r, 100));
      }
      expect(cards).toHaveLength(1);
      const id = cards[0]?.decision_id ?? "";
      expect(cards[0]?.thread_id).toBe("t1");
      const human = await s.pp(["decide"]);
      expect(human.stdout).toContain(`${id}  (t1)  t1 asks: Which database?`);
      expect(human.stdout).toContain("[0] sqlite  (recommended)");

      // Usage errors never touch the card.
      expect((await s.pp(["decide", "t1"])).code).toBe(2);
      expect((await s.pp(["decide", id])).code).toBe(2);
      expect((await s.pp(["decide", "t1", "mysql"])).code).toBe(1);
      expect((await s.pp(["decide", "t9", "0"])).code).toBe(4);

      // Two operators at once: one by thread, one by id prefix; one wins, the other is told and exits 5.
      const [a, b] = await Promise.all([
        s.pp(["decide", "t1", "postgres"]),
        s.pp(["decide", id.slice(0, 10), "sqlite"]),
      ]);
      expect([a.code, b.code].sort()).toEqual([0, 5]);
      const [win, lose] = a.code === 0 ? [a, b] : [b, a];
      expect(win.stdout).toMatch(/^answered: (postgres|sqlite)\n$/);
      expect(lose.stdout).toMatch(/^already answered at .*: (postgres|sqlite)\n$/);
      expect(win.stderr + lose.stderr).toBe("");
      const again = await s.pp(["--json", "decide", "t1", "0"]);
      expect(again.code).toBe(5);
      expect(JSON.parse(again.stdout)).toMatchObject({ ok: true, data: { status: "already_resolved" } });
      expect((await s.pp(["decide"])).stdout).toBe("no open cards\n");

      // The thread gets the answer and finishes; the coordinator settles the request.
      let inbox = "";
      for (let i = 0; i < 300 && !inbox.includes("noted the choice"); i++) {
        inbox += (await s.pp(["inbox"])).stdout;
        if (!inbox.includes("noted the choice")) await new Promise((r) => setTimeout(r, 100));
      }
      expect(inbox).toContain("noted the choice");
      const dbPath = join(s.env["XDG_DATA_HOME"] ?? "", "pi-projects", "repo", "project.db");
      const threadState = (): string => {
        const ro = new Database(dbPath, { readonly: true });
        try {
          return (ro.prepare("SELECT state FROM threads WHERE id = 't1'").get() as { state: string }).state;
        } finally {
          ro.close();
        }
      };
      for (let i = 0; i < 300 && threadState() !== "done"; i++) await new Promise((r) => setTimeout(r, 100));
      expect(threadState()).toBe("done");
      expect((await s.pp(["daemon", "stop"])).code).toBe(0);

      const db = new Database(dbPath, { readonly: true });
      try {
        // M-G4c: no question asked twice while open (here: one card in all), and no card for a thread was doubled.
        expect(
          db
            .prepare(
              "SELECT count(*) AS n FROM (SELECT 1 FROM decisions GROUP BY thread_id, question, status HAVING count(*) > 1)",
            )
            .get(),
        ).toEqual({ n: 0 });
        expect(db.prepare("SELECT count(*) AS n, origin FROM decisions").get()).toEqual({ n: 1, origin: "projectd" });
        // M-G4d: every answered card has exactly one answer event that a thread dispatch delivered and acked.
        const answered = db.prepare("SELECT id FROM decisions WHERE status = 'resolved'").all() as { id: string }[];
        expect(answered).toHaveLength(1);
        for (const c of answered) {
          const evs = db
            .prepare(
              `SELECT e.target, e.status, (SELECT count(*) FROM deliveries d WHERE d.event_id = e.id) AS delivered
             FROM events e WHERE e.kind = 'decision_answer' AND json_extract(e.payload, '$.decision_id') = ?`,
            )
            .all(c.id) as { target: string; status: string; delivered: number }[];
          expect(evs).toEqual([{ target: "t1", status: "acked", delivered: 1 }]);
        }
        expect(db.prepare("SELECT resolved_by FROM decisions").all()).toEqual([{ resolved_by: "operator" }]);
        expect(db.prepare("SELECT status, answer_event_id IS NOT NULL AS answered FROM tickets").all()).toEqual([
          { status: "delivered", answered: 1 },
        ]);
      } finally {
        db.close();
      }
    },
  );
});

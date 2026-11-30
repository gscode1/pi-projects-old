// M6-5 (T2): `pp decide` end to end, headless (no tty: the sandbox runs `pp` with stdin ignored and no TERM, as `ssh host
// pp decide …` without -t would). A real projectd and a pi coordinator over pp-faux ask one non-blocking card; two
// `pp decide` race for it; the answer reaches the coordinator once as a card event (M-G4d), no card is asked twice
// (M-G4c), and the loser is told it lost (exit 5).

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { terminal } from "@pp/faux/script";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { FAUX_INIT, git, sandbox } from "./sandbox.ts";

interface CardJson {
  decision_id: string;
  options: string[];
  status: string;
}

describe("pp decide", () => {
  it(
    "lists, answers and loses a race headless; the answer reaches the coordinator once",
    { timeout: 90_000 },
    async () => {
      const s = sandbox();
      await git(s.repo, "init", "-q");
      writeFileSync(
        join(s.fauxDir, "coordinator.json"),
        JSON.stringify({
          steps: [
            terminal(
              "decision_request",
              {
                event_ids: "$delivered",
                question: "Which database?",
                options: ["sqlite", "postgres"],
                recommended: 0,
                reason: "the brief does not say",
              },
              "d0",
            ),
            terminal("reply", { event_ids: "$delivered", text: "noted the choice", kind: "info" }, "r0"),
          ],
        }),
      );
      expect((await s.pp(["init", ...FAUX_INIT.slice(1)])).code).toBe(0);
      expect((await s.pp(["decide"])).stdout).toBe("no open cards\n");
      expect((await s.pp(["send", "which database?"])).code).toBe(0);

      let cards: CardJson[] = [];
      for (let i = 0; i < 200 && cards.length === 0; i++) {
        const r = await s.pp(["--json", "decide"]);
        expect(r.code, r.stderr).toBe(0);
        cards = (JSON.parse(r.stdout) as { data: { decisions: CardJson[] } }).data.decisions;
        if (cards.length === 0) await new Promise((r) => setTimeout(r, 100));
      }
      expect(cards).toHaveLength(1);
      const id = cards[0]?.decision_id ?? "";
      const human = await s.pp(["decide"]);
      expect(human.stdout).toContain(`${id}  (no thread)  Which database?`);
      expect(human.stdout).toContain("[0] sqlite  (recommended)");

      // Usage errors never touch the card.
      expect((await s.pp(["decide", id])).code).toBe(2);
      expect((await s.pp(["decide", id, "mysql"])).code).toBe(1);
      expect((await s.pp(["decide", "NOSUCHCARD", "0"])).code).toBe(4);

      // Two operators at once: one wins, the other is told and exits 5.
      const [a, b] = await Promise.all([s.pp(["decide", id.slice(0, 10), "postgres"]), s.pp(["decide", id, "sqlite"])]);
      expect([a.code, b.code].sort()).toEqual([0, 5]);
      const [win, lose] = a.code === 0 ? [a, b] : [b, a];
      expect(win.stdout).toMatch(/^answered: (postgres|sqlite)\n$/);
      expect(lose.stdout).toMatch(/^already answered at .*: (postgres|sqlite)\n$/);
      expect(win.stderr + lose.stderr).toBe("");
      const again = await s.pp(["--json", "decide", id, "0"]);
      expect(again.code).toBe(5);
      expect(JSON.parse(again.stdout)).toMatchObject({ ok: true, data: { status: "already_resolved" } });
      expect((await s.pp(["decide"])).stdout).toBe("no open cards\n");

      // The coordinator's next run gets the answer and replies.
      let inbox = "";
      for (let i = 0; i < 300 && !inbox.includes("noted the choice"); i++) {
        inbox += (await s.pp(["inbox"])).stdout;
        if (!inbox.includes("noted the choice")) await new Promise((r) => setTimeout(r, 100));
      }
      expect(inbox).toContain("noted the choice");
      expect((await s.pp(["daemon", "stop"])).code).toBe(0);

      const db = new Database(join(s.env["XDG_DATA_HOME"] ?? "", "pi-projects", "repo", "project.db"), {
        readonly: true,
      });
      try {
        // M-G4c: no question asked twice while open (here: one card in all), and no card for a thread was doubled.
        expect(
          db
            .prepare(
              "SELECT count(*) AS n FROM (SELECT 1 FROM decisions GROUP BY thread_id, question, status HAVING count(*) > 1)",
            )
            .get(),
        ).toEqual({ n: 0 });
        expect(db.prepare("SELECT count(*) AS n FROM decisions").get()).toEqual({ n: 1 });
        // M-G4d: every answered card has exactly one card event that a coordinator dispatch delivered and acked.
        const answered = db.prepare("SELECT id FROM decisions WHERE status = 'resolved'").all() as { id: string }[];
        expect(answered).toHaveLength(1);
        for (const c of answered) {
          const evs = db
            .prepare(
              `SELECT e.status, (SELECT count(*) FROM deliveries d WHERE d.event_id = e.id) AS delivered
             FROM events e WHERE e.kind = 'card_event' AND json_extract(e.payload, '$.decision_id') = ?`,
            )
            .all(c.id) as { status: string; delivered: number }[];
          expect(evs).toEqual([{ status: "acked", delivered: 1 }]);
        }
        expect(db.prepare("SELECT resolved_by FROM decisions").all()).toEqual([{ resolved_by: "operator" }]);
      } finally {
        db.close();
      }
    },
  );
});

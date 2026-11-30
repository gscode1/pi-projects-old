// M6-4 (T2): `pp attach` under a real PTY (dev-only node-pty) against a real projectd and a real pi 1.7.0 thread over
// pp-faux (04 §5, 03 §5, SEC-6). The thread's scripted text is full of terminal escapes: what reaches the pty is clean;
// a typed line becomes an `operator_attached` event; Ctrl-C detaches (130); a terminal thread is refused with its state.

import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hang, text } from "@pp/faux/script";
import { createIdGen, realClock } from "@pp/projectd";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { runPty } from "./pty.ts";
import { FAUX_INIT, git, sandbox } from "./sandbox.ts";

const ESC = "\x1b";
const HOSTILE =
  `plain ${ESC}[31mred${ESC}[0m ${ESC}]0;EVILTITLE\x07${ESC}]52;c;ZXZpbA==\x07 ` +
  `ok\u009b2J‮RTL⁦iso⁩ \x07bell\x08back ${ESC}P1;payload${ESC}\\done-line`;

/** Code points a terminal must never receive from attach: C0 except LF, CR (the pty's own CRLF) and TAB, DEL, C1, bidi. */
function forbidden(text: string): string[] {
  const bad: string[] = [];
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    const c0 = c < 0x20 && c !== 0x0a && c !== 0x0d && c !== 0x09;
    const bidi = (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069);
    if (c0 || c === 0x7f || (c >= 0x80 && c <= 0x9f) || bidi) bad.push(`U+${c.toString(16).padStart(4, "0")}`);
  }
  return bad;
}

async function startProject() {
  const s = sandbox();
  await git(s.repo, "init", "-q");
  const init = await s.pp(["--json", ...FAUX_INIT]);
  expect(init.code, init.stderr).toBe(0);
  // The default tick is 30 s and admission waits for it; a short tick keeps the test quick.
  const { config } = (JSON.parse(init.stdout) as { data: { config: string } }).data;
  appendFileSync(config, '\n[clock]\ntick = "500ms"\n');
  const started = await s.pp(["daemon", "start"]);
  expect(started.code, started.stderr).toBe(0);
  const dbPath = join(s.env["XDG_DATA_HOME"] ?? "", "pi-projects", "repo", "project.db");
  const db = new Database(dbPath);
  const ids = createIdGen(realClock);
  const addThread = (seq: number, state: string): void => {
    const now = Date.now();
    db.prepare(
      `INSERT INTO threads (id, seq, title, type, brief, state, state_since, deadline_ms, created_at)
       VALUES (?, ?, 'attach test', 'readonly', 'b', ?, ?, 3600000, ?)`,
    ).run(`t${seq}`, seq, state, now, now);
    if (state !== "queued") return;
    // What `thread_start` leaves for admission: a workspace row and the brief event.
    db.prepare("INSERT INTO workspaces (thread_id, kind, path, status) VALUES (?, 'none', ?, 'active')").run(
      `t${seq}`,
      s.repo,
    );
    db.prepare(
      `INSERT INTO events (id, target, origin, kind, priority, payload, trust, thread_id, available_at, created_at)
       VALUES (?, ?, 'coordinator', 'brief', 1, ?, 'authority', ?, ?, ?)`,
    ).run(ids(), `t${seq}`, JSON.stringify({ text: "look around" }), `t${seq}`, now, now);
  };
  return { s, db, addThread };
}

describe("pp attach under a pty", () => {
  it(
    "streams a live thread with every escape removed, relays a typed line, and Ctrl-C detaches with 130",
    { timeout: 90_000 },
    async () => {
      const { s, db, addThread } = await startProject();
      writeFileSync(join(s.fauxDir, "t1.json"), JSON.stringify({ steps: [text(`${HOSTILE}\n`), hang()] }));
      addThread(1, "queued");

      const pp = runPty(["attach", "t1"], s.env, s.repo);
      await pp.waitFor("done-line");
      await pp.waitFor("-- attached to t1");
      const seen = pp.output();
      // Clean at the source: no ESC, BEL, BS, C1 or bidi character, and no body of a removed sequence.
      expect(forbidden(seen)).toEqual([]);
      expect(seen).not.toContain("EVILTITLE");
      expect(seen).not.toContain("ZXZpbA");
      expect(seen).not.toContain("payload");
      expect(seen).toContain("plain red  okRTLiso bellback done-line");

      pp.write("please try the other approach\r");
      for (let i = 0; i < 200; i++) {
        const row = db.prepare("SELECT payload FROM events WHERE kind = 'operator_attached'").get();
        if (row !== undefined) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(
        db.prepare("SELECT origin, trust, target, payload FROM events WHERE kind = 'operator_attached'").all(),
      ).toEqual([
        {
          origin: "operator_attached",
          trust: "advisory",
          target: "t1",
          payload: JSON.stringify({ text: "please try the other approach" }),
        },
      ]);

      pp.write("\x03");
      expect((await pp.exit).exitCode).toBe(130);
      db.close();
    },
  );

  it("refuses a terminal thread with its state (exit 5) and an unknown one (exit 4)", { timeout: 60_000 }, async () => {
    const { s, db, addThread } = await startProject();
    addThread(2, "done");
    const refused = runPty(["attach", "t2"], s.env, s.repo);
    expect((await refused.exit).exitCode).toBe(5);
    expect(refused.output()).toMatch(/pp: t2 is done/);

    const unknown = runPty(["attach", "t7"], s.env, s.repo);
    expect((await unknown.exit).exitCode).toBe(4);
    expect(db.prepare("SELECT count(*) AS n FROM events WHERE kind = 'operator_attached'").get()).toEqual({ n: 0 });
    db.close();
  });

  it("Ctrl-D on a terminal detaches with 0; a bad id is a usage error (2)", { timeout: 60_000 }, async () => {
    const { s, db, addThread } = await startProject();
    addThread(1, "queued");
    const pp = runPty(["attach", "1"], s.env, s.repo);
    await pp.waitFor("-- attached to t1");
    pp.write("\x04");
    expect((await pp.exit).exitCode).toBe(0);
    expect(pp.output()).toContain("detached from t1");
    expect((await runPty(["attach", "nope"], s.env, s.repo).exit).exitCode).toBe(2);
    db.close();
  });
});

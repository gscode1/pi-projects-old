// M8-3 (T2): coordinator rotation and the idle stop over a real pi 1.7.0 coordinator and pp-faux.
// K5 (D224): a settled run at or past `coordinator.rotate_context_pct` of the context window rotates the session, not
// a failure; the rotated session's first prompt carries the K1 handoff. K7 (D226): 30 min idle stops the child, and
// the next deliverable event respawns it on the same session file (`--session`), with no handoff and no failure.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Step, terminal } from "@pp/faux/script";
import { describe, expect, it } from "vitest";
import { type CoordHarness, startCoordinator } from "./coord-harness.ts";

/** No scripted usage: pp-faux's core then reports input tokens proportional to the context (chars / 4). */
const reply = (id: string, pad = 0): Step =>
  terminal("reply", { event_ids: "$delivered", text: `answer ${id} ${"x".repeat(pad)}`, kind: "info" }, id);

const runs = (h: CoordHarness) =>
  h.db
    .prepare(
      "SELECT id, run_state, end_cause, session_file FROM thread_runs WHERE role = 'coordinator' ORDER BY started_at, id",
    )
    .all() as { id: string; run_state: string; end_cause: string | null; session_file: string | null }[];
const failures = (h: CoordHarness) => h.db.prepare("SELECT cause FROM coord_failures").all();
const gen = (h: CoordHarness) =>
  (h.db.prepare("SELECT coord_session_gen AS g FROM project WHERE id = 1").get() as { g: number }).g;
const calls = (h: CoordHarness, runId: string) =>
  readFileSync(join(h.project.paths.agents, runId, "faux-calls.jsonl"), "utf8");

describe("K5: rotation at the context limit", () => {
  it(
    "rotates at 80 % of the window; not a failure; the next session gets the handoff",
    { timeout: 120_000 },
    async () => {
      const h = await startCoordinator({
        model: { contextWindow: 9000 },
        steps: Array.from({ length: 12 }, (_, i) => reply(`r${i}`, 3000)),
      });
      const ids: string[] = [];
      for (let i = 0; i < 8; i++) {
        ids.push(h.send(`message ${i}`));
        await h.until(() => h.event(ids[i] ?? "").status === "acked", `ack ${i}`);
        // `idle`, or `down` once the settled run rotated the session (K5 ends the child).
        await h.until(() => h.state() === "idle" || h.state() === "down", "settled");
        if (h.state() === "down") break;
      }
      expect(h.state()).toBe("down");
      const r = runs(h);
      expect(r[0]).toMatchObject({ run_state: "ended", end_cause: "k5_context" });
      expect(h.audit("coordinator_rotate")[0]?.detail).toMatchObject({ why: "context", limit: 80 });
      expect(failures(h)).toEqual([]);
      // The next event goes to a new session whose first prompt has the handoff.
      const next = h.send("after rotation");
      await h.until(() => h.event(next).status === "acked", "ack after rotation");
      const second = runs(h)[1];
      expect(calls(h, second?.id ?? "")).toContain("handoff");
      expect(gen(h)).toBe(2);
      expect(failures(h)).toEqual([]);
    },
  );
});

describe("K5: below the limit", () => {
  it("does not rotate while the context is under 80 %", { timeout: 60_000 }, async () => {
    const h = await startCoordinator({ steps: Array.from({ length: 6 }, (_, i) => reply(`r${i}`, 3000)) });
    for (let i = 0; i < 4; i++) {
      const id = h.send(`message ${i}`);
      await h.until(() => h.event(id).status === "acked" && h.state() === "idle", `ack ${i}`);
    }
    expect(runs(h)).toHaveLength(1);
    expect(gen(h)).toBe(1);
  });
});

describe("K7: idle stop and resume", () => {
  const MIN = 60_000;

  it(
    "stops after 30 min idle, then respawns on the same session; no failure, no handoff",
    { timeout: 90_000 },
    async () => {
      const h = await startCoordinator({ steps: [reply("r0"), reply("r1")] });
      const first = h.send("first");
      await h.until(() => h.event(first).status === "acked" && h.state() === "idle", "first ack");

      h.clock.advance(29 * MIN);
      h.actor.tick();
      await h.actor.drain();
      expect(h.state()).toBe("idle");

      h.clock.advance(MIN);
      h.actor.tick();
      await h.until(() => h.state() === "down", "idle stop");
      const stopped = runs(h);
      expect(stopped).toHaveLength(1);
      expect(stopped[0]).toMatchObject({ run_state: "ended", end_cause: "k7_idle" });
      const file = (
        h.db.prepare("SELECT coord_idle_session_file AS f FROM project WHERE id = 1").get() as { f: string | null }
      ).f;
      expect(file).not.toBeNull();
      expect(failures(h)).toEqual([]);
      expect(h.audit("coordinator_idle_stop")[0]?.detail).toEqual({ resumable: true });

      // The next event respawns the coordinator on the same session file.
      const second = h.send("second");
      await h.until(() => h.event(second).status === "acked" && h.state() === "idle", "second ack");
      const r = runs(h);
      expect(r).toHaveLength(2);
      expect(gen(h)).toBe(1);
      expect(failures(h)).toEqual([]);
      expect(
        (h.db.prepare("SELECT coord_idle_session_file AS f FROM project WHERE id = 1").get() as { f: string | null }).f,
      ).toBeNull();
      const sessions = readdirSync(join(h.project.paths.sessions, "coordinator"), {
        recursive: true,
        encoding: "utf8",
      }).filter((f) => f.endsWith(".jsonl"));
      expect(sessions).toHaveLength(1);
      expect(readFileSync(join(h.project.paths.sessions, "coordinator", sessions[0] ?? ""), "utf8")).toContain(
        "second",
      );
      const resumed = calls(h, r[1]?.id ?? "");
      expect(resumed).not.toContain("handoff");
      // Same session: the resumed child's context holds the first exchange already.
      const messages = (c: string) => (JSON.parse(c.trim().split("\n")[0] ?? "{}") as { messages: number }).messages;
      expect(messages(resumed)).toBeGreaterThan(messages(calls(h, r[0]?.id ?? "")));
    },
  );

  it("does not stop while an event is deliverable or before the window ends", { timeout: 60_000 }, async () => {
    const h = await startCoordinator({ steps: [reply("r0")] });
    const id = h.send("hello");
    await h.until(() => h.event(id).status === "acked" && h.state() === "idle", "ack");
    h.clock.advance(10 * MIN);
    h.actor.tick();
    await h.actor.drain();
    h.clock.advance(19 * MIN);
    h.actor.tick();
    await h.actor.drain();
    expect(h.state()).toBe("idle");
    expect(runs(h)[0]?.run_state).not.toBe("ended");
  });
});

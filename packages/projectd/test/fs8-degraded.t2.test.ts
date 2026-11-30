// M8-4 (T2, fake clock): FS-8, degraded mode with a real pi 1.7.0 coordinator over pp-faux (01 §2.2, D63, D229): two
// coordinator failures inside 10 min → `degraded` with one post; the pending message and a message sent while degraded
// each get one template answer without a model; the retry waits the backoff step; one run that passes ends it with one
// post, and the real reply is annotated. FS-8 is a fault-suite gate case: `PP_FS_TRIALS` trials (10 in `pnpm test:fs`).

import { type Step, terminal, text } from "@pp/faux/script";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type CoordHarness, startCoordinator } from "./coord-harness.ts";
import { trials } from "./fs-trials.ts";

const reply = (id: string): Step =>
  terminal("reply", { event_ids: "$delivered", text: `answer ${id}`, kind: "info" }, id);
/** A coordinator failure on one event: the run ends without an ack twice (K4b, then K6). */
const miss = (n: number): Step[] => [
  text(`thinking ${n}`),
  text(`still thinking ${n}`),
  text(`more ${n}`),
  text(`and ${n}`),
];

/** Waits are bounded by stalls (every state or audit change restarts them), the test timeout is the hang guard: a pi spawn on a loaded host can take a minute. */
const STALL = 240_000;
const notices = (h: CoordHarness, re: RegExp) => h.posts().filter((p) => p.author === "projectd" && re.test(p.text));

describe("FS-8: degraded mode", () => {
  it.each(trials())(
    "entry on two failures, template for pending and new messages, backoff, exit; trial %i",
    { timeout: 300_000 },
    async () => {
      const h = await startCoordinator({ steps: [...miss(1), ...miss(2), reply("r1"), reply("r2")] });
      const m1 = h.send("first question");
      await h.until(
        () => (h.db.prepare("SELECT coord_mode AS m FROM project").get() as { m: string }).m === "degraded",
        "degraded",
        STALL,
      );
      await h.until(() => h.state() === "backoff", "backoff", STALL);
      expect(h.db.prepare("SELECT count(*) AS n FROM coord_failures").get()).toEqual({ n: 2 });
      expect(notices(h, /Coordinator down since/)).toHaveLength(1);
      // The pending message got its template at entry, and the event stays queued for the real reply (D63).
      expect(notices(h, /not answering right now/).filter((p) => p.event_id === m1)).toHaveLength(1);
      expect(h.event(m1).status).toBe("queued");

      // A message while degraded: template at once, no model, no spawn before the backoff step.
      const dispatches = h.dispatches().length;
      const m2 = h.send("second question");
      await h.until(
        () => notices(h, /not answering right now/).some((p) => p.event_id === m2),
        "template for m2",
        STALL,
      );
      h.clock.advance(30_000);
      h.actor.tick();
      await h.actor.drain();
      expect(h.state()).toBe("backoff");
      expect(h.dispatches()).toHaveLength(dispatches);
      expect(notices(h, /not answering right now/)).toHaveLength(2);

      // The first backoff step (1 min) has passed: one retry delivering one event, the oldest.
      h.clock.advance(31_000);
      h.actor.tick();
      await h.until(() => h.event(m1).status === "acked", "the real reply", STALL);
      expect(
        h
          .dispatches()
          .filter((d) => d.delivered.includes(m1))
          .at(-1)?.delivered,
      ).toEqual([m1]);
      // One pass ends degraded with one post; the backlog follows, and the real answers say they are annotated.
      await h.until(() => h.event(m2).status === "acked" && h.state() === "idle", "the backlog", STALL);
      expect(h.db.prepare("SELECT coord_mode AS m FROM project").get()).toEqual({ m: "normal" });
      expect(notices(h, /Coordinator back/)).toHaveLength(1);
      expect(notices(h, /Coordinator down since/)).toHaveLength(1);
      expect(notices(h, /not answering right now/)).toHaveLength(2);
      const last = h.db
        .prepare("SELECT id FROM thread_runs WHERE role = 'coordinator' ORDER BY started_at DESC, id DESC LIMIT 1")
        .get() as { id: string };
      const calls = readFileSync(join(h.project.paths.agents, last.id, "faux-calls.jsonl"), "utf8");
      expect(calls).toContain("auto-answered");
    },
  );
});

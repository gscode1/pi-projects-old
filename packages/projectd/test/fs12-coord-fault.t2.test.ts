// M8-4 (T2, fake clock): FS-12's coordinator half. The coordinator is one child: two consecutive provider-error stops
// with no progress set `provider_down` once (D20, D64, D228) and consume no restart: no K6 failure, so no `degraded`.
// The probe is the coordinator's own K3 delivery under the fault; a `message_end` without error clears it, one post.
// Then the repeat rule: the fault one child set alone and another child's probe cleared makes this child's next
// no-progress error stop a K6 failure, not a second fault. `PP_FS_TRIALS` trials (10 in `pnpm test:fs`).

import { error, type Step, terminal } from "@pp/faux/script";
import { describe, expect, it } from "vitest";
import { clearProjectFault } from "../src/mode/fault.ts";
import { type CoordHarness, startCoordinator } from "./coord-harness.ts";
import { trials } from "./fs-trials.ts";

const reply = (id: string): Step =>
  terminal("reply", { event_ids: "$delivered", text: `answer ${id}`, kind: "info" }, id);
const faultPosts = (h: CoordHarness) => h.posts().filter((p) => /provider keeps failing|works again/.test(p.text));
const fault = (h: CoordHarness) =>
  h.db.prepare("SELECT fault_class AS c, coord_mode AS m FROM project").get() as { c: string | null; m: string };
const failureCount = (h: CoordHarness) =>
  (h.db.prepare("SELECT count(*) AS n FROM coord_failures").get() as { n: number }).n;

/** Advances the fake clock and ticks until the actor has dispatched once more. */
async function tickInto(h: CoordHarness, ms: number, dispatches: number, what: string): Promise<void> {
  h.clock.advance(ms);
  h.actor.tick();
  await h.until(() => h.dispatches().length === dispatches, what);
}

describe("FS-12: one child's two consecutive provider-error stops", () => {
  it.each(trials())(
    "the coordinator: one fault set, no failure, probe clears it, one post each; trial %i",
    { timeout: 120_000 },
    async () => {
      const h = await startCoordinator({ steps: [error(400), error(400), reply("r0")] });
      const ev = h.send("hello");
      await h.until(() => h.dispatches().length === 1 && h.state() === "idle", "stop 1");
      expect(fault(h)).toEqual({ c: null, m: "normal" });
      await tickInto(h, 31_000, 2, "stop 2");
      await h.until(() => fault(h).c === "provider_down", "provider_down");
      expect(faultPosts(h)).toHaveLength(1);
      expect(h.audit("fault_set")).toHaveLength(1);
      expect(h.audit("fault_set")[0]?.detail).toMatchObject({ class: "provider_down", alone: "coordinator" });
      // No restart burned: no failure row, still `normal`, the event never counted.
      expect(h.db.prepare("SELECT count(*) AS n FROM coord_failures").get()).toEqual({ n: 0 });
      expect(fault(h).m).toBe("normal");
      expect(h.event(ev).attempts).toBe(0);
      // Held for the free-resume wait (2 min) and the probe step (1 min): nothing before it, then one probe that works.
      h.clock.advance(100_000);
      h.actor.tick();
      await h.actor.drain();
      expect(h.dispatches()).toHaveLength(2);
      await tickInto(h, 21_000, 3, "the probe");
      await h.until(() => h.event(ev).status === "acked" && h.state() === "idle", "the reply");
      expect(fault(h)).toEqual({ c: null, m: "normal" });
      expect(faultPosts(h)).toHaveLength(2);
      expect(h.audit("fault_clear")).toHaveLength(1);
      expect(h.db.prepare("SELECT count(*) AS n FROM coord_failures").get()).toEqual({ n: 0 });
    },
  );

  it(
    "repeat rule: a fault the coordinator set alone, cleared by another child, is not set again (K6, D64)",
    { timeout: 120_000 },
    async () => {
      const h = await startCoordinator({ steps: [error(400), error(400), error(400), reply("r0")] });
      const ev = h.send("hello");
      await h.until(() => h.dispatches().length === 1 && h.state() === "idle", "stop 1");
      await tickInto(h, 31_000, 2, "stop 2");
      await h.until(() => fault(h).c === "provider_down", "provider_down");
      // A thread's probe clears it (the shared state machine; the thread's own path is covered in stop-run.test.ts).
      h.db.transaction(() => clearProjectFault({ db: h.db, clock: h.clock, ids: h.ids }, "t1")).immediate();
      expect(h.audit("provider_repeat_armed")).toHaveLength(1);
      h.clock.advance(130_000);
      h.actor.tick();
      await h.until(() => h.dispatches().length === 3, "stop 3");
      await h.until(() => h.audit("provider_repeat_used").length === 1, "the repeat rule");
      // The stop is the coordinator's own failure (K6), not a second fault.
      expect(fault(h).c).toBe(null);
      expect(h.audit("fault_set")).toHaveLength(1);
      await h.until(() => failureCount(h) === 1, "K6");
      expect(h.event(ev).status).not.toBe("dead");
    },
  );
});

// M4-6 (T2): the coordinator actor flushes due hints into the digest and dispatches it to a real pi 1.7.0 coordinator
// over pp-faux; the window is measured on the fake clock and checked at the tick (01 §5.3).

import { terminal } from "@pp/faux/script";
import { describe, expect, it } from "vitest";
import { addHint, type DigestLimits } from "../src/inbox/digest.ts";
import { startCoordinator } from "./coord-harness.ts";

const ack = (id: string) => terminal("no_reply_needed", { event_ids: "$delivered", reason: "noted" }, id);

describe("coordinator: digest flush (01 §5.3)", () => {
  it("hints wait for the window, then one digest wakes the coordinator and is acked", { timeout: 60_000 }, async () => {
    const h = await startCoordinator({ steps: [ack("a0"), ack("a1")] });
    // Large count limit: only the window or a trigger flushes here.
    const limits: DigestLimits = { windowMs: 5 * 60_000, maxHints: 100 };
    const add = (text: string, flush?: "done") =>
      h.db
        .transaction(() =>
          addHint(
            { db: h.db, clock: h.clock, ids: h.ids },
            { origin: "projectd", text, ...(flush ? { flush } : {}) },
            limits,
          ),
        )
        .immediate();
    const a = add("t1 checkpoint");
    const b = add("t2 checkpoint");
    h.clock.advance(4 * 60_000);
    h.actor.tick();
    await h.actor.drain();
    expect(h.state()).toBe("down");
    expect(h.dispatches()).toEqual([]);

    h.clock.advance(60_000);
    h.actor.tick();
    await h.until(() => h.event(a.hintId).status === "acked" && h.state() === "idle", "window digest acked");
    const [d] = h.dispatches();
    expect(d?.delivered.slice(1)).toEqual([a.hintId, b.hintId]);
    expect(h.audit("digest_flush").map((x) => x.detail["reason"])).toEqual(["window"]);

    // A trigger flushes in its own transaction; a kick delivers it without waiting for the tick.
    const c = add("t1 done", "done");
    expect(c.digestId).not.toBeNull();
    h.actor.kick();
    await h.until(() => h.event(c.hintId).status === "acked" && h.state() === "idle", "trigger digest acked");
    expect(h.dispatches().map((x) => x.outcome)).toEqual(["passed", "passed"]);
  });
});

// M4-6, D306 (T2): the coordinator actor and a real pi 1.7.0 coordinator over pp-faux. A hint without a trigger never
// wakes the coordinator, however long it waits; it rides along with the next dispatch. A trigger flushes in its own
// transaction and a kick delivers it (01 §5.3).

import { terminal } from "@pp/faux/script";
import { describe, expect, it } from "vitest";
import { addHint } from "../src/inbox/digest.ts";
import { startCoordinator } from "./coord-harness.ts";

const ack = (id: string) => terminal("no_reply_needed", {}, id);

describe("coordinator: digest flush (01 §5.3, D306)", () => {
  it("hints wait for a trigger, then one digest carries them all and is acked", { timeout: 60_000 }, async () => {
    const h = await startCoordinator({ steps: [ack("a0"), terminal("reply", { text: "hi", kind: "info" }, "r0")] });
    const add = (text: string, flush?: "done") =>
      h.db
        .transaction(() =>
          addHint({ db: h.db, clock: h.clock, ids: h.ids }, { origin: "projectd", text, ...(flush ? { flush } : {}) }),
        )
        .immediate();
    const a = add("t1 checkpoint");
    const b = add("t2 checkpoint");
    // No window: an hour later nothing has woken the coordinator.
    h.clock.advance(60 * 60_000);
    h.actor.tick();
    await h.actor.drain();
    expect(h.state()).toBe("down");
    expect(h.dispatches()).toEqual([]);

    // A trigger flushes in its own transaction, with every queued hint; a kick delivers it without waiting.
    const c = add("t1 done", "done");
    expect(c.digestId).not.toBeNull();
    h.actor.kick();
    await h.until(() => h.event(c.hintId).status === "acked" && h.state() === "idle", "trigger digest acked");
    const [d] = h.dispatches();
    expect(d?.delivered.slice(1)).toEqual([a.hintId, b.hintId, c.hintId]);
    expect(h.audit("digest_flush").map((x) => x.detail["reason"])).toEqual(["done"]);
    expect(h.dispatches().map((x) => x.outcome)).toEqual(["passed"]);

    // A hint with no trigger rides along with the next dispatch, here an operator message (K3).
    const e = add("t2 checkpoint again");
    const op = h.send("how is it going?");
    await h.until(() => h.event(op).status === "acked" && h.state() === "idle", "operator reply");
    const last = h.dispatches().at(-1);
    expect(last?.delivered[0]).toBe(op);
    expect(last?.delivered.at(-1)).toBe(e.hintId);
    expect(h.event(e.hintId).status).toBe("acked");
    expect(h.audit("digest_flush").map((x) => x.detail["reason"])).toEqual(["done", "ride_along"]);
  });
});

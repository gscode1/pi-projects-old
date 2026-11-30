// M8-2 FS-18 (T1, 06 §2.2, D72): two children at the cap overshoot by at most one turn each. Each trial runs two thread
// children on faux usage whose turns vary per trial (size and order); after the turn that crosses the project cap, the
// other child completes at most one more turn, the crossing child none, and both stop on R7 (`ready(capped)`). Once in
// dollars and once in tokens on a $0 model. The coordinator's half is `fs18-cap.t2.test.ts`.

import { describe, expect, it } from "vitest";
import type { FakeBackend } from "../src/testing/fake-backend.ts";
import { type Rig, rig } from "./thread-rig.ts";

const CAP = 1_000_000;

/** A small deterministic generator, so a failing trial replays. */
function lcg(seed: number): () => number {
  let x = seed * 2654435761 + 1;
  return () => ((x = (x * 1103515245 + 12345) % 2147483648), x / 2147483648);
}

async function child(r: Rig, seq: number): Promise<{ b: FakeBackend; stopped: () => boolean }> {
  const tid = `t${seq}`;
  r.s.thread(seq, { workspace: { kind: "none", status: "active" } });
  r.brief(tid);
  r.sched.kick();
  await r.settle();
  const b = r.backend(tid);
  let stopped = false;
  b.onCommand = (m) => {
    if (m !== "abort") return;
    stopped = true;
    queueMicrotask(() => b.emit({ type: "agent_settled", aborted: true }));
  };
  b.emit({ type: "agent_start" });
  await r.settle();
  return { b, stopped: () => stopped };
}

describe.each([
  { name: "dollars", config: { cost: { project_cap: 1.0, thread_cap: 1.0 } }, unit: "cost_micros" },
  {
    name: "tokens on a $0 model",
    config: { cost: { project_token_cap: CAP, thread_token_cap: CAP, project_cap: 1000, thread_cap: 500 } },
    unit: "tokens",
  },
])("FS-18: two children at the cap, $name", ({ config, unit }) => {
  it.each(Array.from({ length: 10 }, (_, i) => i + 1))(
    "FS-18 trial %i: each child overshoots by at most one turn",
    async (trial) => {
      const rand = lcg(trial);
      const r = rig({ config });
      const kids = [await child(r, 1), await child(r, 2)];
      const order = rand() < 0.5 ? [0, 1] : [1, 0];
      const size = () => Math.round(CAP * (0.18 + rand() * 0.2)); // 18-38 % of the cap per turn
      for (let round = 0; round < 12 && !kids.every((k) => k.stopped()); round++) {
        for (const i of order) {
          const k = kids[i];
          if (k === undefined || k.stopped()) continue;
          const n = size();
          k.b.emit({
            type: "turn_end",
            usage: {
              input_tokens: unit === "tokens" ? n : 0,
              output_tokens: 0,
              cache_tokens: 0,
              cost_micros: unit === "tokens" ? 0 : n,
            },
          });
          await r.settle();
        }
      }
      expect(kids.map((k) => k.stopped())).toEqual([true, true]);

      const rows = r.s.db
        .prepare("SELECT thread_id AS t, cost_micros + input_tokens AS n FROM usage ORDER BY id")
        .all() as { t: string; n: number }[];
      let total = 0;
      let cross = -1;
      rows.forEach((row, i) => {
        total += row.n;
        if (cross < 0 && total >= CAP) cross = i;
      });
      expect(cross).toBeGreaterThanOrEqual(0);
      const after = rows.slice(cross + 1);
      const crosser = rows[cross]?.t;
      for (const t of ["t1", "t2"]) {
        const extra = after.filter((x) => x.t === t).length;
        expect(extra, `${t} after the crossing turn by ${crosser}`).toBeLessThanOrEqual(t === crosser ? 0 : 1);
      }
      expect(r.s.db.prepare("SELECT capped FROM project").get()).toEqual({ capped: 1 });
      // R7 stopped both: on the project cap (`ready(capped)`), or on the thread's own cap when it was the one to fill it.
      for (const t of ["t1", "t2"]) {
        const s = r.s.state(t);
        expect([`ready:capped`, `waiting_operator:thread_cost`]).toContain(`${s.state}:${String(s.state_cause)}`);
      }
    },
  );
});

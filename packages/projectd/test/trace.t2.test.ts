// M3-10 (T2): usage rows from a real pi 1.7.0 child's `turn_end` records (S14: the cap source), stamped with the
// run's model, and the trace export over the real RPC log plus the store.

import { basename } from "node:path";
import { text, tool, type Step } from "@pp/faux/script";
import { describe, expect, it } from "vitest";
import { realClock } from "../src/clock/index.ts";
import { openProjectDb } from "../src/store/db.ts";
import { FAUX_MODEL } from "../src/testing/project.ts";
import { exportTrace } from "../src/trace/export.ts";
import { writeRunStamp } from "../src/trace/stamp.ts";
import { recordTurnUsage, usageTotals } from "../src/trace/usage.ts";
import { startChild } from "./t2-harness.ts";
import { seedBoot, seedDispatch, seedEvent, seedRun, seedThread } from "./trace-fixture.ts";

describe("usage rows and trace export over a real child (T2)", () => {
  it(
    "one usage row per turn_end, Σ = get_session_stats at settle, each after its rpc.turn_end",
    { timeout: 60_000 },
    async () => {
      const TURNS = 4;
      const usageOf = (i: number) => ({
        input: 500 + i,
        output: 20 + i,
        cacheRead: 4,
        cacheWrite: 1,
        cost: 0.002 * (i + 1),
      });
      const steps: Step[] = [];
      for (let i = 0; i < TURNS - 1; i++)
        steps.push(tool("read", { path: "README.md" }, `read-${i}`, { usage: usageOf(i) }));
      steps.push(text("done", { usage: usageOf(TURNS - 1) }));
      const c = await startChild({ steps });
      const runId = basename(c.rpcLog).replace(/^rpc-|\.jsonl$/g, "");

      const { db } = openProjectDb(c.project.paths.projectDb, c.project.paths.backups, realClock);
      db.prepare("INSERT INTO meta (k, v) VALUES ('project_id', ?)").run(c.project.projectId);
      seedThread(db, realClock, "th1", 1);
      seedRun(db, realClock, runId, "th1", seedBoot(db, realClock));
      writeRunStamp(db, realClock, { runId, model: FAUX_MODEL, limits: { probe: true }, configRevision: 0 });
      seedEvent(db, realClock, { id: "E1", target: "th1", kind: "brief", origin: "coordinator" });
      seedDispatch(db, realClock, { id: "D1", runId, owner: "th1", runGen: 1, scopeEventId: "E1" });
      c.backend.onEvent((e) => {
        if (e.type === "turn_end") recordTurnUsage(db, realClock, { dispatchId: "D1", usage: e.usage });
      });

      expect(await c.backend.prompt("read it")).toEqual({ ok: true });
      await c.waitFor((e) => e.type === "agent_settled", 30_000);
      const stats = await c.backend.getSessionStats();
      await c.kill();
      await c.waitFor((e) => e.type === "exit");

      const { turns, ...sum } = usageTotals(db, { runId });
      expect(turns).toBe(TURNS);
      expect(sum).toEqual(stats);

      const trace = exportTrace(db, { logsDir: c.project.paths.logs, filter: { runId } });
      expect(trace.every((r, i) => r.seq === i && r.schema_version === 1 && r.project_id === c.project.projectId)).toBe(
        true,
      );
      for (let i = 1; i < trace.length; i++) {
        expect(BigInt(trace[i - 1]?.time_unix_nano ?? "0") <= BigInt(trace[i]?.time_unix_nano ?? "0")).toBe(true);
      }
      const names = trace.map((r) => r.name);
      expect(names.filter((n) => n === "usage")).toHaveLength(TURNS);
      expect(names.filter((n) => n === "rpc.turn_end")).toHaveLength(TURNS);
      // The k-th usage row follows the k-th turn_end record: the row is written on the signal, after the log line.
      const turnEnds = names.flatMap((n, i) => (n === "rpc.turn_end" ? [i] : []));
      const usages = names.flatMap((n, i) => (n === "usage" ? [i] : []));
      usages.forEach((u, k) => expect(u).toBeGreaterThan(turnEnds[k] ?? Infinity));
      const usage = trace.filter((r) => r.name === "usage");
      expect(usage.map((r) => r.attributes["turn"])).toEqual([1, 2, 3, 4]);
      expect(usage.every((r) => r.attributes["model"] === FAUX_MODEL && r.thread_id === "th1")).toBe(true);
      expect(names.at(-1)).toBe("rpc.exit");
      db.close();
    },
  );
});

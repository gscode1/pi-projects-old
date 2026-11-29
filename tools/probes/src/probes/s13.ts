// S13 (D14, 01 K5): the coordinator cancels compaction in session_before_compact. Faux model with a tiny context
// window; drive to the threshold (scripted usage) and to overflow (a context-overflow error).
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Probe, result } from "../lib/result.ts";
import type { Rec } from "../lib/rpc.ts";
import { dispose, ready, spawnPi } from "../lib/spawn.ts";

const hash = (p: string) => (existsSync(p) ? createHash("sha256").update(readFileSync(p)).digest("hex") : "missing");

export const s13: Probe = {
  id: "S13",
  title: "coordinator compaction cancel",
  async run() {
    let passes = 0;
    const runs: Record<string, unknown>[] = [];
    const notes: string[] = [];
    for (let i = 0; i < 3; i++) {
      const pc = spawnPi({
        role: "coordinator",
        probe: { compaction_cancel: true },
        settings: { compaction: { enabled: true, reserveTokens: 1000, keepRecentTokens: 200 } },
        script: {
          model: { contextWindow: 4000, maxTokens: 500 },
          // pi compacts only when prepareCompaction finds history older than keepRecentTokens, so the turns are large.
          steps: [
            { text: `first ${"a".repeat(2000)}`, usage: { input: 1200, output: 500 } },
            { text: `second ${"b".repeat(2000)}`, usage: { input: 2000, output: 500 } },
            { text: `near the limit ${"c".repeat(400)}`, usage: { input: 3500, output: 100 } },
            { overflow: true },
            { text: "after overflow" },
            { text: "spare" },
            { text: "spare" },
          ],
        },
      });
      const globalSettings = join(pc.home, ".pi/agent/settings.json");
      const childSettings = join(pc.agentDir, "settings.json");
      const g0 = hash(globalSettings);
      const c0 = hash(childSettings);
      try {
        await ready(pc);
        for (const msg of ["one", "two", "three", "four"].map((m) => `${m} ${"p".repeat(3000)}`)) {
          const from = pc.rpc.log.length;
          const r = await pc.rpc.call({ type: "prompt", message: msg });
          if (r.success === true) await pc.rpc.waitType("agent_settled", 20_000, from);
          await new Promise((res) => setTimeout(res, 300));
        }
        const blocked = pc.ch!.frames("compaction_blocked").map((f) => String(f.p?.reason));
        const types = pc.rpc.types();
        const compEvents = types.filter((t) => /compact/i.test(t));
        const compEnds = pc.rpc.log.filter((l) => /compaction_end/.test(l.rec.type)).map((l) => l.rec);
        const compacted = compEnds.some(
          (e) => e.aborted !== true && !e.errorMessage && e.result !== undefined && e.result !== null,
        );
        const sf = String(((await pc.rpc.call({ type: "get_state" })).data as Rec).sessionFile);
        const sessionCompactions = existsSync(sf)
          ? readFileSync(sf, "utf8")
              .split("\n")
              .filter((l) => l.includes('"type":"compaction"')).length
          : -1;
        const errs = pc.rpc.log
          .filter((l) => l.rec.type === "message_end" && (l.rec.message as Rec).stopReason === "error")
          .map((l) => String((l.rec.message as Rec).errorMessage).slice(0, 80));
        const overflowSeen = errs.some((e) => /too long/i.test(e));
        const settingsSame = hash(globalSettings) === g0 && hash(childSettings) === c0;
        const ok =
          settingsSame &&
          !compacted &&
          sessionCompactions === 0 &&
          overflowSeen &&
          blocked.includes("threshold") &&
          blocked.includes("overflow");
        if (ok) passes++;
        else
          notes.push(
            `run ${i}: blocked=${blocked} compEvents=${compEvents} compacted=${compacted} sessionCompactions=${sessionCompactions} overflow=${overflowSeen} settingsSame=${settingsSame}`,
          );
        runs.push({
          compaction_blocked: blocked,
          compaction_events: compEvents,
          compaction_end: compEnds.map((e) => ({
            reason: e.reason,
            aborted: e.aborted,
            willRetry: e.willRetry,
            errorMessage: e.errorMessage,
          })),
          session_compaction_entries: sessionCompactions,
          error_messages: errs,
          settings_unchanged: settingsSame,
        });
      } catch (e) {
        notes.push(`run ${i}: ${String(e)} ${pc.stderr().slice(-300)}`);
      } finally {
        await dispose(pc);
      }
    }
    return result(
      "S13",
      "global and child settings.json unchanged; no compaction; threshold and overflow both cancelled (compaction_blocked); overflow error observed; 3/3",
      3,
      passes,
      { runs },
      notes,
    );
  },
};

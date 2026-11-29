// S18 memory probe (issue #80; a test-only fixture loaded with `-e` after the package, never shipped). After a full GC
// it appends the child's memory to `<agentDir>/mem.jsonl`: at `session_start`, 3 s later (idle), and every `every`
// settled runs; at the runs listed in `snapshots` it also writes a heap snapshot to the agent dir. Both come from
// `memprobe.json` in the state dir. The agent dir is per child (02 §6.3), so every line belongs to one pi process.

import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import v8 from "node:v8";
import vm from "node:vm";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";

v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;

interface ProbeConfig {
  every: number;
  snapshots: number[];
}

function config(dir: string): ProbeConfig {
  const file = join(dir, "..", "..", "memprobe.json");
  if (!existsSync(file)) return { every: 25, snapshots: [] };
  return { every: 25, snapshots: [], ...(JSON.parse(readFileSync(file, "utf8")) as Partial<ProbeConfig>) };
}

export default function memProbe(pi: ExtensionAPI): void {
  const dir = getAgentDir();
  const cfg = config(dir);
  let runs = 0;
  const sample = (at: string, ctx: ExtensionContext | undefined): void => {
    const rssPre = process.memoryUsage.rss();
    gc();
    const m = process.memoryUsage();
    const h = v8.getHeapStatistics();
    const file = ctx?.sessionManager.getSessionFile();
    const line = {
      at,
      pid: process.pid,
      runs,
      rss_pre_gc: rssPre,
      rss: m.rss,
      heap_used: m.heapUsed,
      heap_total: m.heapTotal,
      external: m.external,
      array_buffers: m.arrayBuffers,
      malloced: h.malloced_memory,
      session_bytes: file !== undefined && existsSync(file) ? statSync(file).size : 0,
      entries: ctx?.sessionManager.getEntries().length ?? 0,
    };
    appendFileSync(join(dir, "mem.jsonl"), `${JSON.stringify(line)}\n`);
  };
  pi.on("session_start", (_e, ctx) => {
    sample("start", ctx);
    setTimeout(() => sample("idle", ctx), 3000).unref();
  });
  pi.on("agent_settled", (_e, ctx) => {
    runs++;
    if (runs % cfg.every === 0) sample("run", ctx);
    if (cfg.snapshots.includes(runs)) v8.writeHeapSnapshot(join(dir, `heap-${runs}.heapsnapshot`));
  });
}

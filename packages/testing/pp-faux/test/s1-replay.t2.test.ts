// M2-5 T2 (spike S1 as a test, D78): the 20 S1 scripts on real pi 1.7.0 children over pp-faux. Each script runs
// twice on fresh children; the event-type sequences must be equal to each other and to the sequence the spike
// recorded (tools/probes/results), ignoring ids, times and chunking. Scripted usage and cost reach `turn_end` and
// `get_session_stats` unchanged.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  batch,
  error,
  hang,
  hang_after,
  length,
  malformed,
  type Step,
  slow,
  terminal,
  text,
  tool,
  type Usage,
} from "../src/script.ts";
import { newRoot, PiChild, type Rec, writeScript } from "./helpers/pi-child.ts";

type Case = {
  name: string;
  steps: Step[];
  abort?: boolean;
  /** malformed(): the run never settles; abort gets no answer; only a kill recovers the child (S1). */
  wedges?: boolean;
  nudge?: boolean;
  usageCheck?: boolean;
};

const U1: Usage = { input: 1234, output: 56, cacheRead: 7, cacheWrite: 8, cost: 0.0421 };
const U2: Usage = { input: 4321, output: 65, cost: 0.1337 };
const done = terminal("report", { kind: "done", summary: "ok" }, "rep");

const CASES: Case[] = [
  { name: "text", steps: [text("hello there")] },
  { name: "text+usage", steps: [text("priced", { usage: U1 })], usageCheck: true },
  { name: "thinking+text", steps: [text("after thought", { thinking: "hmm let me think" })] },
  { name: "tool read", steps: [tool("read", { path: "README.md" }, "r1"), text("read it")] },
  { name: "tool then report", steps: [tool("ls", {}, "l1"), done] },
  {
    name: "batch read+read",
    steps: [batch([tool("read", { path: "README.md" }, "r1"), tool("read", { path: "README.md" }, "r2")]), text("ok")],
  },
  {
    name: "batch 3 tools",
    steps: [
      batch([tool("ls", {}, "a"), tool("grep", { pattern: "x" }, "b"), tool("find", { pattern: "*.md" }, "c")]),
      text("ok"),
    ],
  },
  { name: "report terminal", steps: [done, text("SHOULD NOT RUN")] },
  { name: "bash", steps: [tool("bash", { command: "echo s1" }, "b1"), done] },
  { name: "hang+abort", steps: [hang()], abort: true },
  { name: "hang_after(3)+abort", steps: [hang_after(3)], abort: true },
  { name: "malformed", steps: [malformed(), text("after malformed")], wedges: true },
  { name: "error(429) then ok", steps: [error(429), text("recovered")] },
  { name: "error(500) then ok", steps: [error(500), text("recovered")] },
  { name: "error(500) x2 (retries exhausted)", steps: [error(500), error(500)] },
  { name: "error(400) non-retryable", steps: [error(400, { message: "400 invalid_request: bad thing" })] },
  { name: "slow(tps)", steps: [slow(200, text("slow words come out"))] },
  {
    name: "usage on tool step + text",
    steps: [tool("ls", {}, "l1", { usage: U1 }), text("fin", { usage: U2 })],
    usageCheck: true,
  },
  { name: "length stop", steps: [length({ usage: { input: 10, output: 5 } })] },
  { name: "nudge then report", steps: [text("forgot to report"), done], nudge: true },
];

/** Event types; streaming updates are collapsed because the faux core chunks text at random sizes. */
function normalize(log: Rec[]): string[] {
  const out: string[] = [];
  for (const rec of log) {
    let k = rec.type;
    if (k === "response") k = `response:${String(rec.command)}`;
    if (k === "message_update") k = `message_update:${String((rec.assistantMessageEvent as Rec | undefined)?.type)}`;
    if (k === "message_start" || k === "message_end") k = `${k}:${String((rec.message as Rec | undefined)?.role)}`;
    if (out.at(-1) === k && (k.startsWith("message_update") || k === "tool_execution_update")) continue;
    out.push(k);
  }
  return out;
}

type Outcome = { seq: string[]; turnUsage: Rec[]; stats: Rec | undefined; calls: number; lastStop: unknown };

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

async function runCase(c: Case, attempt: string): Promise<Outcome> {
  const root = newRoot(mkdtempSync(join(tmpdir(), "pp-faux-s1-")));
  roots.push(root);
  writeScript(root, "t1", { steps: c.steps });
  const pi = new PiChild(root, "t1", attempt, c.nudge === true ? { nudge: true } : {});
  try {
    const state = await pi.call({ type: "get_state" }, 30_000);
    expect((state.data as Rec | undefined)?.model).toMatchObject({ provider: "pp-faux", id: "faux-1" });
    const from = pi.log.length;
    await pi.call({ type: "prompt", message: `run ${c.name}` });
    if (c.abort === true) {
      await pi.waitType("message_start", 10_000, from);
      await new Promise((r) => setTimeout(r, 200));
      await pi.call({ type: "abort" });
    }
    if (c.wedges === true) {
      // Give it a chance to settle (it must not), then show abort goes unanswered, then kill.
      const settled = await pi.waitType("agent_settled", 1500, from).then(
        () => true,
        () => false,
      );
      expect(settled).toBe(false);
      const answered = await pi.call({ type: "abort" }, 1500).then(
        () => true,
        () => false,
      );
      expect(answered).toBe(false);
      await pi.kill();
    } else {
      await pi.waitType("agent_settled", 20_000, from);
      // Late records (the abort response) land just after settle.
      await new Promise((r) => setTimeout(r, 100));
    }
    const log = pi.log.slice(from);
    const turnUsage = log.filter((r) => r.type === "turn_end").map((r) => (r.message as Rec).usage as Rec);
    const stats = c.wedges === true ? undefined : ((await pi.call({ type: "get_session_stats" })).data as Rec);
    const lastAssistant = [...log]
      .reverse()
      .find((r) => r.type === "message_end" && (r.message as Rec).role === "assistant")?.message as Rec | undefined;
    return {
      seq: normalize(log),
      turnUsage,
      stats,
      calls: pi.providerCalls().length,
      lastStop: lastAssistant?.stopReason,
    };
  } finally {
    await pi.kill();
  }
}

/** The sequences spike S1 recorded on this OS (tools/probes/results, ADR 0001). */
function spikeSequences(): Map<string, string> {
  const os = process.platform === "darwin" ? "macos" : "linux";
  const results = JSON.parse(
    readFileSync(new URL(`../../../../tools/probes/results/${os}.json`, import.meta.url), "utf8"),
  ) as { probes: { S1: { metrics: { scripts: { name: string; sequence: string }[] } } } };
  return new Map(results.probes.S1.metrics.scripts.map((s) => [s.name, s.sequence]));
}

describe("S1 scripts replay identically (D78)", () => {
  const spike = spikeSequences();

  it("covers the 20 spike scripts", () => {
    expect(CASES.map((c) => c.name).sort()).toEqual([...spike.keys()].sort());
  });

  it.concurrent.each(CASES)("$name", async (c) => {
    const [a, b] = await Promise.all([runCase(c, "a"), runCase(c, "b")]);
    expect(a.seq.length).toBeGreaterThan(0);
    expect(b.seq).toEqual(a.seq);
    expect(a.seq.join(" ")).toBe(spike.get(c.name));
    if (c.usageCheck === true) {
      const scripted = c.steps.flatMap((s) => ("usage" in s && s.usage !== undefined ? [s.usage] : []));
      for (const o of [a, b]) {
        expect(o.turnUsage).toHaveLength(scripted.length);
        scripted.forEach((u, i) => {
          expect(o.turnUsage[i]).toMatchObject({
            input: u.input,
            output: u.output,
            cacheRead: u.cacheRead ?? 0,
            cacheWrite: u.cacheWrite ?? 0,
            cost: { total: u.cost ?? 0 },
          });
        });
        const tokens = o.stats?.tokens as Rec;
        expect(tokens.input).toBe(scripted.reduce((n, u) => n + u.input, 0));
        expect(tokens.output).toBe(scripted.reduce((n, u) => n + u.output, 0));
        expect(o.stats?.cost).toBeCloseTo(
          scripted.reduce((n, u) => n + (u.cost ?? 0), 0),
          12,
        );
      }
    }
  });
});

// S1 (D78): faux provider via a test-only extension (pi.registerProvider + own streamSimple). 20 scripts, each run
// twice; the event-type sequences must be identical (ids and times ignored; consecutive identical streaming updates
// collapsed, because the faux core chunks text at random sizes); scripted usage/cost must reach RPC turn_end and
// get_session_stats unchanged. Each script's pi-side effect is recorded.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Step } from "../../ext/pp-faux/index.ts";
import { type Probe, result } from "../lib/result.ts";
import type { Rec } from "../lib/rpc.ts";
import { dispose, type PiChild, ready, type Role, spawnPi } from "../lib/spawn.ts";

type Script = {
  name: string;
  role?: Role;
  steps: Step[];
  abort?: boolean;
  abortIfNoSettleMs?: number;
  probe?: Record<string, boolean>;
  usageCheck?: boolean;
};

const U1 = { input: 1234, output: 56, cacheRead: 7, cacheWrite: 8, cost: 0.0421 };
const U2 = { input: 4321, output: 65, cost: 0.1337 };
const done = { tools: [{ name: "report", args: { kind: "done", summary: "ok" }, id: "rep" }] } as Step;

const SCRIPTS: Script[] = [
  { name: "text", steps: [{ text: "hello there" }] },
  { name: "text+usage", steps: [{ text: "priced", usage: U1 }], usageCheck: true },
  { name: "thinking+text", steps: [{ text: "after thought", thinking: "hmm let me think" }] },
  {
    name: "tool read",
    steps: [{ tools: [{ name: "read", args: { path: "README.md" }, id: "r1" }] }, { text: "read it" }],
  },
  { name: "tool then report", steps: [{ tools: [{ name: "ls", args: {}, id: "l1" }] }, done] },
  {
    name: "batch read+read",
    steps: [
      {
        tools: [
          { name: "read", args: { path: "README.md" }, id: "r1" },
          { name: "read", args: { path: "README.md" }, id: "r2" },
        ],
      },
      { text: "ok" },
    ],
  },
  {
    name: "batch 3 tools",
    steps: [
      {
        tools: [
          { name: "ls", args: {}, id: "a" },
          { name: "grep", args: { pattern: "x" }, id: "b" },
          { name: "find", args: { pattern: "*.md" }, id: "c" },
        ],
      },
      { text: "ok" },
    ],
  },
  { name: "report terminal", steps: [done, { text: "SHOULD NOT RUN" }] },
  { name: "bash", steps: [{ tools: [{ name: "bash", args: { command: "echo s1" }, id: "b1" }] }, done] },
  { name: "hang+abort", steps: [{ hang: true }], abort: true },
  { name: "hang_after(3)+abort", steps: [{ hang_after: 3 }], abort: true },
  { name: "malformed", steps: [{ malformed: true }, { text: "after malformed" }], abortIfNoSettleMs: 3000 },
  { name: "error(429) then ok", steps: [{ error: 429 }, { text: "recovered" }] },
  { name: "error(500) then ok", steps: [{ error: 500 }, { text: "recovered" }] },
  { name: "error(500) x2 (retries exhausted)", steps: [{ error: 500 }, { error: 500 }] },
  { name: "error(400) non-retryable", steps: [{ error: 400, message: "400 invalid_request: bad thing" }] },
  { name: "slow(tps)", steps: [{ text: "slow words come out", tps: 200 }] },
  {
    name: "usage on tool step + text",
    steps: [
      { tools: [{ name: "ls", args: {}, id: "l1" }], usage: U1 },
      { text: "fin", usage: U2 },
    ],
    usageCheck: true,
  },
  { name: "length stop", steps: [{ length_stop: true, usage: { input: 10, output: 5 } }] },
  { name: "nudge then report", steps: [{ text: "forgot to report" }, done], probe: { nudge: true, batch_rule: true } },
];

function norm(log: { rec: Rec }[]): string[] {
  const out: string[] = [];
  for (const { rec } of log) {
    let k = rec.type;
    if (k === "response") k = `response:${String(rec.command)}`;
    if (k === "message_update") k = `message_update:${String((rec.assistantMessageEvent as Rec | undefined)?.type)}`;
    if (k === "message_start" || k === "message_end") k = `${k}:${String((rec.message as Rec | undefined)?.role)}`;
    if (out[out.length - 1] === k && (k.startsWith("message_update") || k === "tool_execution_update")) continue;
    out.push(k);
  }
  return out;
}

async function runScript(
  s: Script,
): Promise<{ seq: string[]; effect: Record<string, unknown>; usageOk: boolean | null; err?: string }> {
  const pc: PiChild = spawnPi({
    role: s.role ?? "code",
    script: { steps: s.steps },
    probe: s.probe ?? { batch_rule: true },
  });
  try {
    await ready(pc);
    const from = pc.rpc.log.length;
    const resp = await pc.rpc.call({ type: "prompt", message: `run ${s.name}` });
    if (s.abort) {
      await pc.rpc.waitType("message_start", 10_000, from);
      await new Promise((r) => setTimeout(r, 200));
      await pc.rpc.call({ type: "abort" }, 15_000);
    }
    let hungUntilAbort = false;
    let abortAnswered: boolean | undefined;
    let settled: Rec = { type: "killed", aborted: "killed" };
    if (s.abortIfNoSettleMs) {
      const early = await pc.rpc.waitType("agent_settled", s.abortIfNoSettleMs, from).catch(() => undefined);
      if (!early) {
        hungUntilAbort = true;
        abortAnswered = await pc.rpc.call({ type: "abort" }, 5000).then(
          () => true,
          () => false,
        );
        const after = await pc.rpc.waitType("agent_settled", 3000, from).catch(() => undefined);
        if (after) settled = after;
        else process.kill(pc.pid, "SIGKILL"); // only a kill recovers it
      } else settled = early;
    } else settled = await pc.rpc.waitType("agent_settled", 20_000, from);
    await new Promise((r) => setTimeout(r, 100));
    const log = pc.rpc.log.slice(from);
    const turnEnds = log.filter((l) => l.rec.type === "turn_end").map((l) => (l.rec.message as Rec).usage as Rec);
    const stats = (
      pc.exitInfo || settled.aborted === "killed" ? {} : ((await pc.rpc.call({ type: "get_session_stats" })).data ?? {})
    ) as Record<string, unknown>;
    const lastAssistant = [...log]
      .reverse()
      .find((l) => l.rec.type === "message_end" && (l.rec.message as Rec).role === "assistant")?.rec.message as
      Rec | undefined;
    const effect = {
      prompt: (resp.data as Rec | undefined)?.disposition ?? resp.error,
      turns: turnEnds.length,
      model_calls: countCalls(pc),
      retries: log.filter((l) => l.rec.type === "auto_retry_start").length,
      last_stop: lastAssistant?.stopReason,
      last_error:
        typeof lastAssistant?.errorMessage === "string"
          ? (lastAssistant.errorMessage as string).slice(0, 120)
          : undefined,
      settled_aborted: settled.aborted,
      nudges: pc.ch!.frames("run_label").filter((f) => f.p?.kind === "nudge_fired").length,
      reports: pc.ch!.frames("report").length,
      extension_errors: log.filter((l) => l.rec.type === "extension_error").length,
      ...(s.abortIfNoSettleMs
        ? {
            hung_until_abort: hungUntilAbort,
            abort_answered: abortAnswered,
            recovered_by: settled.aborted === "killed" ? "kill" : "abort",
          }
        : {}),
    };
    let usageOk: boolean | null = null;
    if (s.usageCheck) {
      const scripted = s.steps
        .filter((st) => "usage" in st && st.usage)
        .map((st) => (st as { usage: typeof U1 }).usage);
      const sameUsage = scripted.every((u, i) => {
        const t = turnEnds[i]!;
        return (
          t.input === u.input &&
          t.output === u.output &&
          (t.cacheRead ?? 0) === (u.cacheRead ?? 0) &&
          (t.cacheWrite ?? 0) === (u.cacheWrite ?? 0) &&
          Math.abs(((t.cost as Rec).total as number) - (u.cost ?? 0)) < 1e-12
        );
      });
      const tok = stats.tokens as Rec;
      const sumIn = turnEnds.reduce((a, t) => a + (t.input as number), 0);
      const sumOut = turnEnds.reduce((a, t) => a + (t.output as number), 0);
      const sumCost = scripted.reduce((a, u) => a + (u.cost ?? 0), 0);
      usageOk =
        sameUsage && tok.input === sumIn && tok.output === sumOut && Math.abs((stats.cost as number) - sumCost) < 1e-12;
      Object.assign(effect, { stats_tokens: tok, stats_cost: stats.cost, turn_end_usage: turnEnds });
    }
    return { seq: norm(log), effect, usageOk };
  } catch (e) {
    return { seq: [], effect: {}, usageOk: false, err: `${String(e)} ${pc.stderr().slice(-400)}` };
  } finally {
    await dispose(pc);
  }
}

/** Provider calls the faux extension served (its call log in the agent dir). */
function countCalls(pc: PiChild): number {
  const p = join(pc.agentDir, "faux-calls.jsonl");
  return existsSync(p) ? readFileSync(p, "utf8").trim().split("\n").length : 0;
}

export const s01: Probe = {
  id: "S1",
  title: "faux provider via test-only extension",
  async run() {
    let passes = 0;
    const scripts: Record<string, unknown>[] = [];
    const notes: string[] = [];
    for (const s of SCRIPTS) {
      const a = await runScript(s);
      const b = await runScript(s);
      const same = a.seq.length > 0 && JSON.stringify(a.seq) === JSON.stringify(b.seq);
      const usage = a.usageOk !== false && b.usageOk !== false;
      const ok = same && usage && !a.err && !b.err;
      if (ok) passes++;
      else notes.push(`${s.name}: identical=${same} usage=${usage} ${a.err ?? ""} ${b.err ?? ""}`);
      scripts.push({
        name: s.name,
        identical: same,
        usage_unchanged: s.usageCheck ? usage : undefined,
        effect: a.effect,
        sequence: a.seq.join(" "),
        ...(same ? {} : { sequence_b: b.seq.join(" ") }),
      });
    }
    return result(
      "S1",
      "20 scripts x2 with identical event-type sequences; scripted usage and cost unchanged in turn_end and get_session_stats",
      SCRIPTS.length,
      passes,
      { scripts },
      notes,
    );
  },
};

// S2: RPC verbs as 01 §3.5 and §4 assume: prompt to an idle child, prompt while streaming with/without
// streamingBehavior, steer, clear_queue, abort (agent_before_settle skipped), the agent_before_settle nudge with an
// appended custom_message (continues exactly once), and the coordinator nudge for unacked delivered ids. 10/10 each.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Step } from "../../ext/pp-faux/index.ts";
import { type Probe, result } from "../lib/result.ts";
import type { Rec } from "../lib/rpc.ts";
import { dispose, type PiChild, ready, type SpawnOpts, spawnPi } from "../lib/spawn.ts";

type Call = { index: number; lastUserText: string | null; messages: number };
export function fauxCalls(pc: PiChild): Call[] {
  const p = join(pc.agentDir, "faux-calls.jsonl");
  return existsSync(p)
    ? readFileSync(p, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Call)
    : [];
}

const sleepTool = (id: string, s = 1): Step => ({ tools: [{ name: "bash", args: { command: `sleep ${s}` }, id }] });
const report: Step = { tools: [{ name: "report", args: { kind: "done", summary: "ok" }, id: "rep" }] };

type Case = {
  name: string;
  opts: Omit<SpawnOpts, "role"> & { role?: SpawnOpts["role"] };
  drive: (pc: PiChild) => Promise<{ ok: boolean; m: Record<string, unknown> }>;
};

const settle = (pc: PiChild, from: number) => pc.rpc.waitType("agent_settled", 20_000, from);
const nudges = (pc: PiChild) => pc.ch!.frames("run_label").filter((f) => f.p?.kind === "nudge_fired").length;

const CASES: Case[] = [
  {
    name: "prompt to an idle child (twice)",
    opts: { script: { steps: [{ text: "one" }, { text: "two" }] } },
    async drive(pc) {
      const a = await pc.rpc.call({ type: "prompt", message: "first" });
      await settle(pc, 0);
      const from = pc.rpc.log.length;
      const b = await pc.rpc.call({ type: "prompt", message: "second" });
      await settle(pc, from);
      const starts = pc.rpc.types().filter((t) => t === "agent_start").length;
      const calls = fauxCalls(pc);
      const ok =
        (a.data as Rec).disposition === "started" &&
        (b.data as Rec).disposition === "started" &&
        starts === 2 &&
        calls.length === 2 &&
        (calls[1]?.lastUserText ?? "").includes("second");
      return {
        ok,
        m: {
          dispositions: [(a.data as Rec).disposition, (b.data as Rec).disposition],
          agent_starts: starts,
          model_calls: calls.length,
        },
      };
    },
  },
  {
    name: "prompt while streaming: none / steer / followUp",
    opts: { script: { steps: [sleepTool("s1"), { text: "a" }, { text: "b" }] } },
    async drive(pc) {
      await pc.rpc.call({ type: "prompt", message: "go" });
      await pc.rpc.waitType("tool_execution_start", 10_000);
      const none = await pc.rpc.call({ type: "prompt", message: "NO-SB" });
      const st = await pc.rpc.call({ type: "prompt", message: "STEER1", streamingBehavior: "steer" });
      const fu = await pc.rpc.call({ type: "prompt", message: "FOLLOW1", streamingBehavior: "followUp" });
      await pc.rpc.waitFor((r) => r.type === "agent_settled", 20_000, "settle");
      const calls = fauxCalls(pc);
      const ok =
        none.success === false &&
        (st.data as Rec | undefined)?.disposition === "queued" &&
        (fu.data as Rec | undefined)?.disposition === "queued" &&
        calls.length === 3 &&
        (calls[1]?.lastUserText ?? "").includes("STEER1") &&
        (calls[2]?.lastUserText ?? "").includes("FOLLOW1");
      return {
        ok,
        m: {
          no_streaming_behavior: none.success === false ? String(none.error).slice(0, 100) : "accepted",
          steer: (st.data as Rec | undefined)?.disposition,
          followUp: (fu.data as Rec | undefined)?.disposition,
          model_calls: calls.length,
          call2_user: calls[1]?.lastUserText?.slice(0, 60),
          call3_user: calls[2]?.lastUserText?.slice(0, 60),
        },
      };
    },
  },
  {
    name: "steer is delivered before the next model call",
    opts: { script: { steps: [sleepTool("s1"), { text: "a" }] } },
    async drive(pc) {
      await pc.rpc.call({ type: "prompt", message: "go" });
      await pc.rpc.waitType("tool_execution_start", 10_000);
      const s = await pc.rpc.call({ type: "steer", message: "STEER2" });
      await settle(pc, 0);
      const calls = fauxCalls(pc);
      const ok = s.success === true && calls.length === 2 && (calls[1]?.lastUserText ?? "").includes("STEER2");
      return { ok, m: { steer: (s.data as Rec | undefined)?.disposition, model_calls: calls.length } };
    },
  },
  {
    name: "clear_queue returns queued text and drops it",
    opts: { script: { steps: [sleepTool("s1"), { text: "a" }, { text: "should not run" }] } },
    async drive(pc) {
      await pc.rpc.call({ type: "prompt", message: "go" });
      await pc.rpc.waitType("tool_execution_start", 10_000);
      await pc.rpc.call({ type: "steer", message: "S-CLR" });
      await pc.rpc.call({ type: "follow_up", message: "F-CLR" });
      const c = await pc.rpc.call({ type: "clear_queue" });
      await settle(pc, 0);
      await new Promise((r) => setTimeout(r, 300));
      const calls = fauxCalls(pc);
      const d = (c.data ?? {}) as { steering?: string[]; followUp?: string[] };
      const ok =
        JSON.stringify(d.steering) === '["S-CLR"]' &&
        JSON.stringify(d.followUp) === '["F-CLR"]' &&
        calls.length === 2 &&
        !calls.some((x) => (x.lastUserText ?? "").includes("CLR"));
      return { ok, m: { cleared: d, model_calls: calls.length } };
    },
  },
  {
    name: "abort: settled(aborted) and agent_before_settle skipped",
    opts: { script: { steps: [{ hang: true }] }, probe: { nudge: true } },
    async drive(pc) {
      await pc.rpc.call({ type: "prompt", message: "go" });
      await pc.rpc.waitType("message_start", 10_000);
      await new Promise((r) => setTimeout(r, 100));
      const t = performance.now();
      const a = await pc.rpc.call({ type: "abort" }, 15_000);
      const s = await settle(pc, 0);
      const ms = performance.now() - t;
      const ok = a.success === true && s.aborted === true && nudges(pc) === 0 && fauxCalls(pc).length === 1;
      return { ok, m: { settled_aborted: s.aborted, nudges: nudges(pc), abort_to_settled_ms: Math.round(ms) } };
    },
  },
  {
    name: "thread nudge: appended custom_message continues exactly once",
    opts: {
      script: { steps: [{ text: "forgot" }, report, { text: "never" }] },
      probe: { nudge: true, batch_rule: true },
    },
    async drive(pc) {
      await pc.rpc.call({ type: "prompt", message: "go" });
      const s = await settle(pc, 0);
      await new Promise((r) => setTimeout(r, 200));
      const calls = fauxCalls(pc);
      const custom = pc.rpc.log.filter(
        (l) => l.rec.type === "message_end" && (l.rec.message as Rec).role === "custom",
      ).length;
      const ok =
        nudges(pc) === 1 &&
        calls.length === 2 &&
        (calls[1]?.lastUserText ?? "").includes("report(") &&
        pc.ch!.frames("report").length === 1 &&
        s.aborted !== true;
      return {
        ok,
        m: {
          nudges: nudges(pc),
          model_calls: calls.length,
          custom_message_events: custom,
          agent_starts: pc.rpc.types().filter((t) => t === "agent_start").length,
          settles: pc.rpc.types().filter((t) => t === "agent_settled").length,
        },
      };
    },
  },
  {
    name: "thread nudge fires once even if the model ignores it",
    opts: {
      script: { steps: [{ text: "a" }, { text: "b" }, { text: "c" }] },
      probe: { nudge: true, batch_rule: true },
    },
    async drive(pc) {
      await pc.rpc.call({ type: "prompt", message: "go" });
      await settle(pc, 0);
      await new Promise((r) => setTimeout(r, 300));
      const calls = fauxCalls(pc);
      const ok =
        nudges(pc) === 1 && calls.length === 2 && pc.rpc.types().filter((t) => t === "agent_settled").length === 1;
      return { ok, m: { nudges: nudges(pc), model_calls: calls.length } };
    },
  },
  {
    name: "coordinator nudge for unacked delivered ids",
    opts: {
      role: "coordinator",
      script: {
        steps: [
          { text: "hmm" },
          { tools: [{ name: "reply", args: { text: "hi", event_ids: ["e1"] }, id: "rp" }] },
          { text: "never" },
        ],
      },
      probe: { nudge: true, batch_rule: true },
      toolHandlers: { reply: () => ({ ok: true, r: { message_id: "m1", unacked: [] } }) },
    },
    async drive(pc) {
      pc.ch!.evt("run_start", { run_gen: 1, delivered: [{ event_id: "e1", origin: "operator" }] });
      await new Promise((r) => setTimeout(r, 50));
      await pc.rpc.call({ type: "prompt", message: "operator: hello (e1)" });
      await settle(pc, 0);
      await new Promise((r) => setTimeout(r, 200));
      const calls = fauxCalls(pc);
      const replies = pc.ch!.frames("reply");
      const ok =
        nudges(pc) === 1 && calls.length === 2 && (calls[1]?.lastUserText ?? "").includes("e1") && replies.length === 1;
      return { ok, m: { nudges: nudges(pc), model_calls: calls.length, replies: replies.length } };
    },
  },
];

export const s02: Probe = {
  id: "S2",
  title: "prompt, steer, clear_queue, abort, nudge, streamingBehavior",
  async run() {
    let passes = 0;
    let runs = 0;
    const cases: Record<string, unknown>[] = [];
    const notes: string[] = [];
    for (const c of CASES) {
      let cp = 0;
      let last: Record<string, unknown> = {};
      for (let i = 0; i < 10; i++) {
        runs++;
        const pc = spawnPi({ role: "code", ...c.opts });
        try {
          await ready(pc);
          const r = await c.drive(pc);
          last = r.m;
          if (r.ok) cp++;
          else notes.push(`${c.name} run ${i}: ${JSON.stringify(r.m)}`);
        } catch (e) {
          notes.push(`${c.name} run ${i}: ${String(e)} ${pc.stderr().slice(-300)}`);
        } finally {
          await dispose(pc);
        }
      }
      passes += cp;
      cases.push({ case: c.name, passes: cp, runs: 10, sample: last });
    }
    return result(
      "S2",
      "each verb behaves as 01 §3.5/§4 assume; nudge continues exactly once; 10/10 per case",
      runs,
      passes,
      { cases },
      notes.slice(0, 20),
    );
  },
};

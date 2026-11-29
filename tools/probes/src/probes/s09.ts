// S9 (01 §3.5, P18): kill -9 pi at 10 points (mid-bash, mid-write, between tools), respawn with --session, parse the
// session file for completed calls since the last report(checkpoint) and compare with the RPC log.
import { readFileSync } from "node:fs";
import type { Step } from "../../ext/pp-faux/index.ts";
import { killGroup, sleep } from "../lib/ps.ts";
import { type Probe, result } from "../lib/result.ts";
import type { Rec } from "../lib/rpc.ts";
import { dispose, newRoot, type PiChild, ready, spawnPi } from "../lib/spawn.ts";

// Big enough to stream in many chunks; pi re-sends the growing partial arguments with every delta, so MBs are O(n^2).
const big = "x".repeat(50_000);
const STEPS: Step[] = [
  { tools: [{ name: "bash", args: { command: "echo one" }, id: "a1" }] },
  { tools: [{ name: "report", args: { kind: "checkpoint", summary: "cp" }, id: "cp" }] },
  { tools: [{ name: "bash", args: { command: "echo two" }, id: "a2" }] },
  { tools: [{ name: "write", args: { path: "f.txt", content: big }, id: "w1" }] },
  { tools: [{ name: "bash", args: { command: "sleep 2; echo three" }, id: "a3" }] },
  { tools: [{ name: "read", args: { path: "f.txt", limit: 1 }, id: "r1" }] },
  { tools: [{ name: "bash", args: { command: "echo four" }, id: "a4" }] },
  { tools: [{ name: "report", args: { kind: "done", summary: "fin" }, id: "dn" }] },
  { text: "after done" },
  { tools: [{ name: "report", args: { kind: "done", summary: "fin2" }, id: "dn2" }] },
  { text: "spare" },
];

type KillPoint = { name: string; pred: (r: Rec) => boolean; delayMs?: number };
const te = (type: string, id: string) => (r: Rec) => r.type === type && r.toolCallId === id;
const KILLS: KillPoint[] = [
  { name: "start of bash a2", pred: te("tool_execution_start", "a2") },
  { name: "after bash a2", pred: te("tool_execution_end", "a2") },
  { name: "mid-write w1", pred: te("tool_execution_start", "w1") },
  { name: "after write w1", pred: te("tool_execution_end", "w1") },
  { name: "mid-bash a3 (sleep)", pred: te("tool_execution_start", "a3"), delayMs: 800 },
  {
    name: "assistant message with a3",
    pred: (r) =>
      r.type === "message_end" && JSON.stringify(r.message).includes('"a3"') && (r.message as Rec).role === "assistant",
  },
  { name: "after bash a3", pred: te("tool_execution_end", "a3") },
  { name: "start of read r1", pred: te("tool_execution_start", "r1") },
  { name: "after read r1 (between tools)", pred: te("tool_execution_end", "r1") },
  { name: "turn_end after a4", pred: (r) => r.type === "turn_end" && JSON.stringify(r.message).includes('"a4"') },
];

function parseSession(file: string): { entries: Rec[]; bad: number } {
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  let bad = 0;
  const entries: Rec[] = [];
  for (const l of lines) {
    try {
      entries.push(JSON.parse(l) as Rec);
    } catch {
      bad++;
    }
  }
  return { entries, bad };
}

function toolResultIds(entries: Rec[]): string[] {
  return entries
    .filter((e) => e.type === "message" && (e.message as Rec)?.role === "toolResult")
    .map((e) => String((e.message as Rec).toolCallId));
}

function sinceCheckpoint(ids: string[]): string[] {
  const i = ids.lastIndexOf("cp");
  return i < 0 ? ids : ids.slice(i + 1);
}

export const s09: Probe = {
  id: "S9",
  title: "kill -9 mid-tool, then --session resume",
  async run() {
    let noCorruption = 0;
    let listCorrect = 0;
    const points: Record<string, unknown>[] = [];
    const notes: string[] = [];
    for (const k of KILLS) {
      const root = newRoot();
      let pc: PiChild = spawnPi({ root, role: "code", script: { steps: STEPS }, probe: { batch_rule: true } });
      let resumed: PiChild | undefined;
      const row: Record<string, unknown> = { kill_point: k.name };
      try {
        await ready(pc);
        await pc.rpc.call({ type: "prompt", message: "phase 1" });
        await pc.rpc.waitType("agent_settled", 15_000);
        const sessionFile = String(((await pc.rpc.call({ type: "get_state" })).data as Rec).sessionFile);
        const from = pc.rpc.log.length;
        await pc.rpc.call({ type: "prompt", message: "phase 2" });
        await pc.rpc.waitFor(k.pred, 60_000, k.name, from);
        if (k.delayMs) await sleep(k.delayMs);
        process.kill(pc.pid, "SIGKILL");
        await pc.exit;
        for (const g of pc.ch!.shells) killGroup(g, "SIGKILL");
        const rpcDone = pc.rpc.log
          .slice(from)
          .filter((l) => l.rec.type === "tool_execution_end")
          .map((l) => String(l.rec.toolCallId));
        const { entries, bad } = parseSession(sessionFile);
        const fileDone = sinceCheckpoint(toolResultIds(entries));
        const correct = JSON.stringify(fileDone) === JSON.stringify(rpcDone);
        Object.assign(row, {
          rpc_completed: rpcDone,
          session_completed_since_checkpoint: fileDone,
          unparsable_lines: bad,
          list_correct: correct,
        });
        await dispose(pc);
        // Respawn with --session; the faux cursor continues (D78).
        resumed = spawnPi({
          root,
          role: "code",
          script: { steps: STEPS },
          probe: { batch_rule: true, nudge: true },
          sessionFile,
        });
        pc = resumed;
        await ready(resumed);
        const st = (await resumed.rpc.call({ type: "get_state" })).data as Rec;
        const msgs = await resumed.rpc.call({ type: "get_messages" });
        const rf = resumed.rpc.log.length;
        const pr = await resumed.rpc.call({ type: "prompt", message: "resume: continue from your checkpoint" });
        const s = await resumed.rpc.waitType("agent_settled", 20_000, rf);
        const lastErr = [...resumed.rpc.log.slice(rf)]
          .reverse()
          .find((l) => l.rec.type === "message_end" && (l.rec.message as Rec).role === "assistant")?.rec.message as
          Rec | undefined;
        const after = parseSession(sessionFile);
        const synthetic = toolResultIds(after.entries).filter((id) => !toolResultIds(entries).includes(id));
        const resumeOk =
          st.sessionFile === sessionFile &&
          msgs.success === true &&
          pr.success === true &&
          s.aborted !== true &&
          lastErr?.stopReason !== "error" &&
          after.bad === 0;
        Object.assign(row, {
          resume_ok: resumeOk,
          resumed_messages: ((msgs.data as Rec)?.messages as unknown[] | undefined)?.length,
          tool_results_added_after_resume: synthetic,
          resume_last_stop: lastErr?.stopReason,
          resume_error: lastErr?.errorMessage,
        });
        if (bad === 0 && resumeOk) noCorruption++;
        if (correct) listCorrect++;
        if (!(bad === 0 && resumeOk && correct)) notes.push(`${k.name}: ${JSON.stringify(row)}`);
      } catch (e) {
        notes.push(`${k.name}: ${String(e)} ${pc.stderr().slice(-300)}`);
      } finally {
        await dispose(pc);
      }
      points.push(row);
    }
    const pass = noCorruption === 10 && listCorrect >= 9;
    const r = result(
      "S9",
      "10/10 no corruption and resume works; completed-call list since the checkpoint correct ≥ 9/10",
      10,
      pass ? 10 : Math.min(noCorruption, listCorrect),
      { no_corruption: noCorruption, list_correct: listCorrect, points },
      notes,
    );
    return r;
  },
};

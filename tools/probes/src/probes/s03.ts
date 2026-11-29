// S3 (D21, D81): terminating batch. The package's tool_call hook blocks non-terminal siblings of a terminal tool with
// terminate:true; the terminal call runs; the run ends after the batch. Variants with an invalid-args or unknown-tool
// sibling (rejected by pi before the hook) end at settle after one more turn, with the report accepted once.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Step, ToolStep } from "../../ext/pp-faux/index.ts";
import { type Probe, result } from "../lib/result.ts";
import type { Rec } from "../lib/rpc.ts";
import { dispose, newRoot, ready, type Role, spawnPi } from "../lib/spawn.ts";
import { fauxCalls } from "./s02.ts";

type T = ToolStep;
const rep: T = { name: "report", args: { kind: "done", summary: "s3" }, id: "rep" };
const read: T = { name: "read", args: { path: "README.md" }, id: "rd" };

type Pattern = { name: string; role: Role; batch: (marker: string) => T[]; variant: boolean; terminalIds: string[] };
const PATTERNS: Pattern[] = [
  { name: "[report, read]", role: "readonly", batch: () => [rep, read], variant: false, terminalIds: ["rep"] },
  { name: "[read, report]", role: "readonly", batch: () => [read, rep], variant: false, terminalIds: ["rep"] },
  {
    name: "[reply, no_reply_needed]",
    role: "coordinator",
    batch: (): T[] => [
      { name: "reply", args: { text: "hi", event_ids: ["e1"] }, id: "rp" },
      { name: "no_reply_needed", args: { event_ids: ["e2"] }, id: "nr" },
    ],
    variant: false,
    terminalIds: ["rp", "nr"],
  },
  {
    name: "[report, bash touch marker]",
    role: "code",
    batch: (m) => [rep, { name: "bash", args: { command: `touch ${m}` }, id: "bs" }],
    variant: false,
    terminalIds: ["rep"],
  },
  {
    name: "[report, read{bad args}]",
    role: "readonly",
    batch: () => [rep, { name: "read", args: { nopath: 1 }, id: "bad" }],
    variant: true,
    terminalIds: ["rep"],
  },
  {
    name: "[report, nosuchtool]",
    role: "readonly",
    batch: () => [rep, { name: "nosuchtool", args: {}, id: "nst" }],
    variant: true,
    terminalIds: ["rep"],
  },
];
const RUNS = 20;

export const s03: Probe = {
  id: "S3",
  title: "terminating batch",
  async run() {
    let passes = 0;
    let runs = 0;
    const patterns: Record<string, unknown>[] = [];
    const notes: string[] = [];
    for (const p of PATTERNS) {
      let pp = 0;
      let sample: Record<string, unknown> = {};
      for (let i = 0; i < RUNS; i++) {
        runs++;
        const root = newRoot();
        const marker = join(root, "repo", "S3-MARKER");
        const steps: Step[] = [{ tools: p.batch(marker) }, { text: "after the batch" }, { text: "never" }];
        const pc = spawnPi({
          root,
          role: p.role,
          probe: { batch_rule: true },
          script: { steps },
          toolHandlers: {
            reply: () => ({ ok: true, r: { unacked: ["e2"] } }),
            no_reply_needed: () => ({ ok: true, r: { unacked: [] } }),
          },
        });
        try {
          await ready(pc);
          await pc.rpc.call({ type: "prompt", message: "go" });
          const s = await pc.rpc.waitType("agent_settled", 20_000);
          await new Promise((r) => setTimeout(r, 200));
          const calls = fauxCalls(pc).length;
          const ends = pc.rpc.log.filter((l) => l.rec.type === "tool_execution_end").map((l) => l.rec);
          const siblings = ends.filter((e) => !p.terminalIds.includes(String(e.toolCallId)));
          const terminals = ends.filter((e) => p.terminalIds.includes(String(e.toolCallId)));
          const sibText = siblings.map((e) => JSON.stringify((e.result as Rec)?.content ?? "").slice(0, 90));
          const blocked = siblings.every(
            (e) => e.isError === true && JSON.stringify(e.result).includes("E_TERMINAL_BATCH"),
          );
          const accepted =
            p.role === "coordinator"
              ? pc.ch!.frames("reply").length + pc.ch!.frames("no_reply_needed").length
              : pc.ch!.frames("report").length;
          const markerAbsent = !existsSync(marker);
          const terminalOk = terminals.length === p.terminalIds.length && terminals.every((e) => e.isError !== true);
          const ok = p.variant
            ? accepted === 1 &&
              calls === 2 &&
              terminalOk &&
              s.aborted !== true &&
              siblings.every((e) => e.isError === true && !JSON.stringify(e.result).includes("E_TERMINAL_BATCH"))
            : calls === 1 &&
              blocked &&
              terminalOk &&
              accepted === p.terminalIds.length &&
              markerAbsent &&
              s.aborted !== true;
          sample = {
            model_calls: calls,
            accepted,
            sibling_results: sibText,
            marker_absent: markerAbsent,
            terminal_reject_labels: pc.ch!.frames("run_label").filter((f) => f.p?.kind === "terminal_reject").length,
          };
          if (ok) pp++;
          else notes.push(`${p.name} run ${i}: ${JSON.stringify(sample)}`);
        } catch (e) {
          notes.push(`${p.name} run ${i}: ${String(e)} ${pc.stderr().slice(-300)}`);
        } finally {
          await dispose(pc);
        }
      }
      passes += pp;
      patterns.push({ pattern: p.name, variant: p.variant, passes: pp, runs: RUNS, sample });
    }
    return result(
      "S3",
      "plain batches: run ends after the batch (1 model call), siblings blocked, marker absent, 20/20; variants: one extra turn, report accepted once, 20/20",
      runs,
      passes,
      { patterns },
      notes.slice(0, 20),
    );
  },
};

// S8 (D6, D38): detached bash containment via the package's shell registry. S8c (D35): register-before-run gate with
// a stalled supervisor. S8d: the gate exits 125 on EOF or a wrong line.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Step } from "../../ext/pp-faux/index.ts";
import { GATE } from "../lib/gate.ts";
import { groupAlive, killGroup, sleep, waitUntil, withMarker } from "../lib/ps.ts";
import { type Probe, result, stats } from "../lib/result.ts";
import { BUILTINS, dispose, killTree, newRoot, ROLE_TOOLS, ready, spawnPi } from "../lib/spawn.ts";

// The probe-only crash tool must be in --tools to be active.
const CRASH_TOOLS = [...BUILTINS.code, ...ROLE_TOOLS.code, "crash"];

// A unique sleep duration is the marker in `ps` args.
const marker = () => `sleep ${400000 + Math.floor(Math.random() * 500000)}`;

type Variant = {
  name: string;
  steps: (m: string) => Step[];
  trigger: "shell" | "tool_end" | "settle";
  action: "kill9" | "crash" | "killTree";
  graceMs: number;
};
const VARIANTS: Variant[] = [
  {
    name: "kill -9 pi during foreground sleep",
    steps: (m) => [{ tools: [{ name: "bash", args: { command: m }, id: "b" }] }],
    trigger: "shell",
    action: "kill9",
    graceMs: 10_000,
  },
  {
    name: "kill -9 pi with a background (&) sleep",
    steps: (m) => [
      { tools: [{ name: "bash", args: { command: `${m} >/dev/null 2>&1 & echo started` }, id: "b" }] },
      { text: "idle" },
    ],
    trigger: "tool_end",
    action: "kill9",
    graceMs: 10_000,
  },
  {
    name: "pi crash (process.exit from a timer) with a background sleep",
    steps: (m) => [
      { tools: [{ name: "bash", args: { command: `${m} >/dev/null 2>&1 & echo started` }, id: "b" }] },
      { text: "idle" },
      { tools: [{ name: "crash", args: { how: "exit" }, id: "c" }] },
      { text: "x" },
    ],
    trigger: "settle",
    action: "crash",
    graceMs: 10_000,
  },
  {
    name: "pi crash (process.abort, SIGABRT) with a background sleep",
    steps: (m) => [
      { tools: [{ name: "bash", args: { command: `${m} >/dev/null 2>&1 & echo started` }, id: "b" }] },
      { text: "idle" },
      { tools: [{ name: "crash", args: { how: "abort" }, id: "c" }] },
      { text: "x" },
    ],
    trigger: "settle",
    action: "crash",
    graceMs: 10_000,
  },
  {
    name: "killTree SIGTERM path, TERM-ignoring background + foreground sleep",
    steps: (m) => [
      { tools: [{ name: "bash", args: { command: `(trap '' TERM; ${m}) >/dev/null 2>&1 & ${m}` }, id: "b" }] },
    ],
    trigger: "shell",
    action: "killTree",
    graceMs: 3_000,
  },
];

export const s08: Probe = {
  id: "S8",
  title: "detached bash containment",
  async run() {
    let passes = 0;
    let runs = 0;
    const variants: Record<string, unknown>[] = [];
    const notes: string[] = [];
    for (const v of VARIANTS) {
      let vp = 0;
      const clean: number[] = [];
      let survivedPiDeath = 0;
      const exits: string[] = [];
      for (let i = 0; i < 10; i++) {
        runs++;
        const m = marker();
        const pc = spawnPi({
          role: "code",
          tools: CRASH_TOOLS,
          probe: { crash_tool: true },
          script: { steps: v.steps(m) },
        });
        try {
          await ready(pc);
          await pc.rpc.call({ type: "prompt", message: "go" });
          if (v.trigger === "shell") await pc.ch!.waitFrame("shell_start", 10_000);
          else if (v.trigger === "tool_end")
            await pc.rpc.waitFor((r) => r.type === "tool_execution_end" && r.toolCallId === "b", 10_000, "bash end");
          else await pc.rpc.waitType("agent_settled", 10_000);
          await waitUntil(() => withMarker(m).length > 0, 5000);
          const before = withMarker(m).length;
          const t0 = performance.now();
          // crash variants: the shell was started by the first prompt; a second prompt runs the crash tool
          if (v.action === "crash") await pc.rpc.call({ type: "prompt", message: "crash now" });
          if (v.action === "kill9") process.kill(pc.pid, "SIGKILL");
          if (v.action === "killTree") await killTree(pc, v.graceMs);
          // crash: pi dies by itself; never wait unbounded
          const ex = await Promise.race([pc.exit, sleep(15_000).then(() => undefined)]);
          if (!ex) {
            notes.push(`${v.name} run ${i}: pi did not exit within 15 s; killed`);
            process.kill(pc.pid, "SIGKILL");
            await pc.exit;
          }
          exits.push(`${pc.exitInfo?.code ?? ""}/${pc.exitInfo?.signal ?? ""}`);
          await sleep(300);
          if (v.action !== "killTree" && withMarker(m).length > 0) survivedPiDeath++;
          // projectd's role: the agent stream hit EOF → killTree over the registered groups.
          if (v.action !== "killTree") await killTree(pc, v.graceMs);
          const ok = before > 0 && (await waitUntil(() => withMarker(m).length === 0, 60_000, 100));
          clean.push(performance.now() - t0);
          if (ok) vp++;
          else notes.push(`${v.name} run ${i}: survivors ${JSON.stringify(withMarker(m))} before=${before}`);
        } catch (e) {
          notes.push(`${v.name} run ${i}: ${String(e)} ${pc.stderr().slice(-300)}`);
        } finally {
          await dispose(pc);
          for (const r of withMarker(m)) killGroup(r.pgid, "SIGKILL");
        }
      }
      passes += vp;
      variants.push({
        variant: v.name,
        passes: vp,
        runs: 10,
        exit_signals: exits,
        ms_to_no_survivor: stats(clean),
        survived_pi_death_until_registry_kill: survivedPiDeath,
      });
    }
    // Observation: an uncaught throw from an extension timer does not take pi down.
    const t = spawnPi({
      role: "code",
      tools: CRASH_TOOLS,
      probe: { crash_tool: true },
      script: { steps: [{ tools: [{ name: "crash", args: { how: "throw" }, id: "c" }] }, { text: "x" }] },
    });
    let throwObservation: string;
    try {
      await ready(t);
      await t.rpc.call({ type: "prompt", message: "go" });
      await sleep(2000);
      throwObservation = t.exitInfo
        ? `pi exited ${t.exitInfo.code}/${t.exitInfo.signal}`
        : "pi survived an uncaught throw from an extension timer (still running after 2 s)";
    } finally {
      await dispose(t);
    }
    return result(
      "S8",
      "no process with the marker args survives 60 s after kill -9 / crash / killTree, 10/10 per variant",
      runs,
      passes,
      { variants, uncaught_throw_observation: throwObservation },
      notes.slice(0, 20),
    );
  },
};

export const s08c: Probe = {
  id: "S8c",
  title: "register-before-run gate with a stalled supervisor",
  async run() {
    let passes = 0;
    const notes: string[] = [];
    const toolErr: string[] = [];
    for (let i = 0; i < 10; i++) {
      const root = newRoot();
      const mk = join(root, "repo", "S8C-MARKER");
      const m = marker();
      const pc = spawnPi({
        root,
        role: "code",
        shellStart: "stall",
        limits: { gate_ack_timeout_ms: 2000 },
        script: {
          steps: [{ tools: [{ name: "bash", args: { command: `touch ${mk}; ${m}` }, id: "b" }] }, { text: "x" }],
        },
      });
      try {
        await ready(pc);
        await pc.rpc.call({ type: "prompt", message: "go" });
        await pc.ch!.waitFrame("shell_start", 10_000).catch(() => undefined);
        const pgid = pc.ch!.shells[0];
        const end = await pc.rpc.waitType("tool_execution_end", 15_000);
        await sleep(500);
        const errText = JSON.stringify(end.result).slice(0, 120);
        toolErr.push(errText);
        const ok =
          pgid !== undefined &&
          !existsSync(mk) &&
          !groupAlive(pgid) &&
          withMarker(m).length === 0 &&
          end.isError === true;
        if (ok) passes++;
        else
          notes.push(
            `run ${i}: pgid=${pgid} marker=${existsSync(mk)} alive=${pgid ? groupAlive(pgid) : "?"} err=${errText}`,
          );
      } catch (e) {
        notes.push(`run ${i}: ${String(e)}`);
      } finally {
        await dispose(pc);
        for (const r of withMarker(m)) killGroup(r.pgid, "SIGKILL");
      }
    }
    return result(
      "S8c",
      "supervisor never acks shell_start (stalled; gate ack timeout 2 s): marker absent, group killed, tool fails, 10/10",
      10,
      passes,
      {
        tool_error_sample: toolErr[0],
        stall_model:
          "the harness supervisor stops reading fd 3 (socket.pause) at shell_start, which is what the child observes from a SIGSTOPped projectd",
      },
      notes,
    );
  },
};

async function gateOnce(shell: string, input: "eof" | "bad" | "go"): Promise<{ code: number | null; marker: boolean }> {
  const dir = mkdtempSync(join(tmpdir(), "pp-gate-"));
  const mk = join(dir, "M");
  const child = spawn(shell, ["-c", `${GATE}touch ${mk}`], {
    stdio: ["ignore", "ignore", "ignore", "pipe"],
    detached: true,
  });
  const gate = child.stdio[3] as net.Socket;
  await sleep(50);
  if (input === "eof") gate.end();
  else gate.end(input === "bad" ? "xx\n" : "go\n");
  const code = await new Promise<number | null>((r) => child.once("exit", (c) => r(c)));
  return { code, marker: existsSync(mk) };
}

export const s08d: Probe = {
  id: "S8d",
  title: "gate exits on EOF or a wrong line",
  async run() {
    let passes = 0;
    let runs = 0;
    const rows: Record<string, unknown>[] = [];
    const shells = ["/bin/sh", "/bin/bash"].filter((s) => existsSync(s));
    for (const sh of shells) {
      for (const input of ["eof", "bad"] as const) {
        let p = 0;
        for (let i = 0; i < 10; i++) {
          runs++;
          const r = await gateOnce(sh, input);
          if (r.code === 125 && !r.marker) p++;
        }
        passes += p;
        rows.push({ shell: sh, input, passes: p, runs: 10 });
      }
      const ctl = await gateOnce(sh, "go");
      rows.push({ shell: sh, input: "go (control)", exit: ctl.code, marker: ctl.marker });
    }
    return result("S8d", "exit 125 and marker absent on EOF and on 'xx', 10/10 each (per shell)", runs, passes, {
      rows,
    });
  },
};

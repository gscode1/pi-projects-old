// T1: the bash override's operations (03 §2.1) against real `/bin/sh` shells and an in-memory agent stream whose
// projectd end acks, refuses or ignores `shell_start`. The real-pi versions are S7, S8, S8c and S15b
// (packages/projectd/test/bash.t2.test.ts); the gate prefix alone is S8d (gate.t2.test.ts).

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { encodeFrame, errorBody, type Frame, FrameDecoder, type WelcomePayload } from "@pp/protocol";
import { describe, expect, it, onTestFinished } from "vitest";
import { installBash } from "../src/bash/index.ts";
import { BASH_ENV_KEYS, bashEnvKeys, pickEnv } from "../src/bash/env.ts";
import { killGroup, ShellGroups } from "../src/bash/groups.ts";
import { clampTimeout, ppBashOperations, STDIN_TRANSPORT_REFUSED, stuckMessage } from "../src/bash/operations.ts";
import { PackageChannel } from "../src/channel.ts";
import type { PackageContext } from "../src/context.ts";
import { BatchState } from "../src/hooks/batch.ts";
import { RunTracker } from "../src/run.ts";

const LIMITS: WelcomePayload["limits"] = {
  req_timeout_ms: 30_000,
  req_timeout_ms_by_method: {},
  gate_ack_timeout_ms: 2000,

  bash_max_timeout_s: 1140,
  shell_kill_grace_ms: 300,
  log_max_per_run: 64,
  log_max_bytes: 4096,
  repo_context_max_bytes: 32_768,
  summary_max_bytes: 1024,
};
const SH = { shell: "/bin/sh", args: ["-c"] };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Policy = "ack" | "refuse" | "ignore";

function harness(policy: Policy = "ack", limits = LIMITS, onExit?: () => void) {
  const [childEnd, parentEnd] = duplexPair();
  const exits: number[] = [];
  const channel = new PackageChannel(childEnd, () => {
    onExit?.();
    exits.push(1);
  });
  const frames: Frame[] = [];
  const dec = new FrameDecoder();
  parentEnd.on("data", (b: Buffer) => {
    for (const f of dec.push(b)) {
      frames.push(f);
      if (f.t !== "req" || f.m !== "shell_start" || policy === "ignore") continue;
      parentEnd.write(
        encodeFrame(
          policy === "ack"
            ? { v: 1, id: f.id, t: "res", ok: true, r: {} }
            : { v: 1, id: f.id, t: "res", ok: false, e: errorBody("E_STATE", "no new shell while stop is pending") },
        ),
      );
    }
  });
  const groups = new ShellGroups();
  onTestFinished(() => groups.killAll());
  const dir = mkdtempSync(join(tmpdir(), "pp-bash-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const ops = (id = "call-1", outputReportMs?: number) =>
    ppBashOperations(
      { channel, limits, groups, shellConfig: () => SH, ...(outputReportMs === undefined ? {} : { outputReportMs }) },
      id,
    );
  let out = "";
  const run = (command: string, o: { timeout?: number; signal?: AbortSignal; reportMs?: number } = {}) => {
    const { reportMs, ...rest } = o;
    return ops("call-1", reportMs).exec(command, dir, {
      onData: (d) => (out += d.toString()),
      env: { PATH: process.env["PATH"] },
      ...rest,
    });
  };
  return { channel, parentEnd, frames, groups, dir, ops, run, exits, output: () => out };
}

const gone = (pgid: number) => {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch {
    return true;
  }
};
async function until(pred: () => boolean, ms = 5000) {
  for (let t = 0; t < ms && !pred(); t += 20) await sleep(20);
  expect(pred()).toBe(true);
}
const startOf = (frames: Frame[]) => {
  const f = frames.find((x) => x.t === "req" && x.m === "shell_start");
  if (f === undefined || f.t !== "req") throw new Error("no shell_start");
  return f.p as { tool_call_id: string; pgid: number };
};

describe("ppBashOperations: register before run (D35)", () => {
  it("sends shell_start{tool_call_id, pgid}, runs the command only after the ack, then shell_exit", async () => {
    const h = harness("ack");
    const r = await h.run('echo "out $$"; exit 3');
    const start = startOf(h.frames);
    expect(start.tool_call_id).toBe("call-1");
    // The shell leads its own group: `$$` is the pgid that was registered.
    expect(h.output()).toBe(`out ${start.pgid}\n`);
    expect(r).toEqual({ exitCode: 3 });
    await until(() => h.frames.some((f) => f.t === "evt" && f.m === "shell_exit"));
    expect(h.frames.find((f) => f.t === "evt" && f.m === "shell_exit")).toMatchObject({
      p: { pgid: start.pgid, code: 3 },
    });
  });

  it("refused (E_STATE while a stop is pending): the group is killed, the command never runs", async () => {
    const h = harness("refuse");
    const marker = join(h.dir, "marker");
    await expect(h.run(`touch ${marker}`)).rejects.toThrow(/^E_STATE: no new shell/);
    expect(existsSync(marker)).toBe(false);
    await until(() => gone(startOf(h.frames).pgid));
  });

  it("S8c in T1: no ack within gate_ack_timeout_ms fails the tool and kills the group", async () => {
    const h = harness("ignore", { ...LIMITS, gate_ack_timeout_ms: 300 });
    const marker = join(h.dir, "marker");
    const t0 = performance.now();
    await expect(h.run(`touch ${marker}`)).rejects.toThrow(/^supervisor unavailable/);
    expect(performance.now() - t0).toBeGreaterThanOrEqual(290);
    expect(existsSync(marker)).toBe(false);
    await until(() => gone(startOf(h.frames).pgid));
  });

  it("channel EOF before the ack: supervisor unavailable, nothing runs", async () => {
    const h = harness("ignore");
    const marker = join(h.dir, "marker");
    const p = h.run(`touch ${marker}`);
    await until(() => h.frames.length > 0);
    h.parentEnd.end();
    await expect(p).rejects.toThrow(/^supervisor unavailable/);
    expect(existsSync(marker)).toBe(false);
    await until(() => gone(startOf(h.frames).pgid));
  });

  it("refuses a shell that takes its command from stdin, before spawning anything", async () => {
    const h = harness("ack");
    const ops = ppBashOperations(
      {
        channel: h.channel,
        limits: LIMITS,
        groups: h.groups,
        shellConfig: () => ({ ...SH, commandTransport: "stdin" }),
      },
      "call-1",
    );
    await expect(ops.exec("true", h.dir, { onData: () => undefined })).rejects.toThrow(STDIN_TRANSPORT_REFUSED);
    expect(h.frames).toEqual([]);
  });
});

describe("ppBashOperations: timeout, abort, background children", () => {
  it("timeout: SIGTERM the group, SIGKILL after the grace, reject timeout:<s>", async () => {
    const h = harness("ack");
    const t0 = performance.now();
    // The shell and its sleep ignore SIGTERM, so only the SIGKILL after the grace ends them.
    await expect(h.run("trap '' TERM; sleep 30; echo late", { timeout: 0.5 })).rejects.toThrow(/^timeout:0.5$/);
    const took = performance.now() - t0;
    expect(took).toBeGreaterThanOrEqual(500 + LIMITS.shell_kill_grace_ms - 20);
    expect(took).toBeLessThan(3000);
    expect(h.output()).toBe("");
    await until(() => gone(startOf(h.frames).pgid));
  });

  it("abort: the group is terminated and the call rejects aborted", async () => {
    const h = harness("ack");
    const ac = new AbortController();
    const p = h.run("sleep 30", { signal: ac.signal });
    await until(() => h.frames.length > 0);
    await sleep(100);
    ac.abort();
    await expect(p).rejects.toThrow(/^aborted$/);
    await until(() => gone(startOf(h.frames).pgid));
  });

  it("a quiet `cmd &` does not hold the call; its group stays held until killAll", async () => {
    const h = harness("ack");
    const t0 = performance.now();
    await expect(h.run("sleep 30 & echo started")).resolves.toEqual({ exitCode: 0 });
    expect(performance.now() - t0).toBeLessThan(2000);
    const { pgid } = startOf(h.frames);
    expect(gone(pgid)).toBe(false);
    expect(h.groups.pgids).toEqual([pgid]);
    h.groups.killAll();
    await until(() => gone(pgid));
    h.groups.prune();
    expect(h.groups.pgids).toEqual([]);
  });
});

describe("bash env and timeout clamp", () => {
  it("passes only the allowlist; SSH_AUTH_SOCK only to code threads", () => {
    const env = {
      PATH: "/bin",
      HOME: "/h",
      ANTHROPIC_API_KEY: "k",
      PP_X: "1",
      PI_SESSION_ID: "s",
      SSH_AUTH_SOCK: "/s",
    };
    expect(pickEnv(env, bashEnvKeys({ role: "thread", thread_type: "readonly" }))).toEqual({
      PATH: "/bin",
      HOME: "/h",
    });
    expect(pickEnv(env, bashEnvKeys({ role: "coordinator" }))).toEqual({ PATH: "/bin", HOME: "/h" });
    expect(pickEnv(env, bashEnvKeys({ role: "thread", thread_type: "code" }))).toEqual({
      PATH: "/bin",
      HOME: "/h",
      SSH_AUTH_SOCK: "/s",
    });
    expect(BASH_ENV_KEYS).not.toContain("SSH_AUTH_SOCK");
  });

  it("carries bash_env_passthrough to code threads only, and never PP_*/PI_* (D274)", () => {
    const env = { PATH: "/bin", GH_TOKEN: "t", PP_X: "1", PI_Y: "2", OTHER: "o" };
    const names = ["GH_TOKEN", "PP_X", "PI_Y"];
    expect(pickEnv(env, bashEnvKeys({ role: "thread", thread_type: "code", bash_env_passthrough: names }))).toEqual({
      PATH: "/bin",
      GH_TOKEN: "t",
    });
    expect(pickEnv(env, bashEnvKeys({ role: "thread", thread_type: "readonly", bash_env_passthrough: names }))).toEqual(
      { PATH: "/bin" },
    );
    expect(pickEnv(env, bashEnvKeys({ role: "coordinator", bash_env_passthrough: names }))).toEqual({ PATH: "/bin" });
  });

  it("has no default timeout: an explicit one is min(timeout, max), anything else is none (D278)", () => {
    const l = { bash_max_timeout_s: 7200 };
    expect(clampTimeout(undefined, l)).toBeUndefined();
    expect(clampTimeout(5, l)).toBe(5);
    expect(clampTimeout(9999, l)).toBe(7200);
    expect(clampTimeout(0, l)).toBeUndefined();
    expect(clampTimeout(Number.NaN, l)).toBeUndefined();
    expect(clampTimeout(-3, l)).toBeUndefined();
    expect(clampTimeout(60, { bash_max_timeout_s: 20 })).toBe(20);
  });
});

describe("D278: shell_output, timeout_s and shell_stop", () => {
  const evtsOf = (frames: Frame[], m: string) => frames.flatMap((f) => (f.t === "evt" && f.m === m ? [f.p] : []));

  it("reports the cumulative stdout+stderr bytes, only when they changed", async () => {
    const h = harness("ack");
    await h.run("printf aaaa; sleep 0.35; printf bb >&2; sleep 0.45", { reportMs: 100 });
    const bytes = evtsOf(h.frames, "shell_output").map((p) => (p as { bytes: number }).bytes);
    expect(bytes.length).toBeGreaterThanOrEqual(2);
    expect(bytes.at(-1)).toBe(6);
    expect(bytes).toEqual([...new Set(bytes)].sort((a, b) => a - b));
    const pgid = startOf(h.frames).pgid;
    expect(evtsOf(h.frames, "shell_output").every((p) => (p as { pgid: number }).pgid === pgid)).toBe(true);
  });

  it("sends nothing for a silent command", async () => {
    const h = harness("ack");
    await h.run("sleep 0.4", { reportMs: 100 });
    expect(evtsOf(h.frames, "shell_output")).toEqual([]);
  });

  it("carries timeout_s in shell_start only for an explicit timeout", async () => {
    const h = harness("ack");
    await h.run("true");
    expect(startOf(h.frames)).not.toHaveProperty("timeout_s");
    const t = harness("ack");
    await t.run("true", { timeout: 90 });
    expect(startOf(t.frames)).toMatchObject({ timeout_s: 90 });
  });

  it("shell_stop kills the group and fails the tool with the partial output and the reason", async () => {
    const c = ctxFor(["bash"]);
    installBash(c.ctx, c.deps);
    const p = c.execute("call-s", { command: "echo partial-out; sleep 30" }).catch((e: Error) => e.message);
    await until(() => c.h.frames.some((f) => f.t === "req" && f.m === "shell_start"));
    const { pgid } = startOf(c.h.frames);
    await sleep(150);
    c.h.parentEnd.write(
      encodeFrame({ v: 1, id: 1, t: "evt", m: "shell_stop", p: { pgid, reason: "stuck", quiet_s: 600 } }),
    );
    const msg = await p;
    expect(msg).toContain("partial-out");
    expect(msg).toContain(stuckMessage(600));
    expect(msg).toContain("no output, no CPU use and no process change for 10 min");
    expect(msg).toContain("rerun with an explicit `timeout`");
    await until(() => gone(pgid));
    // The call is over: the same frame again, or one for a pgid we do not run, is ignored.
    c.h.parentEnd.write(encodeFrame({ v: 1, id: 2, t: "evt", m: "shell_stop", p: { pgid, reason: "stuck" } }));
    c.h.parentEnd.write(encodeFrame({ v: 1, id: 3, t: "evt", m: "shell_stop", p: { pgid: 999_999, reason: "stuck" } }));
    await sleep(50);
    expect(c.h.channel.isClosed).toBe(false);
  });

  it("an explicit timeout still kills at the timeout, with pi's timeout error", async () => {
    const h = harness("ack");
    await expect(h.run("sleep 30", { timeout: 1 })).rejects.toThrow("timeout:1");
  });
});

type Handler = (event: unknown, ctx: unknown) => unknown;

function fakePi() {
  const handlers = new Map<string, Handler[]>();
  const tools: { name: string }[] = [];
  const api = {
    on(name: string, h: Handler) {
      handlers.set(name, [...(handlers.get(name) ?? []), h]);
    },
    registerTool(def: { name: string }) {
      tools.push(def);
    },
  };
  const fire = (name: string, event: unknown) => (handlers.get(name) ?? []).map((h) => h(event, {}));
  return { pi: api as unknown as ExtensionAPI, tools, handlers, fire };
}

interface BashTool {
  execute(
    id: string,
    params: { command: string; timeout?: number },
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    ctx: { cwd: string },
  ): Promise<{ content: unknown }>;
}

function ctxFor(toolNames: string[]) {
  const killed: { pgid: number; sig: string | number }[] = [];
  const c = {
    exitListener: undefined as (() => void) | undefined,
    exitHooks: [] as (() => void)[],
    killed,
  };
  const h = harness("ack", LIMITS, () => c.exitListener?.());
  const fake = fakePi();
  const welcome: WelcomePayload = {
    proto: "1.0",
    role: "thread",
    thread_type: "code",
    run_id: "01RUN",
    run_gen: 1,
    limits: { ...LIMITS, bash_max_timeout_s: 30 },
    sections: { role_prompt: "", project_instructions: "", project_memory: "", repo_context: "" },
    tool_names: toolNames,
  };
  const ctx: PackageContext = {
    pi: fake.pi,
    channel: h.channel,
    welcome,
    run: new RunTracker(),
    batch: new BatchState(),
    log: () => undefined,
  };
  const deps = {
    onProcessExit: (fn: () => void) => c.exitHooks.push(fn),
    kill: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => {
      if (sig !== 0) killed.push({ pgid, sig });
      return killGroup(pgid, sig);
    },
  };
  const execute = (id: string, params: { command: string; timeout?: number }) => {
    const tool = fake.tools.find((t) => t.name === "bash") as unknown as BashTool;
    return tool.execute(id, params, undefined, undefined, { cwd: h.dir });
  };
  return Object.assign(c, { ctx, fake, h, deps, execute });
}

describe("installBash", () => {
  it("registers nothing for a role without bash", () => {
    const c = ctxFor(["read"]);
    expect(installBash(c.ctx, c.deps)).toBeUndefined();
    expect(c.fake.tools).toEqual([]);
    expect([...c.fake.handlers.keys()]).toEqual([]);
    expect(c.exitHooks).toEqual([]);
  });

  it("overrides bash and clamps an explicit timeout in tool_call (none by default)", () => {
    const c = ctxFor(["bash"]);
    installBash(c.ctx, c.deps);
    expect(c.fake.tools.map((t) => t.name)).toEqual(["bash"]);
    const calls: { input: Record<string, unknown>; want: number | undefined }[] = [
      { input: { command: "x" }, want: undefined },
      { input: { command: "x", timeout: 5 }, want: 5 },
      { input: { command: "x", timeout: 3600 }, want: 30 },
      { input: { command: "x", timeout: 0 }, want: undefined },
    ];
    for (const { input, want } of calls) {
      c.fake.fire("tool_call", { type: "tool_call", toolName: "bash", toolCallId: "c", input });
      if (want === undefined) expect(input).not.toHaveProperty("timeout");
      else expect(input).toMatchObject({ timeout: want });
    }
    const other = { path: "x" } as Record<string, unknown>;
    c.fake.fire("tool_call", { type: "tool_call", toolName: "read", toolCallId: "c", input: other });
    expect(other).toEqual({ path: "x" });
  });

  it("the per-call execute wrapper runs pi's bash through the gated operations with the call's id", async () => {
    const c = ctxFor(["bash"]);
    installBash(c.ctx, c.deps);
    const res = await c.execute("call-7", { command: "echo hi; echo $PI_SESSION_ID; env | grep -c ^PP_ || true" });
    expect(startOf(c.h.frames).tool_call_id).toBe("call-7");
    expect(res.content).toEqual([{ type: "text", text: "hi\n\n0\n" }]);
  });

  it("channel EOF kills every held group (foreground and `&`) before the factory's exit listener", async () => {
    const c = ctxFor(["bash"]);
    const groups = installBash(c.ctx, c.deps);
    const p = c.execute("call-8", { command: "sleep 30 & sleep 30" }).catch((e: Error) => e.message);
    await until(() => c.h.frames.length > 0);
    const { pgid } = startOf(c.h.frames);
    await until(() => groups?.pgids.includes(pgid) === true);
    await sleep(100);
    let killedBeforeExit: boolean | undefined;
    c.exitListener = () => (killedBeforeExit = c.killed.some((k) => k.pgid === pgid && k.sig === "SIGKILL"));
    c.h.parentEnd.end();
    await until(() => c.h.exits.length === 1);
    expect(killedBeforeExit).toBe(true);
    await until(() => gone(pgid));
    await p;
  });

  it("session_shutdown and process exit kill the held groups", async () => {
    const c = ctxFor(["bash"]);
    installBash(c.ctx, c.deps);
    const kill = async (id: string, trigger: () => void) => {
      await c.execute(id, { command: "sleep 30 >/dev/null 2>&1 &" });
      const f = c.h.frames.filter((x) => x.t === "req" && x.m === "shell_start").at(-1);
      if (f?.t !== "req") throw new Error("no shell_start");
      const pgid = (f.p as { pgid: number }).pgid;
      expect(gone(pgid)).toBe(false);
      trigger();
      await until(() => gone(pgid));
    };
    await kill("c1", () => c.fake.fire("session_shutdown", { type: "session_shutdown" }));
    expect(c.exitHooks).toHaveLength(1);
    await kill("c2", () => c.exitHooks[0]?.());
  });
});

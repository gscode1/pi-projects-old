// T1: the package factory's D60 order (03 §2) against a fake pi and an in-memory agent stream. The real-pi version
// of these checks is S22 (packages/projectd/test/agent-handshake.t2.test.ts).

import { duplexPair } from "node:stream";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { encodeFrame, type Frame, FrameDecoder, type WelcomePayload } from "@pp/protocol";
import { describe, expect, it } from "vitest";
import { EOF_EXIT_CODE, helloPayload, startPackage } from "../src/index.ts";

const WELCOME: WelcomePayload = {
  proto: "1.0",
  role: "coordinator",
  run_id: "01RUN",
  run_gen: 1,
  limits: {
    req_timeout_ms: 30_000,
    req_timeout_ms_by_method: {},
    gate_ack_timeout_ms: 10_000,
    bash_default_timeout_s: 120,
    bash_max_timeout_s: 1200,
    shell_kill_grace_ms: 2000,
    log_max_per_run: 2,
    log_max_bytes: 4096,
    repo_context_max_bytes: 32_768,
    summary_max_bytes: 1024,
  },
  sections: { role_prompt: "", project_instructions: "", project_memory: "", repo_context: "" },
  tool_names: [],
};

type Handler = (...args: unknown[]) => unknown;

function fakePi() {
  const handlers = new Map<string, Handler[]>();
  const calls: string[] = [];
  const api = {
    on(name: string, h: Handler) {
      calls.push(`on:${name}`);
      handlers.set(name, [...(handlers.get(name) ?? []), h]);
    },
    registerTool(def: { name: string }) {
      calls.push(`registerTool:${def.name}`);
    },
    getActiveTools: () => ["read", "grep", "find"],
    getAllTools: () => [
      { name: "read", sourceInfo: { path: "<builtin:read>" } },
      { name: "grep", sourceInfo: { path: "<builtin:grep>" } },
    ],
  };
  const fire = (name: string) => {
    for (const h of handlers.get(name) ?? []) h({ type: name }, {});
  };
  return { pi: api as unknown as ExtensionAPI, calls, fire };
}

function setup(waitMs = 2000) {
  const [childEnd, parentEnd] = duplexPair();
  const got: Frame[] = [];
  const dec = new FrameDecoder();
  parentEnd.on("data", (b: Buffer) => got.push(...dec.push(b)));
  const exits: number[] = [];
  const fake = fakePi();
  let opened = 0;
  const started = startPackage(fake.pi, {
    openTransport: () => {
      opened++;
      return childEnd;
    },
    exit: (c) => exits.push(c),
    welcomeWaitMs: waitMs,
  });
  let id = 100;
  const send = (m: string, p: Record<string, unknown>) =>
    parentEnd.write(encodeFrame({ v: 1, id: id++, t: "evt", m, p }));
  const until = async (pred: () => boolean) => {
    for (let i = 0; i < 200 && !pred(); i++) await new Promise((r) => setImmediate(r));
    expect(pred()).toBe(true);
  };
  return { started, parentEnd, got, exits, send, until, fake, opened: () => opened };
}

describe("package factory (D60)", () => {
  it("sends hello first, with the package, pi and build versions, and registers nothing before welcome", async () => {
    const s = setup();
    await s.until(() => s.got.length === 1);
    expect(s.opened()).toBe(1);
    expect(s.got[0]).toEqual({ v: 1, id: 1, t: "evt", m: "hello", p: helloPayload() });
    expect(helloPayload()).toEqual({
      proto: "1.0",
      pkg_version: __PP_PKG_VERSION__,
      pi_version: "1.7.0",
      build: "test",
    });
    expect(s.fake.calls).toEqual([]);
    s.send("welcome", WELCOME);
    const ctx = await s.started;
    expect(ctx.welcome).toEqual(WELCOME);
    // The hooks (M3-3) register before `ready`'s session_start handler; the coordinator also cancels compaction.
    expect(s.fake.calls).toEqual([
      "on:message_end",
      "on:tool_call",
      "on:tool_result",
      "on:agent_before_settle",
      "on:agent_settled",
      "on:session_before_compact",
      "on:before_agent_start",
      "on:session_start",
    ]);
  });

  it("has its EOF handler installed before welcome: a closed parent end exits the child", async () => {
    const s = setup(200);
    await s.until(() => s.got.length === 1);
    s.parentEnd.end();
    await s.until(() => s.exits.length === 1);
    expect(s.exits).toEqual([EOF_EXIT_CODE]);
    await expect(s.started).rejects.toThrow(/no welcome/);
  });

  it("sends ready once, from session_start, with the active tools and their sources", async () => {
    const s = setup();
    s.send("welcome", WELCOME);
    await s.started;
    s.fake.fire("session_start");
    s.fake.fire("session_start");
    await s.until(() => s.got.length === 2);
    await new Promise((r) => setImmediate(r));
    expect(s.got.map((f) => (f.t === "res" ? "res" : f.m))).toEqual(["hello", "ready"]);
    expect(s.got[1]).toMatchObject({
      m: "ready",
      p: {
        active_tools: ["read", "grep", "find"],
        tools: [
          { name: "read", source: "<builtin:read>" },
          { name: "grep", source: "<builtin:grep>" },
        ],
      },
    });
  });

  it.each([
    ["an invalid welcome", { ...WELCOME, limits: {} }, /invalid welcome/],
    ["another protocol major", { ...WELCOME, proto: "2.0" }, /proto 2.0/],
  ])("throws on %s, which fails pi's extension load", async (_name, payload, err) => {
    const s = setup();
    s.send("welcome", payload);
    await expect(s.started).rejects.toThrow(err);
  });

  it("throws when no welcome arrives in the wait", async () => {
    const s = setup(30);
    await expect(s.started).rejects.toThrow(/no welcome within 30 ms/);
    expect(s.exits).toEqual([]);
  });

  it("tracks delivered ids from run_start and logs an invalid one", async () => {
    const s = setup();
    s.send("welcome", WELCOME);
    const ctx = await s.started;
    s.send("run_start", {
      run_gen: 3,
      delivered: [
        { event_id: "e1", origin: "operator" },
        { event_id: "e2", origin: "thread" },
      ],
    });
    await s.until(() => ctx.run.runGen === 3);
    expect(ctx.run.unacked).toEqual(["e1", "e2"]);
    ctx.run.setUnacked(["e2"]);
    expect(ctx.run.unacked).toEqual(["e2"]);
    s.send("run_start", { run_gen: "x" });
    await s.until(() => s.got.some((f) => f.t === "evt" && f.m === "log"));
    expect(s.got.find((f) => f.t === "evt" && f.m === "log")).toMatchObject({
      p: { level: "error", msg: "invalid run_start payload ignored" },
    });
    expect(ctx.run.runGen).toBe(3);
  });

  it("caps evt log per run and reports the dropped count when the next run starts", async () => {
    const s = setup();
    s.send("welcome", WELCOME);
    const ctx = await s.started;
    for (let i = 0; i < 5; i++) ctx.log("info", `line ${i}`);
    s.send("run_start", { run_gen: 2, delivered: [] });
    await s.until(() => ctx.run.runGen === 2);
    await new Promise((r) => setImmediate(r));
    const logs = s.got.flatMap((f) => (f.t === "evt" && f.m === "log" ? [f.p] : []));
    expect(logs).toEqual([
      { level: "info", msg: "line 0", attrs: {} },
      { level: "info", msg: "line 1", attrs: {} },
      { level: "warn", msg: "log lines dropped over the per-run cap", attrs: { dropped: 3 } },
    ]);
  });
});

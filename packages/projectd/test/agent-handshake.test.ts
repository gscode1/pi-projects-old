// T1: projectd's agent channel, the D60 handshake checks (03 §1.6 checks 1-2 → `launch_rejected`) and the coordinator
// `run_start` ordering (01 §4), over an in-memory stream pair with a scripted child end.

import { duplexPair } from "node:stream";
import { encodeFrame, type Frame, FrameDecoder, type HelloPayload, type Payload } from "@pp/protocol";
import { describe, expect, it } from "vitest";
import { AgentChannel } from "../src/agent/channel.ts";
import { type HandshakeExpect, launchRejectedAudit, runHandshake, type WelcomeBody } from "../src/agent/handshake.ts";
import { promptCoordinator } from "../src/agent/run-start.ts";
import { writeAudit } from "../src/audit/audit.ts";
import { FakeBackend } from "../src/testing/fake-backend.ts";
import { FakeClock } from "../src/testing/clock.ts";
import { join } from "node:path";
import { openProjectDb } from "../src/store/db.ts";
import { tempDir } from "./helpers.ts";

const EXPECT: HandshakeExpect = { pkgVersion: "0.4.0", piVersion: "1.7.0", build: "test" };
const HELLO: HelloPayload = { proto: "1.0", pkg_version: "0.4.0", pi_version: "1.7.0", build: "test" };
const WELCOME: WelcomeBody = {
  role: "coordinator",
  run_id: "01RUN",
  run_gen: 1,
  limits: {
    req_timeout_ms: 30_000,
    req_timeout_ms_by_method: { web_fetch: 40_000 },
    gate_ack_timeout_ms: 10_000,
    bash_default_timeout_s: 120,
    bash_max_timeout_s: 1200,
    shell_kill_grace_ms: 2000,
    log_max_per_run: 64,
    log_max_bytes: 4096,
    repo_context_max_bytes: 32_768,
    summary_max_bytes: 1024,
  },
  sections: { role_prompt: "r", project_instructions: "", project_memory: "", repo_context: "" },
  tool_names: ["reply"],
};
const READY = { active_tools: ["read", "grep", "find", "reply"], tools: [{ name: "reply", source: "/pkg/index.js" }] };

/** A scripted child end: records what projectd sent and sends frames on request. */
function pair() {
  const [parentEnd, childEnd] = duplexPair();
  const channel = new AgentChannel(parentEnd);
  const got: Frame[] = [];
  const dec = new FrameDecoder();
  childEnd.on("data", (b: Buffer) => got.push(...dec.push(b)));
  let id = 1;
  const evt = (m: string, p: Payload) => childEnd.write(encodeFrame({ v: 1, id: id++, t: "evt", m, p }));
  const until = async (pred: () => boolean) => {
    for (let i = 0; i < 200 && !pred(); i++) await new Promise((r) => setImmediate(r));
    expect(pred()).toBe(true);
  };
  return { channel, childEnd, got, evt, until };
}

describe("runHandshake (D60)", () => {
  it("answers a valid hello with welcome and resolves on ready", async () => {
    const c = pair();
    const result = runHandshake(c.channel, EXPECT, WELCOME);
    c.evt("hello", HELLO);
    await c.until(() => c.got.length === 1);
    expect(c.got[0]).toEqual({ v: 1, id: 1, t: "evt", m: "welcome", p: { proto: "1.0", ...WELCOME } });
    c.evt("log", { level: "info", msg: "x", attrs: {} });
    c.evt("ready", READY);
    expect(await result).toEqual({ ok: true, hello: HELLO, ready: READY });
  });

  it.each([
    ["proto", { ...HELLO, proto: "2.0" }],
    ["pkg_version", { ...HELLO, pkg_version: "0.3.9" }],
    ["pi_version", { ...HELLO, pi_version: "1.7.1" }],
    ["build", { ...HELLO, build: "release" }],
  ] as const)("rejects a %s mismatch as launch_rejected and sends no welcome", async (reason, hello) => {
    const c = pair();
    const result = runHandshake(c.channel, EXPECT, WELCOME);
    c.evt("hello", hello);
    const r = await result;
    expect(r).toMatchObject({ ok: false, reason });
    await new Promise((res) => setImmediate(res));
    expect(c.got).toEqual([]);
  });

  it.each([
    ["a frame before hello", (c: ReturnType<typeof pair>) => c.evt("ready", READY), "protocol"],
    ["an invalid hello payload", (c: ReturnType<typeof pair>) => c.evt("hello", { proto: "1.0" }), "protocol"],
    ["EOF before hello", (c: ReturnType<typeof pair>) => c.childEnd.end(), "channel_closed"],
    [
      "an oversize frame",
      (c: ReturnType<typeof pair>) => {
        const head = Buffer.alloc(4);
        head.writeUInt32BE(2 * 1024 * 1024, 0);
        c.childEnd.write(head);
      },
      "channel_closed",
    ],
  ] as const)("rejects %s", async (_name, act, reason) => {
    const c = pair();
    const result = runHandshake(c.channel, EXPECT, WELCOME);
    act(c);
    expect(await result).toMatchObject({ ok: false, reason });
  });

  it("rejects a second hello or a request before ready", async () => {
    const c = pair();
    const result = runHandshake(c.channel, EXPECT, WELCOME);
    c.evt("hello", HELLO);
    c.evt("hello", HELLO);
    expect(await result).toMatchObject({ ok: false, reason: "protocol", detail: "expected ready, got hello" });
  });

  it("maps an aborted start window to no_hello or no_ready", async () => {
    const a = pair();
    const ac1 = new AbortController();
    const r1 = runHandshake(a.channel, EXPECT, WELCOME, { signal: ac1.signal });
    ac1.abort();
    expect(await r1).toMatchObject({ ok: false, reason: "no_hello" });

    const b = pair();
    const ac2 = new AbortController();
    const r2 = runHandshake(b.channel, EXPECT, WELCOME, { signal: ac2.signal });
    b.evt("hello", HELLO);
    await b.until(() => b.got.length === 1);
    ac2.abort();
    expect(await r2).toMatchObject({ ok: false, reason: "no_ready" });
  });

  it("writes launch_rejected{reason} to the audit table", () => {
    const dir = tempDir();
    const clock = new FakeClock();
    const { db } = openProjectDb(join(dir, "project.db"), join(dir, "backups"), clock);
    const id = writeAudit(
      db,
      clock,
      launchRejectedAudit("01RUN", { reason: "pkg_version", detail: "hello.pkg_version 0.3.9, expected 0.4.0" }, 2),
    );
    expect(db.prepare("SELECT actor, action, subject, run_gen, detail FROM audit WHERE id = ?").get(id)).toEqual({
      actor: "projectd",
      action: "launch_rejected",
      subject: "01RUN",
      run_gen: 2,
      detail: JSON.stringify({ reason: "pkg_version", detail: "hello.pkg_version 0.3.9, expected 0.4.0" }),
    });
    db.close();
  });
});

describe("AgentChannel", () => {
  it("answers requests without a handler with E_UNKNOWN_METHOD and a throwing handler with E_INTERNAL", async () => {
    const c = pair();
    c.childEnd.write(encodeFrame({ v: 1, id: 5, t: "req", m: "reply", p: {} }));
    await c.until(() => c.got.length === 1);
    expect(c.got[0]).toMatchObject({ id: 5, t: "res", ok: false, e: { code: "E_UNKNOWN_METHOD" } });
    c.channel.setRequestHandler(() => {
      throw new Error("boom");
    });
    c.childEnd.write(encodeFrame({ v: 1, id: 6, t: "req", m: "reply", p: {} }));
    await c.until(() => c.got.length === 2);
    expect(c.got[1]).toMatchObject({ id: 6, t: "res", ok: false, e: { code: "E_INTERNAL", message: "boom" } });
    c.channel.setRequestHandler((req) => ({ ok: true, r: { echo: req.m } }));
    c.childEnd.write(encodeFrame({ v: 1, id: 7, t: "req", m: "reply", p: {} }));
    await c.until(() => c.got.length === 3);
    expect(c.got[2]).toEqual({ v: 1, id: 7, t: "res", ok: true, r: { echo: "reply" } });
  });

  it("resolves closed once on EOF and refuses to send afterwards", async () => {
    const c = pair();
    c.childEnd.end();
    expect(await c.channel.closed).toEqual({ reason: "eof" });
    await expect(c.channel.sendEvent("run_start", {})).rejects.toThrow(/closed/);
  });
});

describe("promptCoordinator (01 §4)", () => {
  it("sends run_start{run_gen, delivered} before every prompt write", async () => {
    const c = pair();
    const clock = new FakeClock();
    const backend = new FakeBackend(clock);
    const order: string[] = [];
    c.childEnd.on("data", () => order.push("run_start"));
    backend.onCommand = (m) => order.push(m);
    const delivered = [{ event_id: "e1", origin: "operator" }];
    expect(await promptCoordinator(c.channel, backend, { runGen: 4, delivered, text: "go" })).toEqual({ ok: true });
    await promptCoordinator(c.channel, backend, {
      runGen: 4,
      delivered: [],
      text: "again",
      streamingBehavior: "steer",
    });
    expect(order).toEqual(["run_start", "prompt", "run_start", "prompt"]);
    expect(c.got).toEqual([
      { v: 1, id: 1, t: "evt", m: "run_start", p: { run_gen: 4, delivered } },
      { v: 1, id: 2, t: "evt", m: "run_start", p: { run_gen: 4, delivered: [] } },
    ]);
    expect(backend.trace.filter((t) => t.kind === "call")).toMatchObject([
      { method: "prompt", text: "go" },
      { method: "prompt", text: "again", streamingBehavior: "steer" },
    ]);
  });

  it("writes no prompt when the channel is closed", async () => {
    const c = pair();
    const backend = new FakeBackend(new FakeClock());
    c.channel.close();
    await expect(promptCoordinator(c.channel, backend, { runGen: 1, delivered: [], text: "go" })).rejects.toThrow();
    expect(backend.trace).toEqual([]);
  });
});

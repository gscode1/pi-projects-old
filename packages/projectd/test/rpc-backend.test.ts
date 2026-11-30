// M2-4 (T1): RpcBackend over in-memory streams standing in for pi's stdio: framing, correlation, the 01 §3.1
// mapping, usage parsing, the stderr ring and the content-free RPC log (04 §7.2).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import type { BackendEvent } from "../src/backend/types.ts";
import type { ExitInfo } from "../src/host/types.ts";
import { ByteRing, JsonlSplitter, RpcBackend } from "../src/rpc/backend.ts";
import { completedToolCalls, parseRpcLog, toSignal } from "../src/rpc/events.ts";
import { ChildSignals } from "../src/rpc/signals.ts";
import { FakeClock } from "../src/testing/clock.ts";
import { tempDir } from "./helpers.ts";

function fakePi() {
  const toPi = new PassThrough();
  const fromPi = new PassThrough();
  const rpc = Duplex.from({ readable: fromPi, writable: toPi });
  const stderr = new PassThrough();
  let exit: (i: ExitInfo) => void = () => undefined;
  const exited = new Promise<ExitInfo>((r) => (exit = r));
  const commands: Record<string, unknown>[] = [];
  const split = new JsonlSplitter();
  toPi.on("data", (c: Buffer) => {
    for (const l of split.push(c)) commands.push(JSON.parse(l) as Record<string, unknown>);
  });
  return {
    child: { rpc, stderr, exited },
    commands,
    send: (r: Record<string, unknown> | string) => fromPi.write(typeof r === "string" ? r : `${JSON.stringify(r)}\n`),
    exit: (i: ExitInfo) => {
      fromPi.end();
      exit(i);
    },
    stderr,
  };
}

const tick = () => new Promise((r) => setImmediate(r));

describe("JSONL framing (pi docs/rpc.md)", () => {
  it("splits on LF only, strips CR, keeps U+2028 inside records and UTF-8 across chunks", () => {
    const s = new JsonlSplitter();
    const euro = Buffer.from('{"a":"€"}\n');
    expect(s.push(euro.subarray(0, 7))).toEqual([]);
    expect(s.push(euro.subarray(7))).toEqual(['{"a":"€"}']);
    expect(s.push('{"b":"x y"}\r\n{"c":1}\n\n{"d"')).toEqual(['{"b":"x y"}', '{"c":1}']);
    expect(s.rest()).toBe('{"d"');
  });

  it("the byte ring keeps the last bytes", () => {
    const r = new ByteRing(5);
    r.push(Buffer.from("abc"));
    r.push(Buffer.from("defg"));
    expect(r.text()).toBe("cdefg");
  });
});

describe("RpcBackend (T1)", () => {
  it("correlates responses by id, out of order, and parses state and session stats", async () => {
    const pi = fakePi();
    const b = new RpcBackend({ child: pi.child, clock: new FakeClock() });
    const state = b.getState();
    const prompt = b.prompt("hi", { streamingBehavior: "steer" });
    await tick();
    expect(pi.commands).toEqual([
      { id: "r1", type: "get_state" },
      { id: "r2", type: "prompt", message: "hi", streamingBehavior: "steer" },
    ]);
    pi.send({ id: "r2", type: "response", command: "prompt", success: false, error: "No API key found" });
    pi.send({
      id: "r1",
      type: "response",
      command: "get_state",
      success: true,
      data: { model: { provider: "pp-faux", id: "faux-1" }, isStreaming: false, sessionFile: "/s/x.jsonl" },
    });
    expect(await prompt).toEqual({ ok: false, error: "No API key found" });
    expect(await state).toEqual({ model: "pp-faux/faux-1", isStreaming: false, sessionFile: "/s/x.jsonl" });
    const stats = b.getSessionStats();
    await tick();
    pi.send({
      id: "r3",
      type: "response",
      command: "get_session_stats",
      success: true,
      data: { tokens: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, total: 18 }, cost: 0.0421 },
    });
    expect(await stats).toEqual({ input_tokens: 10, output_tokens: 5, cache_tokens: 3, cost_micros: 42_100 });
  });

  it("reads the context fill from get_session_stats (K5 at 80 %, D224)", async () => {
    const pi = fakePi();
    const b = new RpcBackend({ child: pi.child, clock: new FakeClock() });
    const filled = b.getContextUsage();
    await tick();
    const stats = (contextUsage?: unknown) => ({
      type: "response",
      command: "get_session_stats",
      success: true,
      data: { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0, contextUsage },
    });
    pi.send({ id: "r1", ...stats({ tokens: 82_000, contextWindow: 100_000, percent: 82 }) });
    expect(await filled).toEqual({ tokens: 82_000, window: 100_000, percent: 82 });
    // After a compaction pi reports an unknown fill; with no window at all it reports nothing.
    const unknown = b.getContextUsage();
    await tick();
    pi.send({ id: "r2", ...stats({ tokens: null, contextWindow: 100_000, percent: null }) });
    expect(await unknown).toEqual({ tokens: null, window: 100_000, percent: null });
    const none = b.getContextUsage();
    await tick();
    pi.send({ id: "r3", ...stats(undefined) });
    expect(await none).toBeNull();
  });

  it("maps pi events to 01 §3.1 signals and parses turn usage", () => {
    const usage = { input: 1234, output: 56, cacheRead: 7, cacheWrite: 8, totalTokens: 1305, cost: { total: 0.0421 } };
    const cases: [Record<string, unknown>, BackendEvent | undefined][] = [
      [{ type: "agent_start" }, { type: "agent_start" }],
      [
        { type: "agent_end", messages: [] },
        { type: "activity", piType: "agent_end" },
      ],
      [
        { type: "agent_settled", aborted: true },
        { type: "agent_settled", aborted: true },
      ],
      [
        { type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: {} },
        { type: "tool_start", toolCallId: "c1", toolName: "bash" },
      ],
      [
        { type: "tool_execution_end", toolCallId: "c1", toolName: "bash", isError: true },
        { type: "tool_end", toolCallId: "c1", isError: true },
      ],
      [
        { type: "auto_retry_start", attempt: 1 },
        { type: "span_start", span: "retry" },
      ],
      [
        { type: "auto_retry_end", success: true },
        { type: "span_end", span: "retry" },
      ],
      [
        { type: "compaction_start", reason: "threshold" },
        { type: "span_start", span: "compaction" },
      ],
      [{ type: "compaction_end" }, { type: "span_end", span: "compaction" }],
      [
        { type: "turn_end", message: { role: "assistant", usage }, toolResults: [] },
        { type: "turn_end", usage: { input_tokens: 1234, output_tokens: 56, cache_tokens: 15, cost_micros: 42_100 } },
      ],
      [
        { type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "529 overloaded" } },
        { type: "message_end", stopReason: "error", errorMessage: "529 overloaded" },
      ],
      [
        { type: "message_end", message: { role: "user" } },
        { type: "activity", piType: "message_end" },
      ],
      [{ type: "queue_update" }, { type: "activity", piType: "queue_update" }],
      [{ type: "summarization_retry_scheduled" }, { type: "activity", piType: "summarization_retry_scheduled" }],
      [{ type: "response", id: "x" }, undefined],
    ];
    for (const [rec, sig] of cases) expect(toSignal(rec as { type: string }), String(rec["type"])).toEqual(sig);
  });

  it("writes a content-free RPC log, rings stderr, and fails pending commands on exit", async () => {
    const dir = tempDir();
    const clock = new FakeClock();
    const pi = fakePi();
    const b = new RpcBackend({
      child: pi.child,
      clock,
      rpcLog: join(dir, "rpc.jsonl"),
      stderrLog: { path: join(dir, "child.stderr"), maxBytes: 4 },
      stderrRingBytes: 6,
    });
    const events: BackendEvent[] = [];
    b.onEvent((e) => events.push(e));
    const abort = b.abort();
    pi.send({ type: "message_start", message: { role: "assistant", content: [{ type: "text", text: "SECRET" }] } });
    clock.advance(5);
    pi.send({ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "SECRET" } });
    pi.send({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: "SECRET", isError: false });
    pi.send({ type: "tool_execution_start", toolCallId: "c2", toolName: "bash", args: { command: "SECRET" } });
    pi.send("not json\n");
    pi.stderr.write("0123456789");
    await tick();
    pi.exit({ code: null, signal: "SIGKILL" });
    expect(await abort).toEqual({ ok: false, error: "child exited" });
    await tick();
    expect(events.at(-1)).toEqual({ type: "exit", code: null, signal: "SIGKILL" });
    expect(b.protocolErrors).toBe(1);
    expect(b.stderrTail()).toBe("456789");
    expect(readFileSync(join(dir, "child.stderr"), "utf8")).toBe("0123");
    const text = readFileSync(join(dir, "rpc.jsonl"), "utf8");
    expect(text).not.toContain("SECRET");
    const log = parseRpcLog(text);
    expect(log.map((l) => `${l.dir}:${l.type}`)).toEqual([
      "out:abort",
      "in:message_start",
      "in:tool_execution_start",
      "in:tool_execution_end",
      "in:tool_execution_start",
      "in:unparsable",
      "exit:exit",
    ]);
    expect(log[2]).toMatchObject({ toolCallId: "c1", toolName: "read", ts_mono: 5 });
    expect(completedToolCalls(log)).toEqual({
      completed: [{ toolCallId: "c1", toolName: "read", isError: false }],
      interrupted: ["c2"],
    });
    expect(await b.prompt("late")).toEqual({ ok: false, error: "child exited" });
  });

  it("ChildSignals keeps open_tools by toolCallId, exempts role tools and sums usage", () => {
    const clock = new FakeClock();
    const s = new ChildSignals(clock, new Set(["report"]));
    s.apply({ type: "tool_start", toolCallId: "a", toolName: "bash" });
    clock.advance(10);
    s.apply({ type: "tool_start", toolCallId: "b", toolName: "bash" });
    s.apply({ type: "tool_start", toolCallId: "r", toolName: "report" });
    s.apply({ type: "tool_end", toolCallId: "a", isError: false });
    expect([...s.openTools.keys()]).toEqual(["b"]);
    expect(s.oldestOpenTool()).toEqual({ toolCallId: "b", name: "bash", startedAt: 10 });
    s.apply({ type: "span_start", span: "retry" });
    expect(s.openSpan).toEqual({ kind: "retry", startedAt: 10 });
    const u = { input_tokens: 1, output_tokens: 2, cache_tokens: 3, cost_micros: 4 };
    s.apply({ type: "turn_end", usage: u });
    s.apply({ type: "turn_end", usage: u });
    expect([s.turns, s.usage]).toEqual([2, { input_tokens: 2, output_tokens: 4, cache_tokens: 6, cost_micros: 8 }]);
    clock.advance(5);
    s.apply({ type: "agent_settled", aborted: true });
    expect([s.openTools.size, s.openSpan, s.lastEventAt]).toEqual([0, null, 15]);
  });
});

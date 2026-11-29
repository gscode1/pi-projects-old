// T1: the child end of the agent channel over an in-memory stream pair (04 §2 framing, 03 §3.1 EOF rule).

import { duplexPair } from "node:stream";
import { encodeFrame, type Frame, FrameDecoder } from "@pp/protocol";
import { describe, expect, it } from "vitest";
import { type EofReason, PackageChannel } from "../src/channel.ts";

function setup() {
  const [childEnd, parentEnd] = duplexPair();
  const eofs: EofReason[] = [];
  const ch = new PackageChannel(childEnd, (r) => eofs.push(r));
  const got: Frame[] = [];
  const dec = new FrameDecoder();
  parentEnd.on("data", (b: Buffer) => got.push(...dec.push(b)));
  const send = (f: Frame) => parentEnd.write(encodeFrame(f));
  const until = async (pred: () => boolean) => {
    for (let i = 0; i < 200 && !pred(); i++) await new Promise((r) => setImmediate(r));
    expect(pred()).toBe(true);
  };
  return { ch, parentEnd, eofs, got, send, until };
}

describe("PackageChannel", () => {
  it("sends events with monotonic ids and matches responses to requests", async () => {
    const { ch, got, send, until } = setup();
    ch.event("hello", { a: 1 });
    const res = ch.request("memory_get", { tool_call_id: "c1", args: {} }, 1000);
    await until(() => got.length === 2);
    expect(got[0]).toEqual({ v: 1, id: 1, t: "evt", m: "hello", p: { a: 1 } });
    expect(got[1]).toMatchObject({ v: 1, id: 2, t: "req", m: "memory_get" });
    send({ v: 1, id: 2, t: "res", ok: true, r: { value: "x" } });
    expect(await res).toEqual({ ok: true, r: { value: "x" } });
  });

  it("resolves E_UNAVAILABLE when projectd does not answer in time", async () => {
    const { ch } = setup();
    const res = await ch.request("files_list", {}, 20);
    expect(res).toMatchObject({ ok: false, e: { code: "E_UNAVAILABLE", retryable: true } });
  });

  it("on EOF fails in-flight requests, then runs the EOF listeners, newest first and the exit last", async () => {
    const { ch, parentEnd, eofs, until } = setup();
    const order: string[] = [];
    ch.onEof(() => order.push("shells"));
    const res = ch.request("report", {}, 10_000);
    parentEnd.end();
    expect(await res).toMatchObject({ ok: false, e: { code: "E_UNAVAILABLE" } });
    await until(() => eofs.length === 1);
    expect(eofs).toEqual(["eof"]);
    expect(order).toEqual(["shells"]);
    expect(ch.isClosed).toBe(true);
    expect(await ch.request("report", {}, 10_000)).toMatchObject({ ok: false, e: { code: "E_UNAVAILABLE" } });
  });

  it("closes on an invalid frame (04 §2)", async () => {
    const { parentEnd, eofs, until } = setup();
    const bad = Buffer.alloc(8);
    bad.writeUInt32BE(4, 0);
    bad.write("{{{{", 4);
    parentEnd.write(bad);
    await until(() => eofs.length === 1);
    expect(eofs).toEqual(["frame_error"]);
  });

  it("answers a projectd request with E_UNKNOWN_METHOD and ignores unknown events", async () => {
    const { ch, got, send, until } = setup();
    const seen: unknown[] = [];
    ch.on("run_start", (p) => seen.push(p));
    send({ v: 1, id: 7, t: "req", m: "nope" });
    send({ v: 1, id: 8, t: "evt", m: "future_thing", p: {} });
    send({ v: 1, id: 9, t: "evt", m: "run_start", p: { run_gen: 1, delivered: [] } });
    await until(() => got.length === 1 && seen.length === 1);
    expect(got[0]).toMatchObject({ id: 7, t: "res", ok: false, e: { code: "E_UNKNOWN_METHOD" } });
    expect(ch.ignored).toEqual(["future_thing"]);
  });
});

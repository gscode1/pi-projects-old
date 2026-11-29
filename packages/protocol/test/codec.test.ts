import { describe, expect, it } from "vitest";
import { encodeFrame, type Frame, FrameDecoder, FrameError, MAX_FRAME_BYTES, parseFrame } from "../src/codec.ts";

const header = (n: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, false);
  return b;
};
const raw = (body: string | Uint8Array) => {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  const out = new Uint8Array(4 + bytes.byteLength);
  out.set(header(bytes.byteLength));
  out.set(bytes, 4);
  return out;
};
const reason = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof FrameError) return e.reason;
    throw e;
  }
  return "no error";
};

describe("framing codec (04 §2)", () => {
  const frames: Frame[] = [
    {
      v: 1,
      id: 1,
      t: "evt",
      m: "hello",
      p: { proto: "1.0", pkg_version: "0.0.0", pi_version: "1.7.0", build: "test" },
    },
    { v: 1, id: 2, t: "req", m: "reply", p: { tool_call_id: "c1", args: { text: "ünïcødé ✓" } } },
    { v: 1, id: 2, t: "res", ok: true, r: { message_id: "01J" } },
    { v: 1, id: 3, t: "res", ok: false, e: { code: "E_STATE", message: "nope", retryable: false } },
    { v: 1, id: 0xffff_ffff, t: "evt", m: "log" },
  ];

  it("round-trips frames, whole and byte by byte", () => {
    const wire = frames.map(encodeFrame);
    const whole = new FrameDecoder();
    const all = new Uint8Array(wire.reduce((n, w) => n + w.byteLength, 0));
    let off = 0;
    for (const w of wire) {
      all.set(w, off);
      off += w.byteLength;
    }
    expect(whole.push(all)).toEqual(frames);

    const bytewise = new FrameDecoder();
    const got: Frame[] = [];
    for (const byte of all) got.push(...bytewise.push(Uint8Array.of(byte)));
    expect(got).toEqual(frames);
    expect(bytewise.pending).toBe(0);
  });

  it("writes a 4-byte big-endian length", () => {
    const w = encodeFrame({ v: 1, id: 7, t: "evt", m: "x" });
    expect(new DataView(w.buffer).getUint32(0, false)).toBe(w.byteLength - 4);
  });

  it("accepts a body of exactly 1 MiB and rejects 1 MiB + 1 on both sides", () => {
    const skeleton = JSON.stringify({ v: 1, id: 1, t: "evt", m: "log", p: { s: "" } });
    const fill = "a".repeat(MAX_FRAME_BYTES - skeleton.length);
    const max: Frame = { v: 1, id: 1, t: "evt", m: "log", p: { s: fill } };
    expect(new FrameDecoder().push(encodeFrame(max))).toEqual([max]);
    const over: Frame = { v: 1, id: 1, t: "evt", m: "log", p: { s: `${fill}a` } };
    expect(reason(() => encodeFrame(over))).toBe("oversize");
  });

  it("rejects an oversize length from the header alone, before the body arrives", () => {
    expect(reason(() => new FrameDecoder().push(header(MAX_FRAME_BYTES + 1)))).toBe("oversize");
  });

  it("rejects a zero-length frame", () => {
    expect(reason(() => new FrameDecoder().push(header(0)))).toBe("empty");
  });

  it("rejects invalid JSON and invalid UTF-8", () => {
    expect(reason(() => new FrameDecoder().push(raw("{not json")))).toBe("invalid_json");
    expect(reason(() => new FrameDecoder().push(raw(Uint8Array.of(0x7b, 0xff, 0x7d))))).toBe("invalid_json");
  });

  it("closes for good after the first error (no resync)", () => {
    const d = new FrameDecoder();
    expect(reason(() => d.push(raw("[]")))).toBe("invalid_body");
    expect(reason(() => d.push(encodeFrame({ v: 1, id: 1, t: "evt", m: "x" })))).toBe("invalid_body");
  });

  it("rejects another protocol major and malformed bodies", () => {
    expect(reason(() => parseFrame({ v: 2, id: 1, t: "evt", m: "x" }))).toBe("version");
    expect(reason(() => parseFrame({ v: 1, id: -1, t: "evt", m: "x" }))).toBe("invalid_body");
    expect(reason(() => parseFrame({ v: 1, id: 1.5, t: "evt", m: "x" }))).toBe("invalid_body");
    expect(reason(() => parseFrame({ v: 1, id: 1, t: "req" }))).toBe("invalid_body");
    expect(reason(() => parseFrame({ v: 1, id: 1, t: "evt", m: "x", p: [] }))).toBe("invalid_body");
    expect(reason(() => parseFrame({ v: 1, id: 1, t: "res" }))).toBe("invalid_body");
    expect(reason(() => parseFrame({ v: 1, id: 1, t: "res", ok: false, e: { code: "E_NOPE" } }))).toBe("invalid_body");
    expect(reason(() => parseFrame({ v: 1, id: 1, t: "ping" }))).toBe("invalid_body");
  });
});

// Agent-channel and operator-socket framing (04 §2, 03 §3.2): 4-byte big-endian length n, 1 ≤ n ≤ 1 MiB, then n
// bytes of UTF-8 JSON. Transport-independent on purpose: it works on bytes, so it has no Node-only dependency.

import { type ErrorBody, isErrorCode } from "./errors.ts";

export const PROTOCOL_MAJOR = 1;
export const PROTOCOL_VERSION = "1.0";
export const MAX_FRAME_BYTES = 1024 * 1024;
const HEADER_BYTES = 4;
const U32_MAX = 0xffff_ffff;

export type FrameErrorReason = "oversize" | "empty" | "invalid_json" | "invalid_body" | "version";

/** Any of these means the receiver closes the stream (04 §2); projectd then kills the child (03 §3.1). */
export class FrameError extends Error {
  readonly reason: FrameErrorReason;
  constructor(reason: FrameErrorReason, message: string) {
    super(message);
    this.name = "FrameError";
    this.reason = reason;
  }
}

export type Payload = Record<string, unknown>;
export interface ReqFrame {
  v: 1;
  id: number;
  t: "req";
  m: string;
  p?: Payload;
}
export interface EvtFrame {
  v: 1;
  id: number;
  t: "evt";
  m: string;
  p?: Payload;
}
export interface ResOkFrame {
  v: 1;
  id: number;
  t: "res";
  ok: true;
  r: unknown;
}
export interface ResErrFrame {
  v: 1;
  id: number;
  t: "res";
  ok: false;
  e: ErrorBody;
}
export type Frame = ReqFrame | EvtFrame | ResOkFrame | ResErrFrame;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

/** Encodes one frame. Throws `FrameError("oversize")` rather than emit a frame the peer must reject. */
export function encodeFrame(frame: Frame): Uint8Array {
  const body = encoder.encode(JSON.stringify(frame));
  if (body.byteLength > MAX_FRAME_BYTES) {
    throw new FrameError("oversize", `frame body is ${body.byteLength} bytes, limit ${MAX_FRAME_BYTES}`);
  }
  const out = new Uint8Array(HEADER_BYTES + body.byteLength);
  new DataView(out.buffer).setUint32(0, body.byteLength, false);
  out.set(body, HEADER_BYTES);
  return out;
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** Validates the frame body shape of 04 §2. A `v` other than the major is a `version` error (close). */
export function parseFrame(value: unknown): Frame {
  if (!isObject(value)) throw new FrameError("invalid_body", "frame body is not a JSON object");
  if (value["v"] !== PROTOCOL_MAJOR)
    throw new FrameError("version", `unsupported protocol major ${String(value["v"])}`);
  const id = value["id"];
  if (typeof id !== "number" || !Number.isInteger(id) || id < 0 || id > U32_MAX) {
    throw new FrameError("invalid_body", "id must be a u32");
  }
  const t = value["t"];
  if (t === "req" || t === "evt") {
    const m = value["m"];
    if (typeof m !== "string" || m.length === 0) throw new FrameError("invalid_body", `${t} frame needs a method`);
    const p = value["p"];
    if (p !== undefined && !isObject(p)) throw new FrameError("invalid_body", "p must be an object");
    return p === undefined ? { v: 1, id, t, m } : { v: 1, id, t, m, p };
  }
  if (t === "res") {
    if (value["ok"] === true) return { v: 1, id, t, ok: true, r: value["r"] };
    if (value["ok"] === false) {
      const e = value["e"];
      if (
        !isObject(e) ||
        typeof e["code"] !== "string" ||
        !isErrorCode(e["code"]) ||
        typeof e["message"] !== "string" ||
        typeof e["retryable"] !== "boolean"
      ) {
        throw new FrameError("invalid_body", "res error needs {code, message, retryable}");
      }
      const err: ErrorBody = { code: e["code"], message: e["message"], retryable: e["retryable"] };
      if (isObject(e["details"])) err.details = e["details"];
      return { v: 1, id, t, ok: false, e: err };
    }
    throw new FrameError("invalid_body", "res frame needs ok: boolean");
  }
  throw new FrameError("invalid_body", `unknown frame type ${String(t)}`);
}

/**
 * Incremental decoder for one stream. The first error closes it for good: the stream is not resynchronised, the
 * caller closes the transport (04 §2).
 */
export class FrameDecoder {
  private buf = new Uint8Array(0);
  private closed: FrameError | undefined;

  push(chunk: Uint8Array): Frame[] {
    if (this.closed) throw this.closed;
    try {
      return this.drain(chunk);
    } catch (err) {
      if (err instanceof FrameError) this.closed = err;
      throw err;
    }
  }

  /** Bytes received but not yet a whole frame; a non-zero value at EOF is a truncated frame. */
  get pending(): number {
    return this.buf.byteLength;
  }

  private drain(chunk: Uint8Array): Frame[] {
    const merged = new Uint8Array(this.buf.byteLength + chunk.byteLength);
    merged.set(this.buf, 0);
    merged.set(chunk, this.buf.byteLength);
    const frames: Frame[] = [];
    let off = 0;
    while (merged.byteLength - off >= HEADER_BYTES) {
      const n = new DataView(merged.buffer, merged.byteOffset + off, HEADER_BYTES).getUint32(0, false);
      // Checked on the header alone, so an oversize frame is refused before its body is buffered.
      if (n === 0) throw new FrameError("empty", "zero-length frame");
      if (n > MAX_FRAME_BYTES) throw new FrameError("oversize", `frame length ${n} exceeds ${MAX_FRAME_BYTES}`);
      if (merged.byteLength - off - HEADER_BYTES < n) break;
      const body = merged.subarray(off + HEADER_BYTES, off + HEADER_BYTES + n);
      off += HEADER_BYTES + n;
      let json: unknown;
      try {
        json = JSON.parse(decoder.decode(body));
      } catch {
        throw new FrameError("invalid_json", "frame body is not valid UTF-8 JSON");
      }
      frames.push(parseFrame(json));
    }
    this.buf = merged.slice(off);
    return frames;
  }
}

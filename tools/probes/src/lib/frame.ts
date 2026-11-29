// Agent-channel framing (03 §3.2, 04 §2): 4-byte big-endian length n (1 ≤ n ≤ 1 MiB) + n bytes UTF-8 JSON.
// Shared by the harness (projectd side) and ext/probe-pkg (child side); erasable TS only.

export const MAX_FRAME = 1024 * 1024;

export function encodeFrame(body: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(body), "utf8");
  if (json.length < 1 || json.length > MAX_FRAME) throw new Error(`frame size ${json.length} out of range`);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(json.length, 0);
  return Buffer.concat([head, json]);
}

export class FrameDecoder {
  private buf: Buffer = Buffer.alloc(0);

  /** Returns decoded bodies; throws on an oversize frame or invalid JSON (the caller closes the stream). */
  push(chunk: Buffer): unknown[] {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    const out: unknown[] = [];
    while (this.buf.length >= 4) {
      const n = this.buf.readUInt32BE(0);
      if (n < 1 || n > MAX_FRAME) throw new Error(`frame size ${n} out of range`);
      if (this.buf.length < 4 + n) break;
      const body = this.buf.subarray(4, 4 + n).toString("utf8");
      this.buf = this.buf.subarray(4 + n);
      out.push(JSON.parse(body));
    }
    return out;
  }
}

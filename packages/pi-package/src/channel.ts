// The child end of the agent channel (03 §3, 04 §2). The local transport is the inherited socketpair on fd 3, but this
// class only sees a byte stream (D24), so T1 drives it over an in-memory pair.

import type { Duplex } from "node:stream";
import {
  type ErrorBody,
  errorBody,
  type Frame,
  FrameDecoder,
  FrameError,
  encodeFrame,
  type Payload,
  PROTOCOL_MAJOR,
} from "@pp/protocol";

export type EofReason = "eof" | "error" | "frame_error";
export type EofListener = (reason: EofReason) => void;
export type EventHandler = (p: Payload) => void;

export type RequestResult = { ok: true; r: unknown } | { ok: false; e: ErrorBody };

interface Pending {
  resolve: (res: RequestResult) => void;
  timer: NodeJS.Timeout;
}

export class PackageChannel {
  private readonly stream: Duplex;
  private readonly decoder = new FrameDecoder();
  private readonly pending = new Map<number, Pending>();
  private readonly handlers = new Map<string, EventHandler>();
  private readonly eofListeners: EofListener[] = [];
  private nextId = 1;
  private closed: EofReason | undefined;
  /** Unknown `evt` names (04 §2: minor versions are additive, so they are ignored with a log line). */
  readonly ignored: string[] = [];

  /**
   * Installs the EOF/error handling at once, before any frame is sent (03 §2 step 1, D60): a projectd that dies
   * during the handshake still takes the child down.
   */
  constructor(stream: Duplex, onEof: EofListener) {
    this.stream = stream;
    this.eofListeners.push(onEof);
    stream.on("data", (chunk: Buffer) => this.onData(chunk));
    stream.on("end", () => this.close("eof"));
    stream.on("close", () => this.close("eof"));
    stream.on("error", () => this.close("error"));
  }

  get isClosed(): boolean {
    return this.closed !== undefined;
  }

  /**
   * Runs before the listener given to the constructor, which exits the process: shell groups are killed first
   * (M3-4 registers that here, 03 §2.1 step 4).
   */
  onEof(listener: EofListener): void {
    this.eofListeners.unshift(listener);
  }

  /** One handler per projectd → child `evt` name (`welcome`, `run_start`). */
  on(m: string, handler: EventHandler): void {
    this.handlers.set(m, handler);
  }

  event(m: string, p: Payload): void {
    this.write({ v: PROTOCOL_MAJOR, id: this.takeId(), t: "evt", m, p });
  }

  /**
   * Sends a `req` and resolves with projectd's `res`. No answer within `timeoutMs`, or EOF first, resolves
   * `E_UNAVAILABLE` (04 §2: retryable; operation identity makes the retry safe).
   */
  request(m: string, p: Payload, timeoutMs: number): Promise<RequestResult> {
    if (this.closed !== undefined) return Promise.resolve(unavailable("the supervisor channel is closed"));
    const id = this.takeId();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(unavailable(`projectd did not answer ${m} within ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, timer });
      this.write({ v: PROTOCOL_MAJOR, id, t: "req", m, p });
    });
  }

  private takeId(): number {
    const id = this.nextId;
    this.nextId = id === 0xffff_ffff ? 1 : id + 1;
    return id;
  }

  private write(frame: Frame): void {
    if (this.closed !== undefined) return;
    this.stream.write(encodeFrame(frame));
  }

  private onData(chunk: Buffer): void {
    let frames: Frame[];
    try {
      frames = this.decoder.push(chunk);
    } catch (err) {
      if (!(err instanceof FrameError)) throw err;
      // 04 §2: an invalid frame closes the stream; the child then exits like on EOF.
      this.close("frame_error");
      return;
    }
    for (const f of frames) this.dispatch(f);
  }

  private dispatch(f: Frame): void {
    if (f.t === "res") {
      const p = this.pending.get(f.id);
      if (p === undefined) return;
      this.pending.delete(f.id);
      clearTimeout(p.timer);
      p.resolve(f.ok ? { ok: true, r: f.r } : { ok: false, e: f.e });
      return;
    }
    if (f.t === "req") {
      // projectd sends no requests in protocol 1.x.
      this.write({
        v: PROTOCOL_MAJOR,
        id: f.id,
        t: "res",
        ok: false,
        e: errorBody("E_UNKNOWN_METHOD", `unknown method ${f.m}`),
      });
      return;
    }
    const h = this.handlers.get(f.m);
    if (h === undefined) this.ignored.push(f.m);
    else h(f.p ?? {});
  }

  /** Idempotent. In-flight requests fail with `E_UNAVAILABLE`, then the EOF listeners run in order. */
  close(reason: EofReason): void {
    if (this.closed !== undefined) return;
    this.closed = reason;
    for (const [id, p] of this.pending) {
      this.pending.delete(id);
      clearTimeout(p.timer);
      p.resolve(unavailable("supervisor unavailable"));
    }
    this.stream.destroy();
    for (const l of this.eofListeners) {
      try {
        l(reason);
      } catch {
        // A failing listener must not keep the next ones (and the exit) from running.
      }
    }
  }
}

function unavailable(message: string): RequestResult {
  return { ok: false, e: errorBody("E_UNAVAILABLE", message) };
}

// projectd's end of one child's agent stream (04 §2, 03 §3). It sees only the `Duplex` that `ChildHost.spawn`
// returned (D24): locally the parent end of the fd-3 socketpair (S15). Identity is the stream itself; the caller binds
// it to `(run_token, role, thread_id, thread_type)` at spawn and stamps `run_gen` on every request (01 §3.4).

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

export type ChannelCloseReason = "eof" | "error" | "frame_error" | "closed";

export interface ChannelClose {
  reason: ChannelCloseReason;
  detail?: string;
}

export interface ChildRequest {
  id: number;
  m: string;
  p: Payload;
}

export type RequestOutcome = { ok: true; r: unknown } | { ok: false; e: ErrorBody };
export type RequestHandler = (req: ChildRequest) => Promise<RequestOutcome> | RequestOutcome;
export type EventListener = (m: string, p: Payload) => void;

export class AgentChannel {
  private readonly stream: Duplex;
  private readonly decoder = new FrameDecoder();
  private readonly listeners = new Set<EventListener>();
  private handler: RequestHandler | undefined;
  private nextId = 1;
  private closeInfo: ChannelClose | undefined;
  private resolveClosed!: (c: ChannelClose) => void;
  /** Resolves once, on EOF, a stream error, an invalid frame or `close()`. Then the caller kills (03 §3.1). */
  readonly closed: Promise<ChannelClose>;

  constructor(stream: Duplex) {
    this.stream = stream;
    this.closed = new Promise((r) => (this.resolveClosed = r));
    stream.on("data", (chunk: Buffer) => this.onData(chunk));
    stream.on("end", () => this.finish({ reason: "eof" }));
    stream.on("close", () => this.finish({ reason: "eof" }));
    stream.on("error", (err: Error) => this.finish({ reason: "error", detail: err.message }));
  }

  get isClosed(): boolean {
    return this.closeInfo !== undefined;
  }

  /** Every child → projectd `evt` (`hello`, `ready`, `shell_exit`, `run_label`, `log`, …). Returns unsubscribe. */
  onEvent(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Role-tool and `shell_start` requests. Without a handler every request gets `E_UNKNOWN_METHOD`. */
  setRequestHandler(handler: RequestHandler | undefined): void {
    this.handler = handler;
  }

  /**
   * Resolves when the frame has been handed to the transport (the write callback), so a caller can order it before a
   * write on another stream: `run_start` before the stdin prompt (01 §4). Rejects when the channel is closed.
   */
  sendEvent(m: string, p: Payload): Promise<void> {
    return this.write({ v: PROTOCOL_MAJOR, id: this.takeId(), t: "evt", m, p });
  }

  close(detail?: string): void {
    this.finish(detail === undefined ? { reason: "closed" } : { reason: "closed", detail });
  }

  private takeId(): number {
    const id = this.nextId;
    this.nextId = id === 0xffff_ffff ? 1 : id + 1;
    return id;
  }

  private write(frame: Frame): Promise<void> {
    if (this.closeInfo !== undefined)
      return Promise.reject(new Error(`agent channel closed (${this.closeInfo.reason})`));
    const bytes = encodeFrame(frame);
    return new Promise((resolve, reject) => {
      this.stream.write(bytes, (err) => (err ? reject(err) : resolve()));
    });
  }

  private onData(chunk: Buffer): void {
    let frames: Frame[];
    try {
      frames = this.decoder.push(chunk);
    } catch (err) {
      if (!(err instanceof FrameError)) throw err;
      this.finish({ reason: "frame_error", detail: `${err.reason}: ${err.message}` });
      return;
    }
    for (const f of frames) {
      if (this.closeInfo !== undefined) return;
      if (f.t === "evt") for (const l of [...this.listeners]) l(f.m, f.p ?? {});
      else if (f.t === "req") void this.serve({ id: f.id, m: f.m, p: f.p ?? {} });
      // projectd sends no requests in protocol 1.x, so a `res` has nothing to match and is dropped.
    }
  }

  private async serve(req: ChildRequest): Promise<void> {
    let out: RequestOutcome;
    if (this.handler === undefined) {
      out = { ok: false, e: errorBody("E_UNKNOWN_METHOD", `unknown method ${req.m}`) };
    } else {
      try {
        out = await this.handler(req);
      } catch (err) {
        out = { ok: false, e: errorBody("E_INTERNAL", err instanceof Error ? err.message : String(err)) };
      }
    }
    const frame: Frame = out.ok
      ? { v: PROTOCOL_MAJOR, id: req.id, t: "res", ok: true, r: out.r }
      : { v: PROTOCOL_MAJOR, id: req.id, t: "res", ok: false, e: out.e };
    // A request whose child has gone gets no answer; the in-flight tool fails with E_UNAVAILABLE child-side.
    await this.write(frame).catch(() => undefined);
  }

  private finish(c: ChannelClose): void {
    if (this.closeInfo !== undefined) return;
    this.closeInfo = c;
    this.stream.destroy();
    this.resolveClosed(c);
  }
}

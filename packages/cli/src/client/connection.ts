// `pp/client` (04 §3, §8.4): one operator-socket connection. `pp` and the eval harness both use it, headless or not
// (R-E8). `connect` sends `hello` with this process's pid, so projectd can run the ancestry check (03 §3.3).

import { connect as netConnect, type Socket } from "node:net";
import {
  encodeFrame,
  type ErrorBody,
  type Frame,
  FrameDecoder,
  FrameError,
  type OpMethodName,
  type OpMethods,
  type Payload,
  PpError,
  PROTOCOL_MAJOR,
  PROTOCOL_VERSION,
  type SocketHelloResult,
} from "@pp/protocol";

export interface ConnectOptions {
  socketPath: string;
  /** `pp/<version>`; the harness names itself. */
  client?: string;
  /** Defaults to this process's pid. Only tests send another one. */
  pid?: number;
  /** For connect + `hello` together (default 10 s, the `pp` "did not start in 10 s" budget, 04 §5). */
  timeoutMs?: number;
}

export interface CallOptions {
  /** Per call; a long poll needs more than its `wait_ms`. Default: none. */
  timeoutMs?: number;
  /** Streaming `evt` frames tagged with this request (`attach.open`, `logs.tail`, ...). */
  onEvent?: (m: string, p: Payload) => void;
}

interface Pending {
  resolve: (r: unknown) => void;
  reject: (e: PpError) => void;
  onEvent: ((m: string, p: Payload) => void) | undefined;
  timer: NodeJS.Timeout | undefined;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

const fromBody = (e: ErrorBody): PpError => new PpError(e.code, e.message, e.details);

export class OperatorClient {
  readonly hello: SocketHelloResult;
  private readonly conn: Connection;

  private constructor(conn: Connection, hello: SocketHelloResult) {
    this.conn = conn;
    this.hello = hello;
  }

  /**
   * Connects and runs `hello`. Rejects with `E_UNAVAILABLE` when nothing listens (the caller may start projectd),
   * `E_TIMEOUT`, `E_PROTO` on a major mismatch, or `E_ANCESTRY` for a pid that is not on projectd's host.
   */
  static async connect(opts: ConnectOptions): Promise<OperatorClient> {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const conn = await Connection.open(opts.socketPath, timeoutMs);
    try {
      const hello = (await conn.call(
        "hello",
        { proto: PROTOCOL_VERSION, client: opts.client ?? "pp/client", pid: opts.pid ?? process.pid },
        { timeoutMs },
      )) as SocketHelloResult;
      return new OperatorClient(conn, hello);
    } catch (e) {
      conn.close();
      throw e;
    }
  }

  /** A typed call of the methods `@pp/protocol` declares (`OpMethods`). */
  call<M extends OpMethodName>(
    method: M,
    params: OpMethods[M]["params"],
    opts?: CallOptions,
  ): Promise<OpMethods[M]["result"]> {
    return this.conn.call(method, params as Payload, opts) as Promise<OpMethods[M]["result"]>;
  }

  /** Any method, for those added after this client was typed; the result is unchecked. */
  request(method: string, params: Payload = {}, opts?: CallOptions): Promise<unknown> {
    return this.conn.call(method, params, opts);
  }

  close(): void {
    this.conn.close();
  }

  /** Resolves when the connection is gone (projectd stopped, or `close()`). */
  get closed(): Promise<void> {
    return this.conn.closed;
  }
}

class Connection {
  private readonly socket: Socket;
  private readonly decoder = new FrameDecoder();
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private gone: PpError | undefined;
  readonly closed: Promise<void>;

  private constructor(socket: Socket) {
    this.socket = socket;
    this.closed = new Promise((resolve) => socket.once("close", () => resolve()));
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("error", () => undefined);
    socket.on("close", () => this.fail(new PpError("E_UNAVAILABLE", "projectd closed the operator socket")));
  }

  static open(path: string, timeoutMs: number): Promise<Connection> {
    return new Promise((resolve, reject) => {
      const socket = netConnect(path);
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new PpError("E_TIMEOUT", `no connection to ${path} within ${timeoutMs} ms`));
      }, timeoutMs);
      socket.once("connect", () => {
        clearTimeout(timer);
        socket.removeAllListeners("error");
        resolve(new Connection(socket));
      });
      socket.once("error", (err: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        const code = err.code ?? "";
        // ENOENT / ECONNREFUSED: projectd is not running; EACCES: not our socket dir (03 §3.3).
        reject(new PpError("E_UNAVAILABLE", `cannot connect to ${path}: ${code || err.message}`, { errno: code }));
      });
    });
  }

  call(method: string, params: Payload, opts: CallOptions = {}): Promise<unknown> {
    if (this.gone !== undefined) return Promise.reject(this.gone);
    const id = this.takeId();
    return new Promise((resolve, reject) => {
      const p: Pending = { resolve, reject, onEvent: opts.onEvent, timer: undefined };
      if (opts.timeoutMs !== undefined) {
        p.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new PpError("E_TIMEOUT", `${method} got no answer within ${opts.timeoutMs} ms`));
        }, opts.timeoutMs);
      }
      this.pending.set(id, p);
      this.socket.write(encodeFrame({ v: PROTOCOL_MAJOR, id, t: "req", m: method, p: params }));
    });
  }

  close(): void {
    this.socket.destroy();
  }

  private takeId(): number {
    const id = this.nextId;
    this.nextId = id === 0xffff_ffff ? 1 : id + 1;
    return id;
  }

  private onData(chunk: Buffer): void {
    let frames: Frame[];
    try {
      frames = this.decoder.push(chunk);
    } catch (err) {
      if (!(err instanceof FrameError)) throw err;
      this.fail(new PpError("E_PROTO", `invalid frame from projectd: ${err.message}`));
      this.socket.destroy();
      return;
    }
    for (const f of frames) {
      if (f.t === "res") {
        const p = this.pending.get(f.id);
        if (p === undefined) continue;
        this.pending.delete(f.id);
        if (p.timer !== undefined) clearTimeout(p.timer);
        if (f.ok) p.resolve(f.r);
        else p.reject(fromBody(f.e));
      } else if (f.t === "evt") {
        const req = f.p?.["req"];
        if (typeof req === "number") this.pending.get(req)?.onEvent?.(f.m, f.p ?? {});
      }
    }
  }

  private fail(err: PpError): void {
    if (this.gone !== undefined) return;
    this.gone = err;
    for (const p of this.pending.values()) {
      if (p.timer !== undefined) clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }
}

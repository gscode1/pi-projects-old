// The operator socket (04 §3, 03 §3.3): the agent-channel framing over a Unix socket in a 0700 dir. The first request
// on a connection must be `hello`; it runs the ancestry check on the client's pid once and fixes the result for the
// connection. Requests may pipeline: each runs as soon as it arrives and answers with its own id.

import { type Server, type Socket } from "node:net";
import { unlinkSync } from "node:fs";
import {
  type ErrorBody,
  errorBody,
  encodeFrame,
  type Frame,
  FrameDecoder,
  FrameError,
  type Payload,
  PpError,
  PROTOCOL_MAJOR,
  PROTOCOL_VERSION,
  SocketHelloParams,
  type SocketHelloResult,
} from "@pp/protocol";
import { Value } from "typebox/value";
import type { Logger } from "../log/logger.ts";
import { safe } from "../log/logger.ts";
import type { ProcessTable } from "../os/proc.ts";
import { classifyStoreError, StoreWriteError } from "../store/txn.ts";
import { type AncestryResult, checkAncestry, type LiveChildren } from "./ancestry.ts";
import { listenOperatorSocket } from "./listen.ts";
import type { MethodContext, MethodDeps, MethodTable } from "./methods.ts";

export interface OperatorSocketOptions {
  socketPath: string;
  /** Dirs projectd creates and verifies (03 §3.3); see `ownedDirsFor`. */
  ownedDirs: readonly string[];
  deps: MethodDeps;
  methods: MethodTable;
  /** The `hello` result's fixed fields. */
  server: { root: string; pkgVersion: string; piVersion: string; build: "release" | "test" };
  procs: ProcessTable;
  /** Read on every `hello`; production passes `() => liveChildren(db)`. */
  liveChildren: () => LiveChildren;
  log?: Logger;
}

const major = (proto: string): number => Number.parseInt(proto.split(".")[0] ?? "", 10);

function toErrorBody(err: unknown): ErrorBody {
  if (err instanceof PpError) return err.toBody();
  if (err instanceof StoreWriteError || classifyStoreError(err) === "write_failed") {
    return errorBody("E_STORE", err instanceof Error ? err.message : String(err));
  }
  return errorBody("E_INTERNAL", err instanceof Error ? err.message : String(err));
}

export class OperatorSocket {
  readonly path: string;
  private readonly opts: OperatorSocketOptions;
  private readonly server: Server;
  private readonly conns = new Set<Connection>();
  private waiters: (() => void)[] = [];
  private closing = false;

  private constructor(opts: OperatorSocketOptions, server: Server) {
    this.opts = opts;
    this.path = opts.socketPath;
    this.server = server;
  }

  /** Startup step 11 (02 §4). Rejects with `OpSockSetupError` on any dir or socket check: fatal for projectd. */
  static async open(opts: OperatorSocketOptions): Promise<OperatorSocket> {
    // A connection could arrive before the constructor below has run; it waits in `early` until then.
    const holder: { self?: OperatorSocket; early: Socket[] } = { early: [] };
    const server = await listenOperatorSocket(opts.socketPath, opts.ownedDirs, (s) =>
      holder.self === undefined ? holder.early.push(s) : holder.self.accept(s),
    );
    const self = new OperatorSocket(opts, server);
    holder.self = self;
    for (const s of holder.early) self.accept(s);
    return self;
  }

  /** Wakes waiting `replies.pull` long polls; call after committing a `messages(dir='out')` row (and on each tick). */
  notifyOutbound(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const wake of w) wake();
  }

  get connections(): number {
    return this.conns.size;
  }

  /** Stops accepting, ends every connection (in-flight long polls return), removes the socket file. */
  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    const closed = new Promise<void>((r) => this.server.close(() => r()));
    for (const c of [...this.conns]) c.destroy();
    this.notifyOutbound();
    await closed;
    try {
      unlinkSync(this.path);
    } catch {
      // Already gone (node removes it on close on some platforms).
    }
  }

  private accept(socket: Socket): void {
    if (this.closing) {
      socket.destroy();
      return;
    }
    const conn = new Connection(socket, this.opts, () => this.outbound());
    this.conns.add(conn);
    socket.once("close", () => this.conns.delete(conn));
  }

  private outbound(): Promise<void> {
    return new Promise((r) => this.waiters.push(r));
  }
}

class Connection {
  private readonly socket: Socket;
  private readonly opts: OperatorSocketOptions;
  private readonly outbound: () => Promise<void>;
  private readonly decoder = new FrameDecoder();
  private readonly abort = new AbortController();
  private ancestry: AncestryResult | undefined;
  private nextEvtId = 1;

  constructor(socket: Socket, opts: OperatorSocketOptions, outbound: () => Promise<void>) {
    this.socket = socket;
    this.opts = opts;
    this.outbound = outbound;
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("error", () => this.destroy());
    socket.on("close", () => this.abort.abort());
  }

  destroy(): void {
    this.abort.abort();
    this.socket.destroy();
  }

  private get closed(): boolean {
    return this.abort.signal.aborted || this.socket.destroyed;
  }

  private onData(chunk: Buffer): void {
    let frames: Frame[];
    try {
      frames = this.decoder.push(chunk);
    } catch (err) {
      if (!(err instanceof FrameError)) throw err;
      this.opts.log?.warn("opsock.frame_error", { reason: safe(err.reason) });
      this.destroy();
      return;
    }
    for (const f of frames) {
      if (this.closed) return;
      // Clients send only requests in protocol 1.x; anything else is ignored.
      if (f.t === "req") this.onRequest(f.id, f.m, f.p ?? {});
    }
  }

  private onRequest(id: number, m: string, p: Payload): void {
    if (this.ancestry === undefined) {
      if (m !== "hello") {
        this.reply(id, { ok: false, e: errorBody("E_PROTO", "hello must be the first request") }, true);
        return;
      }
      this.hello(id, p);
      return;
    }
    if (m === "hello") {
      this.reply(id, { ok: false, e: errorBody("E_PROTO", "hello was already sent on this connection") });
      return;
    }
    void this.dispatch(id, m, p);
  }

  private hello(id: number, p: Payload): void {
    if (!Value.Check(SocketHelloParams, p)) {
      this.reply(id, { ok: false, e: errorBody("E_SCHEMA", "invalid hello params") }, true);
      return;
    }
    if (major(p.proto) !== PROTOCOL_MAJOR) {
      const msg = `client speaks ${p.proto}, projectd ${PROTOCOL_VERSION}: upgrade pp or restart projectd`;
      this.reply(id, { ok: false, e: errorBody("E_PROTO", msg) }, true);
      return;
    }
    let result: AncestryResult;
    try {
      result = checkAncestry(p.pid, this.opts.procs, this.opts.liveChildren());
    } catch (err) {
      this.reply(id, { ok: false, e: toErrorBody(err) }, true);
      return;
    }
    if (!result.ok) {
      this.opts.log?.info("opsock.ancestry", { pid: p.pid, reason: safe(result.reason) });
      if (result.reason === "no_such_pid") {
        // 04 §3: a pid that does not exist on this host is rejected outright (D41 deferred).
        this.reply(id, { ok: false, e: errorBody("E_ANCESTRY", `pid ${p.pid} does not exist on this host`) }, true);
        return;
      }
    }
    this.ancestry = result;
    const { deps, server, methods } = this.opts;
    const r: SocketHelloResult = {
      proto: PROTOCOL_VERSION,
      project_id: deps.projectId,
      root: server.root,
      pkg_version: server.pkgVersion,
      pi_version: server.piVersion,
      build: server.build,
      server_time: deps.clock.wallMs(),
      caps: [...methods.keys()].sort(),
    };
    this.reply(id, { ok: true, r });
  }

  private async dispatch(id: number, m: string, p: Payload): Promise<void> {
    const def = this.opts.methods.get(m);
    if (def === undefined) {
      this.reply(id, { ok: false, e: errorBody("E_UNKNOWN_METHOD", `unknown method ${m}`) });
      return;
    }
    if (!Value.Check(def.params, p)) {
      const first = Value.Errors(def.params, p)[0];
      const where = first === undefined ? "" : `: ${first.instancePath || "/"} ${first.message}`;
      this.reply(id, { ok: false, e: errorBody("E_SCHEMA", `invalid params for ${m}${where}`) });
      return;
    }
    if (def.gate === "ancestry" && this.ancestry?.ok !== true) {
      const why = this.ancestry?.ok === false ? this.ancestry.reason : "no hello";
      this.reply(id, {
        ok: false,
        e: errorBody("E_ANCESTRY", `${m} is refused to a process inside an agent child (${why})`),
      });
      return;
    }
    const ctx: MethodContext = {
      deps: this.opts.deps,
      signal: this.abort.signal,
      outbound: this.outbound,
      emit: (em, ep) => this.write({ v: PROTOCOL_MAJOR, id: this.takeEvtId(), t: "evt", m: em, p: { ...ep, req: id } }),
    };
    try {
      const r = await def.handle(ctx, p);
      this.reply(id, { ok: true, r: r ?? null });
    } catch (err) {
      const e = toErrorBody(err);
      if (e.code === "E_INTERNAL") this.opts.log?.error("opsock.handler_failed", { method: safe(m) }, err);
      this.reply(id, { ok: false, e });
    }
  }

  private takeEvtId(): number {
    const id = this.nextEvtId;
    this.nextEvtId = id === 0xffff_ffff ? 1 : id + 1;
    return id;
  }

  private reply(id: number, out: { ok: true; r: unknown } | { ok: false; e: ErrorBody }, thenClose = false): void {
    const frame: Frame = out.ok
      ? { v: PROTOCOL_MAJOR, id, t: "res", ok: true, r: out.r }
      : { v: PROTOCOL_MAJOR, id, t: "res", ok: false, e: out.e };
    this.write(frame);
    if (thenClose) {
      this.abort.abort();
      this.socket.end();
    }
  }

  private write(frame: Frame): void {
    if (this.socket.destroyed || !this.socket.writable) return;
    let bytes: Uint8Array;
    try {
      bytes = encodeFrame(frame);
    } catch (err) {
      if (!(err instanceof FrameError) || frame.t !== "res") throw err;
      // An oversize result becomes an error the client can act on (e.g. pull with a smaller limit).
      bytes = encodeFrame({
        v: PROTOCOL_MAJOR,
        id: frame.id,
        t: "res",
        ok: false,
        e: errorBody("E_TOO_LARGE", "result exceeds the 1 MiB frame limit"),
      });
    }
    this.socket.write(bytes);
  }
}

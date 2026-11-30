// `RpcBackend` (04 §4, P66): `ChildBackend` over one pi 1.7.0 child's JSONL RPC stream. It frames stdout strictly
// on LF (pi docs/rpc.md: never `readline`, which also splits on U+2028/U+2029), correlates command responses by id,
// maps session events to 01 §3.1 signals, keeps a stderr ring, and writes the RPC log `logs/rpc-<run>.jsonl`
// (04 §7.2). The RPC log is the source of truth for completed tool calls (ADR 0001 S9, 01 §3.5).
//
// No timers: a command settles on its response or when the child exits. Deadlines (`stop.clear_queue`,
// `stop.abort`) belong to the actor, which runs on the tick (01 §3.5); S1 showed `abort` can go unanswered.

import { closeSync, openSync, writeSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import type {
  BackendCommand,
  BackendEvent,
  BackendState,
  ChildBackend,
  CommandResult,
  ContextUsage,
  SessionStats,
  StreamingBehavior,
} from "../backend/types.ts";
import type { Clock } from "../clock/index.ts";
import type { SpawnResult } from "../host/types.ts";
import { outputText } from "../attach/output.ts";
import { type PiRecord, parseUsage, type RpcLogLine, summarize, toSignal } from "./events.ts";

/** The stderr ring: the last bytes of the child's stderr, for diagnosis of a failed launch (03 §1.6, S5 classes). */
export const STDERR_RING_BYTES = 64 * 1024;

export interface RpcBackendOptions {
  child: Pick<SpawnResult, "rpc" | "stderr" | "exited">;
  clock: Clock;
  /** `logs/rpc-<run>.jsonl`; omitted, nothing is written (T1). */
  rpcLog?: string;
  /** `logs/child-<run>.stderr`, capped at `log.child_max_bytes` (04 §7.2). */
  stderrLog?: { path: string; maxBytes: number };
  stderrRingBytes?: number;
}

type Response = { success: boolean; error?: string; data?: unknown };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** Splits a byte stream into LF-terminated records; a trailing CR is stripped. UTF-8 safe across chunks. */
export class JsonlSplitter {
  private readonly decoder = new StringDecoder("utf8");
  private buf = "";

  push(chunk: Buffer | string): string[] {
    this.buf += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    const out: string[] = [];
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      const l = line.endsWith("\r") ? line.slice(0, -1) : line;
      if (l !== "") out.push(l);
    }
    return out;
  }

  /** Bytes after the last LF (a record cut off by an exit). */
  rest(): string {
    return this.buf + this.decoder.end();
  }
}

/** Keeps the last `max` bytes written. */
export class ByteRing {
  private chunks: Buffer[] = [];
  private size = 0;
  constructor(private readonly max: number) {}

  push(b: Buffer): void {
    this.chunks.push(b);
    this.size += b.length;
    while (this.size > this.max && this.chunks.length > 0) {
      const head = this.chunks[0] as Buffer;
      const over = this.size - this.max;
      if (head.length <= over) {
        this.chunks.shift();
        this.size -= head.length;
      } else {
        this.chunks[0] = head.subarray(over);
        this.size -= over;
      }
    }
  }

  text(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

export class RpcBackend implements ChildBackend {
  /** Lines from pi's stdout that were not JSON objects with a `type` (a protocol error; never content in the log). */
  protocolErrors = 0;

  private readonly clock: Clock;
  private readonly child: RpcBackendOptions["child"];
  private readonly listeners = new Set<(e: BackendEvent) => void>();
  private readonly outputListeners = new Set<(text: string) => void>();
  private readonly pending = new Map<string, (r: Response) => void>();
  private readonly splitter = new JsonlSplitter();
  private readonly ring: ByteRing;
  private readonly logFd: number | undefined;
  private stderrFd: number | undefined;
  private stderrLeft: number;
  private seq = 0;
  private nextId = 1;
  private gone = false;

  constructor(o: RpcBackendOptions) {
    this.clock = o.clock;
    this.child = o.child;
    this.ring = new ByteRing(o.stderrRingBytes ?? STDERR_RING_BYTES);
    this.logFd = o.rpcLog === undefined ? undefined : openSync(o.rpcLog, "a", 0o600);
    this.stderrFd = o.stderrLog === undefined ? undefined : openSync(o.stderrLog.path, "a", 0o600);
    this.stderrLeft = o.stderrLog?.maxBytes ?? 0;

    o.child.rpc.on("data", (chunk: Buffer) => {
      for (const line of this.splitter.push(chunk)) this.onLine(line);
    });
    o.child.rpc.on("error", () => undefined);
    o.child.stderr.on("data", (chunk: Buffer) => this.onStderr(chunk));
    const ended = new Promise<void>((resolve) => {
      o.child.rpc.once("end", resolve);
      o.child.rpc.once("close", resolve);
    });
    void o.child.exited.then(async (info) => {
      // Records pi wrote before it died are still in the pipe: deliver them before `exit`. A grandchild that kept
      // stdout open must not hold the exit back, so wait at most one second for EOF.
      await Promise.race([ended, new Promise((r) => setTimeout(r, 1000).unref())]);
      this.onExit(info.code, info.signal);
    });
  }

  onEvent(listener: (event: BackendEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onOutput(listener: (text: string) => void): () => void {
    this.outputListeners.add(listener);
    return () => this.outputListeners.delete(listener);
  }

  /** The last `stderrRingBytes` of the child's stderr. */
  stderrTail(): string {
    return this.ring.text();
  }

  async prompt(text: string, opts?: { streamingBehavior?: StreamingBehavior }): Promise<CommandResult> {
    const cmd: Record<string, unknown> = { type: "prompt", message: text };
    if (opts?.streamingBehavior !== undefined) cmd["streamingBehavior"] = opts.streamingBehavior;
    return result(await this.send(cmd));
  }

  async steer(text: string): Promise<CommandResult> {
    return result(await this.send({ type: "steer", message: text }));
  }

  async abort(): Promise<CommandResult> {
    return result(await this.send({ type: "abort" }));
  }

  async clearQueue(): Promise<CommandResult> {
    const r = await this.send({ type: "clear_queue" });
    const out = result(r);
    if (!out.ok) return out;
    // S2: `data = {steering: string[], followUp: string[]}`, the text pi dropped.
    const d = isObj(r.data) ? r.data : {};
    const texts = [d["steering"], d["followUp"]].flatMap((v) =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [],
    );
    return texts.length === 0 ? out : { ok: true, cleared: texts };
  }

  async getState(): Promise<BackendState> {
    const r = await this.send({ type: "get_state" });
    if (!r.success) throw new Error(`get_state failed: ${r.error ?? "unknown"}`);
    const d = isObj(r.data) ? r.data : {};
    const m = isObj(d["model"]) ? d["model"] : undefined;
    return {
      model: m === undefined ? null : `${String(m["provider"])}/${String(m["id"])}`,
      isStreaming: d["isStreaming"] === true,
      sessionFile: typeof d["sessionFile"] === "string" ? d["sessionFile"] : null,
    };
  }

  async getSessionStats(): Promise<SessionStats> {
    const r = await this.send({ type: "get_session_stats" });
    if (!r.success) throw new Error(`get_session_stats failed: ${r.error ?? "unknown"}`);
    const d = isObj(r.data) ? r.data : {};
    const t = isObj(d["tokens"]) ? d["tokens"] : {};
    // Same shape as one turn's usage: `tokens` holds the counts, `cost` the session total in dollars.
    return parseUsage({ ...t, cost: { total: num(d["cost"]) } });
  }

  async getContextUsage(): Promise<ContextUsage | null> {
    const r = await this.send({ type: "get_session_stats" });
    if (!r.success) throw new Error(`get_session_stats failed: ${r.error ?? "unknown"}`);
    const d = isObj(r.data) ? r.data : {};
    const c = isObj(d["contextUsage"]) ? d["contextUsage"] : undefined;
    if (c === undefined) return null;
    const n = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
    return { tokens: n(c["tokens"]), window: n(c["contextWindow"]) ?? 0, percent: n(c["percent"]) };
  }

  async getCommands(): Promise<BackendCommand[]> {
    const r = await this.send({ type: "get_commands" });
    if (!r.success) throw new Error(`get_commands failed: ${r.error ?? "unknown"}`);
    const d = isObj(r.data) ? r.data : {};
    const list = Array.isArray(d["commands"]) ? (d["commands"] as unknown[]) : [];
    return list.filter(isObj).map((c) => ({ name: String(c["name"]), source: String(c["source"]) }));
  }

  closeStdin(): void {
    this.log({ dir: "out", type: "stdin_close" });
    this.child.rpc.end();
  }

  private send(cmd: Record<string, unknown>): Promise<Response> {
    if (this.gone) return Promise.resolve({ success: false, error: "child exited" });
    const id = `r${this.nextId++}`;
    const line = `${JSON.stringify({ id, ...cmd })}\n`;
    const answered = new Promise<Response>((resolve) => this.pending.set(id, resolve));
    this.log({ dir: "out", type: String(cmd["type"]), id, bytes: Buffer.byteLength(line) });
    this.child.rpc.write(line);
    return answered;
  }

  private onLine(line: string): void {
    let rec: PiRecord | undefined;
    try {
      const v: unknown = JSON.parse(line);
      if (isObj(v) && typeof v["type"] === "string") rec = v as PiRecord;
    } catch {
      rec = undefined;
    }
    if (rec === undefined) {
      this.protocolErrors++;
      this.log({ dir: "in", type: "unparsable", bytes: Buffer.byteLength(line) });
      return;
    }
    this.log({ dir: "in", ...summarize(rec), bytes: Buffer.byteLength(line) });
    if (rec.type === "response") {
      const id = rec["id"];
      const resolve = typeof id === "string" ? this.pending.get(id) : undefined;
      if (typeof id === "string" && resolve !== undefined) {
        this.pending.delete(id);
        const res: Response = { success: rec["success"] === true, data: rec["data"] };
        if (typeof rec["error"] === "string") res.error = rec["error"];
        resolve(res);
      } else {
        // A parse response (no id) or an unknown id means projectd sent something pi could not read: a bug.
        this.protocolErrors++;
      }
      return;
    }
    const signal = toSignal(rec);
    if (signal !== undefined) this.emit(signal);
    const text = this.outputListeners.size === 0 ? undefined : outputText(rec);
    if (text !== undefined) for (const l of [...this.outputListeners]) l(text);
  }

  private onStderr(chunk: Buffer): void {
    this.ring.push(chunk);
    if (this.stderrFd !== undefined && this.stderrLeft > 0) {
      const part = chunk.subarray(0, this.stderrLeft);
      writeSync(this.stderrFd, part);
      this.stderrLeft -= part.length;
    }
  }

  private onExit(code: number | null, signal: string | null): void {
    if (this.gone) return;
    for (const line of this.splitter.push("\n")) this.onLine(line);
    this.gone = true;
    for (const resolve of this.pending.values()) resolve({ success: false, error: "child exited" });
    this.pending.clear();
    this.log({ dir: "exit", type: "exit", code, signal });
    this.emit({ type: "exit", code, signal });
    if (this.logFd !== undefined) closeSync(this.logFd);
    if (this.stderrFd !== undefined) closeSync(this.stderrFd);
    this.stderrFd = undefined;
  }

  private emit(e: BackendEvent): void {
    for (const l of [...this.listeners]) l(e);
  }

  private log(fields: Omit<RpcLogLine, "seq" | "ts_mono" | "ts_wall">): void {
    if (this.logFd === undefined || (this.gone && fields.dir !== "exit")) return;
    const line: RpcLogLine = {
      seq: this.seq++,
      ts_mono: this.clock.monotonicMs(),
      ts_wall: this.clock.wallMs(),
      ...fields,
    };
    writeSync(this.logFd, `${JSON.stringify(line)}\n`);
  }
}

function result(r: Response): CommandResult {
  return r.success ? { ok: true } : { ok: false, error: r.error ?? "unknown error" };
}

// The supervisor (projectd) side of the agent channel for the probes: handshake (D60), role-tool requests,
// shell_start registration (D35) and an event log with monotonic timestamps.
import type net from "node:net";
import { encodeFrame, FrameDecoder } from "./frame.ts";

export type Frame = {
  v: 1;
  id: number;
  t: "req" | "res" | "evt";
  m?: string;
  p?: Record<string, unknown>;
  ok?: boolean;
  r?: unknown;
  e?: unknown;
};
export type ToolHandler = (
  args: Record<string, unknown>,
  frame: Frame,
) => { ok: true; r: unknown } | { ok: false; e: { code: string; message: string } };

export type AgentChannelOpts = {
  welcome: Record<string, unknown>;
  /** Delay before welcome is sent (S22); "never" sends none. */
  welcomeDelayMs?: number | "never";
  /** Shell registration: "ack" (default) or "stall" (never answer, S8c). */
  shellStart?: "ack" | "stall";
  tools?: Record<string, ToolHandler>;
};

export class AgentChannel {
  readonly log: { t: number; dir: "in" | "out"; f: Frame }[] = [];
  readonly shells: number[] = [];
  eofAt: number | undefined;
  welcomeAt: number | undefined;
  private nextId = 1;
  private readonly sock: net.Socket;
  private readonly opts: AgentChannelOpts;

  constructor(sock: net.Socket, opts: AgentChannelOpts) {
    this.sock = sock;
    this.opts = opts;
    const dec = new FrameDecoder();
    sock.on("data", (chunk: Buffer) => {
      for (const raw of dec.push(chunk)) this.onFrame(raw as Frame);
    });
    sock.on("end", () => (this.eofAt ??= performance.now()));
    sock.on("close", () => (this.eofAt ??= performance.now()));
    sock.on("error", () => {});
  }

  private send(f: Omit<Frame, "v" | "id"> & { id?: number }): void {
    const frame = { v: 1 as const, id: f.id ?? this.nextId++, ...f } as Frame;
    this.log.push({ t: performance.now(), dir: "out", f: frame });
    if (!this.sock.destroyed) this.sock.write(encodeFrame(frame));
  }

  evt(m: string, p: Record<string, unknown>): void {
    this.send({ t: "evt", m, p });
  }

  private onFrame(f: Frame): void {
    this.log.push({ t: performance.now(), dir: "in", f });
    if (f.t === "evt" && f.m === "hello") {
      const d = this.opts.welcomeDelayMs ?? 0;
      if (d === "never") return;
      setTimeout(() => {
        this.welcomeAt = performance.now();
        this.evt("welcome", this.opts.welcome);
      }, d);
      return;
    }
    if (f.t !== "req") return;
    if (f.m === "shell_start") {
      if ((this.opts.shellStart ?? "ack") === "stall") {
        this.shells.push(Number(f.p?.pgid));
        this.sock.pause(); // models a SIGSTOPped supervisor: nothing is read or answered
        return;
      }
      this.shells.push(Number(f.p?.pgid));
      this.send({ t: "res", id: f.id, ok: true, r: {} });
      return;
    }
    const h = this.opts.tools?.[f.m ?? ""];
    const res = h ? h((f.p?.args ?? {}) as Record<string, unknown>, f) : { ok: true as const, r: { accepted: true } };
    if (res.ok) this.send({ t: "res", id: f.id, ok: true, r: res.r });
    else this.send({ t: "res", id: f.id, ok: false, e: res.e });
  }

  frames(m: string): Frame[] {
    return this.log.filter((l) => l.dir === "in" && l.f.m === m).map((l) => l.f);
  }

  first(m: string): { t: number; f: Frame } | undefined {
    const l = this.log.find((x) => x.dir === "in" && x.f.m === m);
    return l ? { t: l.t, f: l.f } : undefined;
  }

  async waitFrame(m: string, timeoutMs: number, n = 1): Promise<Frame> {
    const end = performance.now() + timeoutMs;
    while (performance.now() < end) {
      const fs = this.frames(m);
      if (fs.length >= n) return fs[n - 1]!;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`timeout waiting for agent frame ${m}`);
  }

  destroy(): void {
    this.sock.destroy();
  }
}

import { Duplex, PassThrough } from "node:stream";
import type { Clock } from "../clock/index.ts";
import { noteShell, signalled } from "../host/outcomes.ts";
import type {
  ChildHost,
  ChildIdentity,
  ExitInfo,
  GroupSample,
  KillTreeResult,
  OrphanChild,
  ReapResult,
  ShellGroup,
  SignalOutcome,
  SignalTarget,
  SpawnResult,
  SpawnSpec,
} from "../host/types.ts";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ fake-child-host");

interface FakeProc {
  pid: number;
  pgid: number;
  start: number;
  alive: boolean;
  ignoresTerm: boolean;
  onExit?: (info: ExitInfo) => void;
}

/** The child's ends of a spawned fake: write `rpcOut`/`agentOut` to talk to projectd, read `rpcIn`/`agentIn`. */
export interface FakeChildEnds {
  spec: SpawnSpec;
  identity: ChildIdentity;
  /** What projectd wrote on the rpc stream (pi's stdin). */
  rpcIn: PassThrough;
  /** What the child sends on stdout. */
  rpcOut: PassThrough;
  agentIn: PassThrough;
  agentOut: PassThrough;
  stderr: PassThrough;
}

export type FakeSignalEntry = { mono: number; sig: "SIGTERM" | "SIGKILL"; target: number };

/**
 * T1 `ChildHost` (D24's second implementation): a simulated process table. Processes react to signals at once
 * (`ignoresTerm` survives SIGTERM), so `killTree`'s grace costs no time; `signals` records every delivered signal
 * (a positive target is a pid, a negative one a group) for D38 order and "0 kills of non-owned processes" (S17).
 */
export class FakeChildHost implements ChildHost {
  bootId = "fake-boot-1";
  readonly signals: FakeSignalEntry[] = [];
  /** Spawns fail with this error when set. */
  failSpawn: Error | undefined;

  private readonly clock: Clock;
  private readonly procs = new Map<number, FakeProc>();
  private readonly children = new Map<string, FakeChildEnds>();
  private nextPid = 1000;
  /** Scripted CPU time per pid for `sampleGroups` (ms); a pid not listed has used none. */
  private readonly cpu = new Map<number, number>();
  /** `sampleGroups` rejects while this is set (an unreadable process table). */
  failSample = false;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  async spawn(spec: SpawnSpec): Promise<SpawnResult> {
    if (this.failSpawn !== undefined) throw this.failSpawn;
    const leader = this.newProc(undefined);
    const identity: ChildIdentity = {
      pgid: leader.pid,
      leaderPid: leader.pid,
      leaderStart: leader.start,
      osBootId: this.bootId,
      containment: "pgid_only",
    };
    const ends: FakeChildEnds = {
      spec,
      identity,
      rpcIn: new PassThrough(),
      rpcOut: new PassThrough(),
      agentIn: new PassThrough(),
      agentOut: new PassThrough(),
      stderr: new PassThrough(),
    };
    this.children.set(spec.runId, ends);
    const exited = new Promise<ExitInfo>((res) => {
      leader.onExit = (info) => {
        ends.rpcOut.end();
        ends.agentOut.end();
        ends.stderr.end();
        res(info);
      };
    });
    return {
      identity,
      rpc: Duplex.from({ readable: ends.rpcOut, writable: ends.rpcIn }),
      agent: Duplex.from({ readable: ends.agentOut, writable: ends.agentIn }),
      stderr: ends.stderr,
      exited,
    };
  }

  /** The child side of a spawned run. */
  child(runId: string): FakeChildEnds {
    const c = this.children.get(runId);
    if (c === undefined) throw new Error(`no fake child ${runId}`);
    return c;
  }

  /** A shell group the child's bash override started (what `shell_start` reports). */
  addShell(opts: { ignoresTerm?: boolean; members?: number } = {}): ShellGroup {
    const leader = this.newProc(undefined);
    leader.ignoresTerm = opts.ignoresTerm ?? false;
    for (let i = 1; i < (opts.members ?? 1); i++) {
      const m = this.newProc(leader.pid);
      m.ignoresTerm = leader.ignoresTerm;
    }
    return { pgid: leader.pid, leaderPid: leader.pid, leaderStart: leader.start, osBootId: this.bootId };
  }

  /** The process ignores SIGTERM (pi stuck in a tool, a `trap '' TERM` shell). */
  ignoreTerm(pid: number): void {
    const p = this.procs.get(pid);
    if (p !== undefined) p.ignoresTerm = true;
  }

  /** The process `pid` exits on its own (e.g. a shell leader after `cmd &`); its group may live on. */
  exit(pid: number, info: ExitInfo = { code: 0, signal: null }): void {
    const p = this.procs.get(pid);
    if (p === undefined || !p.alive) return;
    p.alive = false;
    p.onExit?.(info);
  }

  /** A process not owned by any child, e.g. one that reused a pid (S17). `pid` defaults to a fresh one. */
  foreign(opts: { pid?: number; pgid?: number } = {}): number {
    const pid = opts.pid ?? this.nextPid++;
    const old = this.procs.get(pid);
    if (old?.alive === true) throw new Error(`pid ${pid} is in use`);
    this.procs.set(pid, {
      pid,
      pgid: opts.pgid ?? pid,
      start: this.clock.wallMs() + 1,
      alive: true,
      ignoresTerm: false,
    });
    return pid;
  }

  isProcessAlive(pid: number): boolean {
    return this.procs.get(pid)?.alive === true;
  }

  async signal(id: ChildIdentity, sig: "SIGTERM" | "SIGKILL", target: SignalTarget): Promise<SignalOutcome> {
    if (id.osBootId !== this.bootId) return "identity_mismatch";
    if (target.kind === "leader") {
      const p = this.procs.get(id.leaderPid);
      if (p === undefined || !p.alive) return "gone";
      if (p.start !== id.leaderStart) return "identity_mismatch";
      this.deliver(id.leaderPid, sig);
      return "sent";
    }
    if (target.kind === "group") return this.signalGroup(id.pgid, id.leaderPid, id.leaderStart, undefined, sig);
    const g = target.group;
    if (g.osBootId !== this.bootId) return "identity_mismatch";
    return this.signalGroup(g.pgid, g.leaderPid, g.leaderStart, g.lastSeenAt, sig);
  }

  /** Fake processes react at once, so the grace never has to elapse. */
  async killTree(id: ChildIdentity, shells: ShellGroup[]): Promise<KillTreeResult> {
    const outcomes = new Map<number, SignalOutcome>();
    await this.signal(id, "SIGTERM", { kind: "leader" });
    for (const g of shells) noteShell(outcomes, g, await this.signal(id, "SIGTERM", { kind: "shell", group: g }));
    const ours = () => shells.filter((g) => signalled(outcomes.get(g.pgid)));
    if (this.survivors(id, ours()).length > 0) {
      await this.signal(id, "SIGKILL", { kind: "group" });
      for (const g of ours()) noteShell(outcomes, g, await this.signal(id, "SIGKILL", { kind: "shell", group: g }));
    }
    return { shells: outcomes };
  }

  async reap(id: ChildIdentity, shells: ShellGroup[]): Promise<ReapResult> {
    const survivors = this.survivors(id, shells);
    const leaderGone = !this.isProcessAlive(id.leaderPid) || this.procs.get(id.leaderPid)?.start !== id.leaderStart;
    return leaderGone && survivors.length === 0 ? { confirmed: true, survivors: [] } : { confirmed: false, survivors };
  }

  async isAlive(id: ChildIdentity): Promise<boolean> {
    const p = this.procs.get(id.leaderPid);
    return id.osBootId === this.bootId && p?.alive === true && p.start === id.leaderStart;
  }

  /** The fake table reports a sid, so D70 (c) needs no recorded observations. */
  async pollGroup(g: ShellGroup): Promise<boolean> {
    return g.osBootId === this.bootId && [...this.procs.values()].some((p) => p.alive && p.pgid === g.pgid);
  }

  forgetObservations(): void {}

  /** Adds `ms` of CPU time to a simulated process (what a busy command would show in `sampleGroups`). */
  burn(pid: number, ms: number): void {
    this.cpu.set(pid, (this.cpu.get(pid) ?? 0) + ms);
  }

  /** A new member of an existing group (a command that forked), for the process-set signal. */
  fork(pgid: number): number {
    return this.newProc(pgid).pid;
  }

  async sampleGroups(pgids: readonly number[]): Promise<ReadonlyMap<number, GroupSample>> {
    if (this.failSample) throw new Error("fake process table unreadable");
    const out = new Map<number, GroupSample>();
    for (const pgid of pgids) {
      const members = this.members(pgid);
      if (members.length === 0) continue;
      out.set(pgid, {
        pids: members.map((p) => p.pid).sort((a, b) => a - b),
        cpuMs: members.reduce((n, p) => n + (this.cpu.get(p.pid) ?? 0), 0),
      });
    }
    return out;
  }

  async describeGroup(pid: number): Promise<ShellGroup | null> {
    const p = this.procs.get(pid);
    if (p === undefined || !p.alive || p.pgid !== pid) return null;
    return { pgid: pid, leaderPid: pid, leaderStart: p.start, osBootId: this.bootId };
  }

  async scanOrphans(): Promise<OrphanChild[]> {
    return [];
  }

  private signalGroup(
    pgid: number,
    leaderPid: number,
    leaderStart: number,
    lastSeenAt: number | undefined,
    sig: "SIGTERM" | "SIGKILL",
  ): SignalOutcome {
    const members = this.members(pgid);
    if (members.length === 0) return "gone";
    const leader = this.procs.get(leaderPid);
    const leaderOk = leader?.alive === true && leader.start === leaderStart;
    if (!leaderOk) {
      if (leader?.alive === true) return "identity_mismatch";
      // A leaderless group: D70 (a) is the caller's `lastSeenAt`, (d) a member at least as old as it.
      if (lastSeenAt === undefined) return "unverifiable";
      if (!members.some((p) => p.start <= lastSeenAt)) return "identity_mismatch";
    }
    this.deliver(-pgid, sig);
    return "sent";
  }

  private deliver(target: number, sig: "SIGTERM" | "SIGKILL"): void {
    this.signals.push({ mono: this.clock.monotonicMs(), sig, target });
    const victims = target > 0 ? [this.procs.get(target)].filter((p) => p?.alive === true) : this.members(-target);
    for (const p of victims) {
      if (p === undefined || (sig === "SIGTERM" && p.ignoresTerm)) continue;
      p.alive = false;
      p.onExit?.({ code: null, signal: sig });
    }
  }

  private members(pgid: number): FakeProc[] {
    return [...this.procs.values()].filter((p) => p.alive && p.pgid === pgid);
  }

  private survivors(id: ChildIdentity, shells: readonly ShellGroup[]): number[] {
    return [id.pgid, ...shells.map((g) => g.pgid)].filter((g) => this.members(g).length > 0);
  }

  private newProc(pgid: number | undefined): FakeProc {
    const pid = this.nextPid++;
    const p: FakeProc = {
      pid,
      pgid: pgid ?? pid,
      start: this.clock.wallMs(),
      alive: true,
      ignoresTerm: false,
    };
    this.procs.set(pid, p);
    return p;
  }
}

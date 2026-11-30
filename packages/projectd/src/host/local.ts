// `LocalChildHost` (03 §1.1, §4.0-§4.4; D6, D38, D70): spawns pi as projectd's direct child in its own process group
// and session, and signals only after the identity check of 03 §4.1.

import { spawn } from "node:child_process";
import { resolve as resolvePath, sep } from "node:path";
import { Duplex, type Readable, type Writable } from "node:stream";
import type { Clock } from "../clock/index.ts";
import {
  commandOf,
  osBootId,
  piAgentDirOf,
  type ProcEntry,
  type GroupSample,
  type ProcessTable,
  sampleProcessGroups,
  systemProcessTable,
} from "../os/proc.ts";
import { noteShell, signalled } from "./outcomes.ts";
import { killScope, scopeSpawnEnv, scopeUnit, wrapInScope } from "./linux-scope.ts";
import {
  type ChildHost,
  type ChildIdentity,
  type ExitInfo,
  type KillTreeResult,
  type OrphanChild,
  type ReapResult,
  type ShellGroup,
  type SignalOutcome,
  type SignalTarget,
  SpawnError,
  type SpawnResult,
  type SpawnSpec,
} from "./types.ts";

export interface LocalChildHostOptions {
  /** The script node runs: `<pi_root>/dist/bundle/cli.js` (`piEntry`). Tests pass a fixture child. */
  entry: string;
  clock: Clock;
  /** Boot id helper; test builds pass the `PP_BOOT_ID` override (04 §8.2). */
  bootId?: () => string;
  procs?: ProcessTable;
  /** Selects the D70 (c) proof: `darwin` uses member-identity continuity (c-mac), others the sid check. */
  platform?: NodeJS.Platform;
  /** Wrap every spawn in a systemd scope (03 §4.3) of this project; omit for `pgid_only`. */
  scope?: { projectId: string; env: Readonly<Record<string, string | undefined>> };
  /** Poll period while waiting for groups to empty (03 §4.4: 250 ms). */
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** The D278 group sampler; tests substitute a scripted one. */
  sampler?: (pgids: readonly number[]) => Map<number, GroupSample>;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

interface Owned {
  /** Wall ms at which this host saw the leader exit; the D70 (d) bound for a leaderless pi group. */
  exitedAt?: number;
  exited: Promise<ExitInfo>;
}

export class LocalChildHost implements ChildHost {
  private readonly entry: string;
  private readonly clock: Clock;
  private readonly bootId: () => string;
  private readonly procs: ProcessTable;
  private readonly platform: NodeJS.Platform;
  private readonly scope: LocalChildHostOptions["scope"];
  private readonly pollMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly sampler: (pgids: readonly number[]) => Map<number, GroupSample>;
  /** Children spawned by this host (this daemon boot), keyed by leader pid + start. */
  private readonly owned = new Map<string, Owned>();
  /**
   * D70 (c-mac) trusted members per registered group (`pgid@leaderStart`): pid → start of each member seen by a
   * verified tick poll in a strictly later second than its start. In memory, this boot only; cleared on `int.gap`.
   */
  private readonly trusted = new Map<string, Map<number, number>>();

  constructor(o: LocalChildHostOptions) {
    this.entry = o.entry;
    this.clock = o.clock;
    this.bootId = o.bootId ?? osBootId;
    this.procs = o.procs ?? systemProcessTable;
    this.platform = o.platform ?? process.platform;
    this.scope = o.scope;
    this.pollMs = o.pollMs ?? 250;
    this.sleep = o.sleep ?? realSleep;
    this.sampler = o.sampler ?? sampleProcessGroups;
  }

  /** Children whose record this host still holds: spawned and not yet confirmed reaped. */
  get ownedCount(): number {
    return this.owned.size;
  }

  async spawn(spec: SpawnSpec): Promise<SpawnResult> {
    const args = [this.entry, ...spec.argv];
    const unit = this.scope === undefined ? undefined : scopeUnit(this.scope.projectId, spec.runId);
    const cmd = unit === undefined ? { file: process.execPath, args } : wrapInScope(unit, process.execPath, args);
    const env = this.scope === undefined ? spec.env : scopeSpawnEnv(spec.env, this.scope.env);
    const child = spawn(cmd.file, cmd.args, {
      cwd: spec.cwd,
      env,
      // `detached`: pi leads its own session and group, so pgid == pid (03 §1.1).
      detached: true,
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    const pid = child.pid;
    if (pid === undefined) {
      const err = await new Promise<Error>((r) => child.once("error", r));
      throw new SpawnError((err as NodeJS.ErrnoException).code ?? "EUNKNOWN", err.message);
    }
    // Read before yielding: node reaps children from the event loop, so the pid cannot be gone or reused yet.
    const start = this.procs.get(pid)?.startMs;
    if (start === undefined) {
      child.kill("SIGKILL");
      throw new SpawnError("EIDENTITY", `cannot read the start time of pid ${pid}`);
    }
    const identity: ChildIdentity = {
      pgid: pid,
      leaderPid: pid,
      leaderStart: start,
      osBootId: this.bootId(),
      containment: unit === undefined ? "pgid_only" : "scope",
      ...(unit === undefined ? {} : { scope: unit }),
    };
    const owned: Owned = {
      exited: new Promise<ExitInfo>((res) => {
        child.once("exit", (code, signal) => {
          owned.exitedAt = this.clock.wallMs();
          res({ code, signal });
        });
      }),
    };
    this.owned.set(key(identity), owned);
    const stdin = child.stdio[0] as Writable;
    const stdout = child.stdio[1] as Readable;
    const stderr = child.stdio[2] as Readable;
    // stdio "pipe" beyond fd 2 is a libuv socketpair: a duplex `net.Socket` (S15).
    const fd3 = child.stdio[3] as Duplex;
    // ECONNRESET when the child dies is EOF for the agent stream; the exit itself is reported by `exited`.
    fd3.on("error", () => undefined);
    return {
      identity,
      rpc: lineStream(stdout, stdin),
      agent: fd3,
      stderr,
      exited: owned.exited,
    };
  }

  async signal(id: ChildIdentity, sig: "SIGTERM" | "SIGKILL", target: SignalTarget): Promise<SignalOutcome> {
    if (id.osBootId !== this.bootId()) return "identity_mismatch";
    if (target.kind === "shell") {
      const g = target.group;
      if (g.osBootId !== this.bootId()) return "identity_mismatch";
      return this.signalGroup(g.pgid, g.leaderPid, g.leaderStart, g.lastSeenAt, sig);
    }
    if (target.kind === "leader") {
      const leader = this.procs.get(id.leaderPid);
      if (leader === undefined || leader.zombie) return "gone";
      if (leader.startMs !== id.leaderStart) return "identity_mismatch";
      return this.procs.kill(id.leaderPid, sig) === "esrch" ? "gone" : "sent";
    }
    return this.signalGroup(id.pgid, id.leaderPid, id.leaderStart, this.owned.get(key(id))?.exitedAt, sig);
  }

  /**
   * 03 §4.1. With the leader alive at its recorded start the group is ours. Leaderless, it is signalled only under the
   * D70 proofs: (a) `lastSeenAt` is set (caller-proven continuous observation, or this host saw the pi leader exit),
   * (b) no process has pid == pgid, or it has the recorded start, (c) every member has sid == pgid, (d) a member
   * started at or before `lastSeenAt`. macOS `ps` reports no sid, so there (c-mac) replaces (c): a current member is
   * trusted (`observe`). (c) or (c-mac) not shown is "cannot prove" (`unverifiable`), not reuse.
   */
  private signalGroup(
    pgid: number,
    leaderPid: number,
    leaderStart: number,
    lastSeenAt: number | undefined,
    sig: "SIGTERM" | "SIGKILL",
  ): SignalOutcome {
    const leader = this.procs.get(leaderPid);
    if (leader !== undefined && leader.startMs === leaderStart && leader.pgid === pgid) {
      return this.procs.kill(-pgid, sig) === "esrch" ? "gone" : "sent";
    }
    if (leader !== undefined && !leader.zombie && leader.startMs !== leaderStart && leaderPid === pgid) {
      return "identity_mismatch"; // (b): a live process owns the pid with another start
    }
    if (this.procs.kill(-pgid, 0) === "esrch") return "gone";
    if (lastSeenAt === undefined) return "unverifiable";
    const table = this.procs.list();
    if (table === undefined) return "unverifiable";
    const members = table.filter((p) => p.pgid === pgid && !p.zombie);
    if (members.length === 0) return "gone";
    const holder = table.find((p) => p.pid === pgid);
    if (holder !== undefined && !holder.zombie && holder.startMs !== leaderStart) return "identity_mismatch";
    // A start time is exact only to the table's resolution, so a member counts as older only with that margin.
    const older = members.some((p) => p.startMs + this.procs.startResolutionMs <= lastSeenAt);
    if (this.platform === "darwin") {
      // A member still here that a verified poll saw means the group never emptied, so the pgid was not reused.
      // Checked before (d): with lstart's 1 s resolution a young registered group cannot show (d) either, and a
      // missing proof is `stale` (operator notice), not `pgid_reused`. A trusted member started in an earlier second
      // than a poll, so it implies (d); (d) is still checked.
      const known = this.trusted.get(groupKey(pgid, leaderStart));
      if (known === undefined || !members.some((p) => known.get(p.pid) === p.startMs)) return "unverifiable";
      if (!older) return "identity_mismatch";
    } else {
      if (members.some((p) => p.sid === undefined)) return "unverifiable";
      if (!members.every((p) => p.sid === pgid)) return "identity_mismatch";
      if (!older) return "identity_mismatch";
    }
    return this.procs.kill(-pgid, sig) === "esrch" ? "gone" : "sent";
  }

  /**
   * D70 (c-mac): one tick poll's record of trusted members. The poll is verified when the leader is alive with its
   * recorded start, or when it contains an already trusted member; it then trusts every member whose start second is
   * strictly before the poll's wall-clock second, since `lstart` resolves only to the second and a pid reused within
   * that second would carry the same start time. An empty group or an unverified poll drops the record.
   */
  private observe(pgid: number, leaderPid: number, leaderStart: number): void {
    const k = groupKey(pgid, leaderStart);
    const pollAt = this.clock.wallMs();
    const table = this.procs.list();
    if (table === undefined) return; // members unknown: the record stays as it was (the group may still be ours)
    const members = table.filter((p) => p.pgid === pgid && !p.zombie);
    const holder = table.find((p) => p.pid === pgid && !p.zombie);
    const known = this.trusted.get(k);
    const verified =
      (holder === undefined || holder.startMs === leaderStart) &&
      members.some((p) => (p.pid === leaderPid && p.startMs === leaderStart) || known?.get(p.pid) === p.startMs);
    if (!verified) {
      this.trusted.delete(k);
      return;
    }
    const res = this.procs.startResolutionMs;
    const next = new Map<number, number>();
    for (const p of members) {
      if (Math.floor(p.startMs / res) < Math.floor(pollAt / res)) next.set(p.pid, p.startMs);
    }
    this.trusted.set(k, next);
  }

  async pollGroup(g: ShellGroup): Promise<boolean> {
    const k = groupKey(g.pgid, g.leaderStart);
    if (g.osBootId !== this.bootId() || this.procs.kill(-g.pgid, 0) === "esrch") {
      this.trusted.delete(k);
      return false;
    }
    if (this.platform === "darwin") this.observe(g.pgid, g.leaderPid, g.leaderStart);
    return true;
  }

  async sampleGroups(pgids: readonly number[]): Promise<ReadonlyMap<number, GroupSample>> {
    return pgids.length === 0 ? new Map() : this.sampler(pgids);
  }

  forgetObservations(): void {
    this.trusted.clear();
  }

  /** 03 §4.2 4a-4c (D38): TERM the pi pid once and every shell group together, wait, then KILL what is left. */
  async killTree(id: ChildIdentity, shells: ShellGroup[], opts: { graceMs: number }): Promise<KillTreeResult> {
    const outcomes = new Map<number, SignalOutcome>();
    await this.signal(id, "SIGTERM", { kind: "leader" });
    for (const g of shells) noteShell(outcomes, g, await this.signal(id, "SIGTERM", { kind: "shell", group: g }));
    const deadline = this.clock.monotonicMs() + opts.graceMs;
    // A group that failed the D70 proofs was not signalled and is not ours to wait for.
    const ours = () => shells.filter((g) => signalled(outcomes.get(g.pgid)));
    while (this.clock.monotonicMs() < deadline && this.survivors(id, ours()).length > 0) {
      await this.sleep(Math.min(this.pollMs, Math.max(1, deadline - this.clock.monotonicMs())));
    }
    if (this.survivors(id, ours()).length > 0) {
      await this.signal(id, "SIGKILL", { kind: "group" });
      for (const g of ours()) noteShell(outcomes, g, await this.signal(id, "SIGKILL", { kind: "shell", group: g }));
    }
    // The scope holds escapees that left every recorded group (setsid, double fork): it is killed in any case.
    if (id.scope !== undefined && this.scope !== undefined && id.osBootId === this.bootId()) {
      await killScope(id.scope, "SIGKILL", this.scope.env);
    }
    return { shells: outcomes };
  }

  /** 02 §3 "confirmed reap": the leader's exit is seen (or it is provably gone) and every group returns ESRCH. */
  async reap(id: ChildIdentity, shells: ShellGroup[], opts: { timeoutMs: number }): Promise<ReapResult> {
    const deadline = this.clock.monotonicMs() + opts.timeoutMs;
    for (;;) {
      const survivors = this.survivors(id, shells);
      const leaderGone = !this.leaderAlive(id);
      if (leaderGone && survivors.length === 0) {
        for (const g of [{ pgid: id.pgid, leaderStart: id.leaderStart }, ...shells]) {
          this.trusted.delete(groupKey(g.pgid, g.leaderStart));
        }
        // Nothing of the child is left to signal, so its record goes too: a daemon spawns a child per thread run
        // for weeks, and the map must not grow with every spawn (#80). A later lookup falls back to the process
        // table, which finds no leader at the recorded start.
        this.owned.delete(key(id));
        return { confirmed: true, survivors: [] };
      }
      if (this.clock.monotonicMs() >= deadline) {
        return { confirmed: false, survivors: survivors.length > 0 ? survivors : [id.pgid] };
      }
      await this.sleep(Math.min(this.pollMs, Math.max(1, deadline - this.clock.monotonicMs())));
    }
  }

  /** Also the tick poll of the pi group: on macOS it records trusted members for a later leaderless kill (c-mac). */
  async isAlive(id: ChildIdentity): Promise<boolean> {
    const alive = id.osBootId === this.bootId() && this.leaderAlive(id) && this.procs.kill(-id.pgid, 0) !== "esrch";
    if (alive && this.platform === "darwin") this.observe(id.pgid, id.leaderPid, id.leaderStart);
    return alive;
  }

  async describeGroup(pid: number): Promise<ShellGroup | null> {
    const p = this.procs.get(pid);
    if (p === undefined || p.zombie || p.pgid !== pid) return null;
    return { pgid: pid, leaderPid: pid, leaderStart: p.startMs, osBootId: this.bootId() };
  }

  async scanOrphans(agentsDir: string): Promise<OrphanChild[]> {
    if (process.platform !== "linux") return [];
    const table = this.procs.list();
    if (table === undefined) return [];
    const root = resolvePath(agentsDir) + sep;
    const uid = process.getuid?.();
    const found: OrphanChild[] = [];
    for (const p of table) {
      if (p.zombie || p.ppid === process.pid || (uid !== undefined && p.uid !== uid)) continue;
      if (commandOf(p.pid) !== "pi") continue;
      const dir = piAgentDirOf(p.pid);
      if (dir === undefined || !resolvePath(dir).startsWith(root)) continue;
      const runId = resolvePath(dir).slice(root.length).split(sep)[0] ?? "";
      if (runId === "") continue;
      found.push({ runId, identity: orphanIdentity(p, this.bootId()) });
    }
    return found;
  }

  private leaderAlive(id: ChildIdentity): boolean {
    const owned = this.owned.get(key(id));
    if (owned !== undefined) return owned.exitedAt === undefined;
    const p = this.procs.get(id.leaderPid);
    return p !== undefined && !p.zombie && p.startMs === id.leaderStart && id.osBootId === this.bootId();
  }

  /** Non-empty groups among the pi group and the shell groups. */
  private survivors(id: ChildIdentity, shells: readonly ShellGroup[]): number[] {
    return [id.pgid, ...shells.map((g) => g.pgid)].filter((g) => this.procs.kill(-g, 0) !== "esrch");
  }
}

/**
 * stdout + stdin as one duplex. A child that dies ends stdout and turns writes into EPIPE; neither is an error here,
 * because the child's death is reported once, by `exited` (unlike `Duplex.from`, which errors "premature close").
 */
function lineStream(out: Readable, into: Writable): Duplex {
  into.on("error", () => undefined);
  const d = new Duplex({
    read() {
      out.resume();
    },
    write(chunk: Buffer, _enc, cb) {
      if (into.destroyed || into.writableEnded) return cb();
      into.write(chunk, () => cb());
    },
    final(cb) {
      into.end(() => cb());
    },
  });
  out.on("data", (c: Buffer) => {
    if (!d.push(c)) out.pause();
  });
  out.on("end", () => d.push(null));
  return d;
}

function key(id: { leaderPid: number; leaderStart: number }): string {
  return `${id.leaderPid}@${id.leaderStart}`;
}

function groupKey(pgid: number, leaderStart: number): string {
  return `${pgid}@${leaderStart}`;
}

function orphanIdentity(p: ProcEntry, bootId: string): ChildIdentity {
  return { pgid: p.pgid, leaderPid: p.pid, leaderStart: p.startMs, osBootId: bootId, containment: "pgid_only" };
}

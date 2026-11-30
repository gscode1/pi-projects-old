// The `ChildHost` seam (D24; signatures 04 §4, semantics 03 §4.0). Every process effect of 01/02 goes through it.
// `LocalChildHost` is the v1 implementation; `FakeChildHost` (src/testing) is the second, and one contract suite runs
// against both.

import type { Duplex, Readable } from "node:stream";
import type { GroupSample } from "../os/proc.ts";

export type { GroupSample };

export type Role = "coordinator" | "thread";
export type ThreadType = "readonly" | "code";
export type Containment = "scope" | "pgid_only";

/** = `thread_runs` (`pid`, `pgid`, `pid_start`, `os_boot_id`, `containment`) + `child_pgids(kind='cgroup')`. */
export interface ChildIdentity {
  pgid: number;
  leaderPid: number;
  leaderStart: number;
  osBootId: string;
  containment: Containment;
  /** systemd scope unit name (`pp-<project>-<run8>.scope`) when `containment` is `scope`. */
  scope?: string;
}

/** = `child_pgids(kind='shell')`. */
export interface ShellGroup {
  pgid: number;
  leaderPid: number;
  leaderStart: number;
  osBootId: string;
  /**
   * Set only when D70 proof (a) holds: the row was registered by this daemon boot and every tick poll since found it
   * non-empty, with no `int.gap`. It is the time of the last such poll (`child_pgids.last_seen_at`, wall ms). Without
   * it a leaderless group is historical and is never signalled (03 §4.1).
   */
  lastSeenAt?: number;
}

/** 03 §1.2-§1.4, built by projectd (`host/launch.ts`). `argv` is pi's argv, without node and the entry script. */
export interface SpawnSpec {
  runId: string;
  role: Role;
  threadId?: string;
  threadType?: ThreadType;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  agentDir: string;
  sessionDir: string;
}

export interface ExitInfo {
  code: number | null;
  signal: string | null;
}

export interface SpawnResult {
  identity: ChildIdentity;
  /** JSON lines: written to the child's stdin, read from its stdout. */
  rpc: Duplex;
  /** The agent stream on fd 3 (04 §2 frames). */
  agent: Duplex;
  /** The child's stderr, for `RpcBackend`'s stderr ring (M2-4). */
  stderr: Readable;
  exited: Promise<ExitInfo>;
}

export type SignalTarget = { kind: "leader" } | { kind: "group" } | { kind: "shell"; group: ShellGroup };

/**
 * `identity_mismatch`: the boot differs, the leader has another start time, or a leaderless group failed D70 proofs
 * (b)-(d) (the registered group is gone: row → `exited`, audit `pgid_reused`). `unverifiable`: a leaderless group that
 * is historical or whose members cannot be enumerated (row → `stale`). In both cases nothing was signalled.
 */
export type SignalOutcome = "sent" | "gone" | "identity_mismatch" | "unverifiable";

/** What `killTree` learned about each shell group it was given: the outcome that decides how its row ends (D70). */
export interface KillTreeResult {
  /** By pgid: `identity_mismatch` / `unverifiable` win over `sent` / `gone` (nothing was signalled in that case). */
  shells: ReadonlyMap<number, SignalOutcome>;
}

export interface ReapResult {
  confirmed: boolean;
  /** pgids (the pi group and shell groups) still non-empty at the deadline. */
  survivors: number[];
}

export interface OrphanChild {
  runId: string;
  identity: ChildIdentity;
}

export interface ChildHost {
  /** Rejects with `SpawnError`. */
  spawn(spec: SpawnSpec): Promise<SpawnResult>;
  signal(id: ChildIdentity, sig: "SIGTERM" | "SIGKILL", target: SignalTarget): Promise<SignalOutcome>;
  /** 03 §4.2 steps 4a-4c (D38). */
  killTree(id: ChildIdentity, shells: ShellGroup[], opts: { graceMs: number }): Promise<KillTreeResult>;
  /** Resolves `confirmed` only per 02 §3 "confirmed reap". */
  reap(id: ChildIdentity, shells: ShellGroup[], opts: { timeoutMs: number }): Promise<ReapResult>;
  /** Each tick (01 §6 `pgid_alive`); local: identity check + `kill(-pgid, 0)`, and on macOS a D70 (c-mac) poll. */
  isAlive(id: ChildIdentity): Promise<boolean>;
  /**
   * The tick poll of an `alive` shell row of this boot (D70 (a)): true while the group is non-empty, and the caller
   * then stores `last_seen_at`. On macOS it also records the group's trusted members (03 §4.1 (c-mac)).
   */
  pollGroup(group: ShellGroup): Promise<boolean>;
  /**
   * D278, once per tick for every shell with an open `bash` call: the members and summed CPU time of each group. A pgid
   * with no member is absent from the result. Rejects when the OS table cannot be read; the caller then counts the
   * shells as not quiet.
   */
  sampleGroups(pgids: readonly number[]): Promise<ReadonlyMap<number, GroupSample>>;
  /** `int.gap`: observation was interrupted, so every D70 (c-mac) trusted member is forgotten. */
  forgetObservations(): void;
  /** Leader start time and boot id of a shell group leader, read at `shell_start`; null if `pid` leads no group. */
  describeGroup(pid: number): Promise<ShellGroup | null>;
  /**
   * Best-effort startup check (03 §1.1): `pi`-titled processes of this user, not our children, whose
   * `PI_CODING_AGENT_DIR` lies under `agentsDir`. Linux only (`/proc/<pid>/environ`); elsewhere it returns [].
   */
  scanOrphans(agentsDir: string): Promise<OrphanChild[]>;
}

export class SpawnError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "SpawnError";
    this.code = code;
  }
}

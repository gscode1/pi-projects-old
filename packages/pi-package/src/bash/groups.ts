// The package's own registry of the shell groups it started (03 §2.1: pi's `trackDetachedChildPid` is not exported,
// and its SIGTERM handler kills only that private tracker). It is cleanup help for channel EOF, `session_shutdown`
// and `process.on("exit")`; projectd's `child_pgids` rows and `killTree` stay authoritative (S8).

export type GroupKill = (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => boolean;

/** `kill(-pgid, sig)`; false when the group is gone (ESRCH) or not ours (EPERM). */
export const killGroup: GroupKill = (pgid, sig) => {
  try {
    process.kill(-pgid, sig);
    return true;
  } catch {
    return false;
  }
};

export class ShellGroups {
  private readonly held = new Set<number>();
  /** `shell_stop` (D278): what to do for a group whose command is still running. */
  private readonly stops = new Map<number, (quietS: number | undefined) => void>();
  private readonly kill: GroupKill;

  constructor(kill: GroupKill = killGroup) {
    this.kill = kill;
  }

  add(pgid: number): void {
    this.prune();
    this.held.add(pgid);
  }

  /**
   * `&` children keep a group alive after its shell exits, so a group is dropped only once it is empty. Dropping it
   * then matters: an emptied pgid can be reused by an unrelated group, which a later kill-all must not hit.
   */
  prune(): void {
    for (const pgid of this.held) if (!this.kill(pgid, 0)) this.held.delete(pgid);
  }

  /** Registers the stop of a running call; the returned function unregisters it. */
  onStop(pgid: number, stop: (quietS: number | undefined) => void): () => void {
    this.stops.set(pgid, stop);
    return () => this.stops.delete(pgid);
  }

  /** projectd's `shell_stop`: false when no call of ours runs in that group (a late or unknown frame is ignored). */
  stop(pgid: number, quietS?: number): boolean {
    const stop = this.stops.get(pgid);
    if (stop === undefined) return false;
    stop(quietS);
    return true;
  }

  get pgids(): number[] {
    return [...this.held];
  }

  /** Synchronous, so it also works from `process.on("exit")`. */
  killAll(): void {
    this.prune();
    for (const pgid of this.held) this.kill(pgid, "SIGKILL");
  }
}

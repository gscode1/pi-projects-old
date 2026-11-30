// The deterministic stuck detector for `bash` (D278, 01 §3.1-§3.3). Per open `bash` call with an `alive` shell row it
// keeps what projectd can measure from outside: the bytes the package reports (`shell_output`), the member set of the
// shell's process group and the group's summed CPU time (`ChildHost.sampleGroups`, one call per tick for all shells).
// A shell is quiet when, over `bash.stuck_after`, no byte came, the member set never changed and the CPU used stayed
// below `bash.stuck_cpu`. A rate, not "any growth", so an idle foreground server or `tail -f` does not reset the clock
// for ever. State is in memory per boot: shells never outlive projectd, so there is no DDL.
//
// Pure of I/O: the registry feeds it samples and `now` (monotonic ms), and the T1 tests script both.

import type { GroupSample } from "../host/types.ts";

export interface StuckLimits {
  /** `bash.stuck_after`. */
  afterMs: number;
  /** `bash.stuck_cpu`: group CPU allowed over `afterMs` while still counted as quiet. */
  cpuMs: number;
}

/** R2 fires for a bash call only this long after its `due_at` (01 §3.3): the package had time to act first. */
export const BASH_DUE_MARGIN_MS = 60_000;

interface Sample {
  at: number;
  bytes: number;
  /** The member set, as a comparable string. */
  pids: string;
  cpuMs: number;
}

interface Watch {
  runId: string;
  pgid: number;
  toolCallId: string;
  startedAt: number;
  /** The model's explicit timeout: a declared wait, so the detector is off for this call. */
  timeoutMs: number | undefined;
  bytes: number;
  samples: Sample[];
  /** Last time anything moved: output, a member change or CPU above the quiet rate. Feeds `due_at`. */
  lastActivityAt: number;
  /** Consecutive ticks on which the window was quiet. */
  quietTicks: number;
  /** When projectd sent `shell_stop`. */
  stuckAt: number | undefined;
}

export interface StuckShell {
  runId: string;
  pgid: number;
  /** Seconds the shell was observed quiet. */
  quietS: number;
}

/**
 * Quiet on two consecutive ticks before the stop: the package reports bytes at most every 15 s, so output printed in
 * the last seconds of a window is seen by the next tick, never by this one.
 */
const CONFIRM_TICKS = 2;

export class StuckDetector {
  private readonly watches = new Map<string, Watch>();

  private static key(runId: string, pgid: number): string {
    return `${runId}:${pgid}`;
  }

  register(runId: string, pgid: number, toolCallId: string, timeoutS: number | undefined, now: number): void {
    this.watches.set(StuckDetector.key(runId, pgid), {
      runId,
      pgid,
      toolCallId,
      startedAt: now,
      timeoutMs: timeoutS === undefined ? undefined : timeoutS * 1000,
      bytes: 0,
      samples: [],
      lastActivityAt: now,
      quietTicks: 0,
      stuckAt: undefined,
    });
  }

  /** `shell_output`: cumulative bytes, so a late or repeated report cannot move the count backwards. */
  output(runId: string, pgid: number, bytes: number, now: number): void {
    const w = this.watches.get(StuckDetector.key(runId, pgid));
    if (w === undefined || bytes <= w.bytes) return;
    w.bytes = bytes;
    w.lastActivityAt = now;
  }

  remove(runId: string, pgid: number): void {
    this.watches.delete(StuckDetector.key(runId, pgid));
  }

  /** Drops every watch whose shell row is no longer `alive`. */
  keepOnly(alive: ReadonlySet<string>): void {
    for (const k of this.watches.keys()) if (!alive.has(k)) this.watches.delete(k);
  }

  static keyOf(runId: string, pgid: number): string {
    return StuckDetector.key(runId, pgid);
  }

  /** `int.gap`: nothing is known about the time that passed, so every window restarts at `now`. */
  rebase(now: number): void {
    for (const w of this.watches.values()) {
      w.samples = [];
      w.quietTicks = 0;
      w.lastActivityAt = now;
      if (w.stuckAt !== undefined) w.stuckAt = now;
    }
  }

  /** The shells the detector samples this tick: armed ones only (an explicit timeout disarms it). */
  armed(): { runId: string; pgid: number }[] {
    return [...this.watches.values()]
      .filter((w) => w.timeoutMs === undefined)
      .map((w) => ({ runId: w.runId, pgid: w.pgid }));
  }

  /**
   * One tick. `samples` is the result of `ChildHost.sampleGroups`, or undefined when it failed: every window then
   * restarts, because an unreadable table must never read as "quiet". Returns the shells that just turned stuck.
   */
  observe(now: number, samples: ReadonlyMap<number, GroupSample> | undefined, limits: StuckLimits): StuckShell[] {
    const stuck: StuckShell[] = [];
    const rate = limits.cpuMs / limits.afterMs;
    for (const w of this.watches.values()) {
      if (w.timeoutMs !== undefined || w.stuckAt !== undefined) continue;
      const g = samples?.get(w.pgid);
      if (g === undefined) {
        // Failed sample, or an empty group that the shell poll is about to end.
        w.samples = [];
        w.quietTicks = 0;
        if (samples === undefined) w.lastActivityAt = now;
        continue;
      }
      const cur: Sample = { at: now, bytes: w.bytes, pids: g.pids.join(","), cpuMs: g.cpuMs };
      const prev = w.samples.at(-1);
      if (prev !== undefined) {
        const grew = cur.cpuMs - prev.cpuMs > rate * (now - prev.at);
        if (cur.bytes !== prev.bytes || cur.pids !== prev.pids || grew) w.lastActivityAt = now;
      }
      w.samples.push(cur);
      // Keep the newest sample at or before the window start, and everything after it.
      const start = now - limits.afterMs;
      const keepFrom = Math.max(
        0,
        w.samples.findLastIndex((s) => s.at <= start),
      );
      if (keepFrom > 0) w.samples.splice(0, keepFrom);
      const base = w.samples[0];
      if (base === undefined || base.at > start) {
        w.quietTicks = 0;
        continue;
      }
      const quiet =
        cur.bytes === base.bytes &&
        cur.cpuMs - base.cpuMs < limits.cpuMs &&
        w.samples.every((s) => s.pids === base.pids);
      w.quietTicks = quiet ? w.quietTicks + 1 : 0;
      if (w.quietTicks >= CONFIRM_TICKS) {
        w.stuckAt = now;
        stuck.push({ runId: w.runId, pgid: w.pgid, quietS: Math.round((now - base.at) / 1000) });
      }
    }
    return stuck;
  }

  /**
   * `due_at` of each open call with a registered shell, in monotonic ms (01 §3.3): `start + timeout` for a declared
   * wait, else when the stop was sent, else the last activity plus `bash.stuck_after`.
   */
  dueAt(runId: string, limits: StuckLimits): Map<string, number> {
    const out = new Map<string, number>();
    for (const w of this.watches.values()) {
      if (w.runId !== runId) continue;
      out.set(
        w.toolCallId,
        w.timeoutMs !== undefined ? w.startedAt + w.timeoutMs : (w.stuckAt ?? w.lastActivityAt + limits.afterMs),
      );
    }
    return out;
  }
}

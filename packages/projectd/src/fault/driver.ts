// __pp_test_sentinel__ fault/driver. Test builds only: counts occurrences of each point and acts on a matching rule.

import type { FaultAction, FaultDriverLike, FaultPoint } from "./index.ts";
import type { FaultRule } from "./spec.ts";

/** An errno-style error, the shape `node:fs` throws, so code under test classifies it as it would a real one. */
export function errnoError(code: "ENOSPC" | "EIO", point: string): NodeJS.ErrnoException {
  const e: NodeJS.ErrnoException = new Error(`${code}: injected fault at ${point}`);
  e.code = code;
  e.errno = code === "ENOSPC" ? -28 : -5;
  e.syscall = "write";
  return e;
}

export class FaultDriver implements FaultDriverLike {
  private readonly rules: readonly FaultRule[];
  private readonly kill: () => void;
  private readonly seen = new Map<string, number>();
  private sqliteFullArmed = false;
  /** Points whose rule has fired, in order (for tests and the audit trail of a run). */
  readonly fired: string[] = [];

  /** `kill` is injectable so T1 can observe it; the default is `kill -9` of projectd itself. */
  constructor(rules: readonly FaultRule[], opts: { kill?: () => void } = {}) {
    this.rules = rules;
    this.kill = opts.kill ?? (() => void process.kill(process.pid, "SIGKILL"));
  }

  at(point: FaultPoint): void {
    const count = (this.seen.get(point) ?? 0) + 1;
    this.seen.set(point, count);
    const rule = this.rules.find((r) => `${r.op}:${r.boundary}` === point && r.n === count);
    if (rule === undefined) return;
    this.fired.push(`${point}@${count}:${rule.action}`);
    this.act(rule.action, point);
  }

  /** `sqlite_full`: the first store write after the rule fired throws, once. */
  beforeStoreWrite(): void {
    if (!this.sqliteFullArmed) return;
    this.sqliteFullArmed = false;
    const e = new Error("SQLITE_FULL: injected fault (database or disk is full)") as Error & { code: string };
    e.code = "SQLITE_FULL";
    throw e;
  }

  private act(action: FaultAction, point: string): void {
    switch (action) {
      case "kill":
        this.kill();
        return;
      case "sqlite_full":
        this.sqliteFullArmed = true;
        return;
      case "enospc":
      case "eio":
        throw errnoError(action === "enospc" ? "ENOSPC" : "EIO", point);
    }
  }
}

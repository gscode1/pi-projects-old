// `safe` mode on a store failure (02 §4 "Store failure", P19, D154). Any write that fails for a store reason
// (`SQLITE_FULL`, `IOERR`, `BUSY` after the busy timeout; a constraint violation is a bug, not this) puts projectd
// here: every `Txns` transaction fails with `E_STORE` before it touches the store, so no delivery, rung or external
// effect starts; children keep running until they block on projectd. Entry says so once, outside the store: one line
// on stderr and one direct push (best effort, no outbox, no content). A raw write is retried every 30 s; the first
// one that commits ends the mode with an audit row and a chat notice.
//
// The flag is in memory first. `project.safe` is also written when the store allows it, so `pp status` read-only and
// the admission check (`blocked: "safe"`) agree, but a full disk must not decide whether the mode exists.

import { writeAudit } from "../audit/audit.ts";
import type { Clock } from "../clock/index.ts";
import type { IdGen } from "../ids.ts";
import { postOperator } from "../inbox/posts.ts";
import type { Db } from "../store/db.ts";
import type { StoreGuard, StoreWriteError } from "../store/txn.ts";

export interface SafeModeDeps {
  db: Db;
  clock: Clock;
  ids: IdGen;
  /** Between write retries: `safe.retry`, 30 s (02 §4). */
  retryMs?: number;
  /** The direct push: bypasses the outbox and the store. Must not throw; failures are swallowed. */
  notify: (text: string) => Promise<void>;
  stderr: (line: string) => void;
  push?: () => boolean;
  onOutbound?: () => void;
  /** Called on entry and on exit, for the log and the opsock wake-up. */
  onChange?: (active: boolean, cause: string) => void;
}

export const SAFE_RETRY_MS = 30_000;

export class SafeMode implements StoreGuard {
  private readonly d: SafeModeDeps;
  private on = false;
  private cause = "";
  /** Monotonic ms of the next write attempt; the tick drives it, so the lockstep test clock does too. */
  private retryAt = 0;
  /** Direct pushes sent so far (T1 asserts "one post" per entry). */
  pushes = 0;

  constructor(d: SafeModeDeps) {
    this.d = d;
  }

  private get retryMs(): number {
    return this.d.retryMs ?? SAFE_RETRY_MS;
  }

  get active(): boolean {
    return this.on;
  }

  blocked(): boolean {
    return this.on;
  }

  failed(err: StoreWriteError): void {
    this.enter(err.message);
  }

  /** Idempotent: only the first call after an exit has effects. */
  enter(cause: string): void {
    if (this.on) return;
    this.on = true;
    this.cause = cause;
    this.d.stderr(`projectd: safe mode: ${cause}; store writes are paused and retried every ${this.retryMs / 1000} s`);
    this.pushes++;
    void this.d.notify("projectd is in safe mode: its store cannot be written").catch(() => undefined);
    this.writeBestEffort(
      "entered",
      `projectd entered safe mode: ${cause}. Deliveries are paused until a store write works again.`,
      1,
    );
    this.d.onChange?.(true, cause);
    this.retryAt = this.d.clock.monotonicMs() + this.retryMs;
  }

  /** The tick: one write attempt once the retry interval has passed. True while the mode still holds. */
  tick(): boolean {
    if (this.on && this.d.clock.monotonicMs() >= this.retryAt) this.retry();
    return this.on;
  }

  /** One attempt now. True when the store accepted the write and the mode ended. */
  retry(): boolean {
    if (!this.on) return true;
    const ok = this.writeBestEffort("exited", "projectd left safe mode: store writes work again.", 0);
    if (!ok) {
      this.retryAt = this.d.clock.monotonicMs() + this.retryMs;
      return false;
    }
    this.on = false;
    this.d.onChange?.(false, this.cause);
    return true;
  }

  /** A raw transaction (the guard must not block it): the flag, an audit row and a chat notice. False if it failed. */
  private writeBestEffort(what: "entered" | "exited", text: string, flag: 0 | 1): boolean {
    const { db, clock, ids } = this.d;
    try {
      db.transaction(() => {
        db.prepare("UPDATE project SET safe = ? WHERE id = 1").run(flag);
        writeAudit(db, clock, { actor: "projectd", action: `safe_${what}`, detail: { cause: this.cause } });
        postOperator(
          {
            db,
            clock,
            ids,
            ...(this.d.push === undefined ? {} : { push: this.d.push() }),
            ...(this.d.onOutbound === undefined ? {} : { onOutbound: this.d.onOutbound }),
          },
          { kind: "notice", text },
        );
      }).immediate();
      return true;
    } catch {
      return false;
    }
  }
}

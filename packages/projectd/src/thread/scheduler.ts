// Thread admission and the live thread actors (01 §1.3 T2, §3.4). `kick` is `int.slot_free` and also runs on every
// tick, so a thread whose `ready_at` passed or whose worktree became `active` is admitted within one tick. Admission is
// serialized in this mailbox; each admitted child gets its own `ThreadActor`.

import type { ToolName } from "@pp/protocol";
import type { Logger } from "../log/logger.ts";
import { safe } from "../log/logger.ts";
import { join } from "node:path";
import { coordinatorDeliverable } from "../inbox/dispatch.ts";
import { faultClass, probeDue, takeProbe } from "../mode/fault.ts";
import { admissionLimits, admitNext } from "./admission.ts";
import type { Operations } from "../ops/operations.ts";
import type { WebFetchDeps } from "../webfetch/fetch.ts";
import { ActiveTime } from "../watchdog/active.ts";
import { stuckLimits } from "../watchdog/limits.ts";
import { ThreadActor, type ThreadActorDeps } from "./actor.ts";
import { threadToolHandlers } from "./handlers.ts";
import { ThreadTools } from "./tools.ts";
import { releaseStrandedLaunch } from "../recover/threads.ts";
import { StoreWriteError } from "../store/txn.ts";

export type ThreadSchedulerDeps = Omit<ThreadActorDeps, "onReaped" | "tools"> & {
  log: Logger;
  ops: Operations;
  webFetch: WebFetchDeps;
  /** Tests stand in for the handler table; production builds it from every lane's handlers. */
  tools?: ThreadTools;
};

export class ThreadScheduler {
  private readonly d: ThreadSchedulerDeps;
  private readonly actors = new Map<string, ThreadActor>();
  private chain: Promise<void> = Promise.resolve();
  private stopped = false;
  private readonly tools: ThreadTools;
  private readonly active: ActiveTime;

  constructor(d: ThreadSchedulerDeps) {
    this.d = d;
    this.active = new ActiveTime(d.db, d.clock);
    const run = (threadId: string) => {
      const r = this.actor(threadId)?.currentRun();
      return r === undefined ? undefined : { scope: r.scope, dispatchId: r.dispatchId, runGen: r.runGen };
    };
    this.tools =
      d.tools ??
      new ThreadTools(
        {
          webFetch: d.webFetch,
          memory: { db: d.db, txns: d.txns, clock: d.clock, ids: d.ids, ops: d.ops, config: d.config, run },
        },
        threadToolHandlers(
          {
            filesDir: d.paths.files,
            quotaBytes: () => d.config.sizeBytes("files.quota_bytes"),
            clock: d.clock,
            ops: d.ops,
            txns: d.txns,
          },
          { txns: d.txns, clock: d.clock, ids: d.ids, ops: d.ops, config: d.config, onOutbound: d.onOutbound },
        ),
      );
  }

  /** The thread tools the production handler table answers (D77). */
  registeredTools(): ToolName[] {
    return this.tools.registered();
  }

  /** `int.slot_free`, or anything else that may make a thread admissible: admit now instead of at the next tick. */
  kick(): void {
    void this.enqueue("admit", () => this.admitAll());
  }

  /**
   * The 01 §3.1 tick, which only reads and enqueues: the poll of every `alive` shell row (D70), active time (§6), each
   * live actor's rungs, then admission.
   */
  tick(): void {
    this.d.shells
      .poll()
      .then(() => this.stopStuckShells())
      .catch((err: unknown) => this.d.log.error("shells.poll_failed", {}, err));
    this.active.tick();
    for (const a of this.actors.values()) a.tick();
    this.kick();
  }

  /** D278: one `sampleGroups` call for every open bash shell; each shell found quiet is stopped by its actor. */
  private async stopStuckShells(): Promise<void> {
    const { stuck, error } = await this.d.shells.detectStuck(stuckLimits(this.d.config));
    if (error !== undefined) this.d.log.warn("shells.sample_failed", {}, error);
    for (const s of stuck) {
      for (const a of this.actors.values()) if (a.runId === s.runId && !a.ended) void a.stopShell(s.pgid, s.quietS);
    }
  }

  /** `int.gap` (01 §6): every live actor opens its grace window. */
  gap(): void {
    for (const a of this.actors.values()) a.gap();
  }

  /** The live actor of a thread (the seam thread tools and outcomes reach a running child through). */
  actor(threadId: string): ThreadActor | undefined {
    const a = this.actors.get(threadId);
    return a === undefined || a.ended ? undefined : a;
  }

  /** Resolves when admission and every live actor have handled their queued inputs (tests, shutdown). */
  async drain(): Promise<void> {
    await this.chain;
    await Promise.all([...this.actors.values()].map((a) => a.drain()));
    await this.chain;
  }

  /** projectd shutdown: no more admissions; every child stops and its thread goes back to `ready` (not counted). */
  async stop(): Promise<void> {
    this.stopped = true;
    await this.chain;
    await Promise.all([...this.actors.values()].map((a) => a.stop()));
  }

  private enqueue(what: string, fn: () => void): Promise<void> {
    const next = this.chain.then(fn).catch((err: unknown) => {
      this.d.log.error("thread.scheduler_failed", { input: safe(what) }, err);
    });
    this.chain = next;
    return next;
  }

  private admitAll(): void {
    for (const [id, a] of this.actors) if (a.ended) this.actors.delete(id);
    const { txns, clock, ids, paths, config, bootId } = this.d;
    const limits = admissionLimits(config);
    while (!this.stopped) {
      const runId = ids();
      let r: ReturnType<typeof admitNext>;
      try {
        r = txns.tx("admit", (db) => {
          const now = clock.wallMs();
          // D230: with a fault set and the probe due, a thread is the probe when the coordinator has no event for it.
          const probe = faultClass(db) !== null && probeDue(db, now) && !coordinatorDeliverable(db, now);
          const res = admitNext(db, clock, { limits, runId, agentDir: (id) => join(paths.agents, id), bootId, probe });
          if (probe && "admitted" in res) takeProbe(db, clock, config);
          return res;
        });
      } catch (err) {
        // The admission may have committed before the failure (a full disk, FS-16): such a run has no actor, so it
        // would hold its slot until the next restart. A store failure is `safe` mode's, not ours.
        if (err instanceof StoreWriteError) throw err;
        releaseStrandedLaunch(
          { ...this.d, push: () => this.d.config.boolean("channels.ntfy.enabled") },
          runId,
          err instanceof Error ? err.message : String(err),
        );
        throw err;
      }
      if (!("admitted" in r)) return;
      const actor = new ThreadActor({ ...this.d, tools: this.tools, onReaped: () => this.kick() }, r.admitted);
      this.actors.set(r.admitted.threadId, actor);
      void actor.start();
    }
  }
}

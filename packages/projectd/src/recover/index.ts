// Startup recovery (02 §4), the parts that need no workspace: steps 4-5 and 9 for every child run (the coordinator's
// is `coord/recover.ts`, a thread's `threads.ts`), 6 for the outbox, 7 and 8, and the step 10 notice. `main.ts` calls
// these in that order around the workspace and `files_put` reconcilers, which keep their own modules.

import type { Clock } from "../clock/index.ts";
import { recoverCoordinator, type RecoverDeps } from "../coord/recover.ts";
import { postOperator } from "../inbox/posts.ts";
import type { Db } from "../store/db.ts";
import { recoverThreadRuns, type ThreadRecovery } from "./threads.ts";

export type RunsRecoveryDeps = RecoverDeps & {
  agentsDir: string;
  onRun?: Parameters<typeof recoverThreadRuns>[0]["onRun"];
  /** Real `stop_run` successor handling for a thread whose stop the previous projectd never finished. */
  successor?: Parameters<typeof recoverThreadRuns>[0]["successor"];
};

/** Steps 4, 5 and 9: reap every child, close its open run, hand interrupted threads back (`ready`). */
export async function recoverRuns(d: RunsRecoveryDeps): Promise<ThreadRecovery> {
  await recoverCoordinator(d);
  return recoverThreadRuns({
    db: d.db,
    txns: d.txns,
    clock: d.clock,
    ids: d.ids,
    host: d.host,
    graceMs: d.graceMs,
    confirmMs: d.confirmMs ?? d.reapMs,
    deadAfterAttempts: d.deadAfterAttempts,
    agentsDir: d.agentsDir,
    ...(d.push === undefined ? {} : { push: d.push }),
    ...(d.onOutbound === undefined ? {} : { onOutbound: d.onOutbound }),
    ...(d.onRun === undefined ? {} : { onRun: d.onRun }),
    ...(d.successor === undefined ? {} : { successor: d.successor }),
  });
}

export interface StartupNotice {
  crashStart: boolean;
  enteredSafe: boolean;
  recovery: ThreadRecovery;
  /** `operations.status = 'uncertain'` after step 6. */
  uncertainOps: number;
}

/**
 * Step 10 (G3): after an unclean stop the operator hears about it in chat and push, in one post. A group or process
 * that could not be proven ours is said once more, plainly, because it may still be running.
 */
export function postStartupNotice(
  db: Db,
  clock: Clock,
  post: Parameters<typeof postOperator>[0],
  n: StartupNotice,
): void {
  const unproven = n.recovery.stale + n.recovery.staleGroups;
  if (!n.crashStart && unproven === 0) return;
  db.transaction(() => {
    if (n.crashStart) {
      const at = new Date(clock.wallMs()).toISOString().slice(0, 16).replace("T", " ");
      const safeNote = n.enteredSafe
        ? " Three unclean starts in 30 minutes: safe mode, no deliveries until projectd is restarted."
        : "";
      postOperator(post, {
        kind: "notice",
        text:
          `projectd restarted at ${at} UTC after an unclean stop; ${n.recovery.resumed} run(s) resumed, ` +
          `${n.uncertainOps} operation(s) uncertain.${safeNote}`,
      });
    }
    if (unproven > 0) {
      postOperator(post, {
        kind: "notice",
        text:
          `${unproven} process group(s) from before the restart could not be verified as ours and were left alone. ` +
          "Check for stray `pi` or shell processes (`pp doctor`).",
      });
    }
  }).immediate();
}

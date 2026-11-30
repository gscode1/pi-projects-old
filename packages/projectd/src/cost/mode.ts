// `capped` (01 §7, D7, D294). One function, called inside the transaction of every `usage` insert (thread and
// coordinator `turn_end`) and on the tick (the rolling window empties, or the operator raises the cap with
// `pp config set`): it moves `project.capped` with the project guard and posts once when a cap the operator set is
// hit. What a run does about a failing guard is not here: the thread's R7 and the coordinator's K9 read the same guard.

import { writeAudit } from "../audit/audit.ts";
import type { PostContext } from "../inbox/posts.ts";
import { postOperator } from "../inbox/posts.ts";
import { markAdmissible } from "../store/txn.ts";
import { type AdmissionLimits, projectGuard } from "../thread/admission.ts";

export type CostMode = "normal" | "capped";

const usd = (micros: number) => `$${(micros / 1e6).toFixed(2)}`;

interface Decision {
  next: "cap" | "clear" | null;
  capped: boolean;
}

/** What the guard says now, without writing: the tick reads this to avoid a write transaction when nothing moves. */
function decide(db: PostContext["db"], now: number, l: AdmissionLimits): Decision | undefined {
  const row = db.prepare("SELECT capped FROM project WHERE id = 1").get() as { capped: number } | undefined;
  if (row === undefined) return undefined;
  const capped = row.capped === 1;
  const over = !projectGuard(db, now, l);
  return { capped, next: over && !capped ? "cap" : !over && capped ? "clear" : null };
}

/** True when `evaluateCostMode` would write: a cheap read for the tick. */
export function costModeWouldChange(db: PostContext["db"], now: number, l: AdmissionLimits): boolean {
  return (decide(db, now, l)?.next ?? null) !== null;
}

/** The caps that are set, with the window's use, for the one post. */
function capText(db: PostContext["db"], now: number, l: AdmissionLimits): string {
  const u = db
    .prepare(
      `SELECT coalesce(sum(cost_micros), 0) AS micros, coalesce(sum(input_tokens + output_tokens), 0) AS tokens
       FROM usage WHERE at > ?`,
    )
    .get(now - l.windowMs) as { micros: number; tokens: number };
  const parts: string[] = [];
  if (l.projectCapMicros !== undefined) parts.push(`${usd(u.micros)} of ${usd(l.projectCapMicros)}`);
  if (l.projectTokenCap !== undefined) parts.push(`${u.tokens} of ${l.projectTokenCap} tokens`);
  return parts.join(", ");
}

/** Call inside the transaction. Returns the mode after the check. */
export function evaluateCostMode(ctx: PostContext, l: AdmissionLimits): CostMode {
  const { db, clock } = ctx;
  const now = clock.wallMs();
  const d = decide(db, now, l);
  if (d === undefined) return "normal";
  switch (d.next) {
    case "cap":
      db.prepare("UPDATE project SET capped = 1 WHERE id = 1").run();
      writeAudit(db, clock, { actor: "projectd", action: "capped_set", subject: "project" });
      postOperator(ctx, {
        kind: "notice",
        text:
          `The project hit its cost cap (${capText(db, now, l)} in the rolling window): running work stops after ` +
          "its current turn and nothing new starts, the coordinator included, so your messages wait. Raise the cap " +
          "with `pp config set cost.project_cap <usd>` (or `cost.project_token_cap`) to continue.",
      });
      return "capped";
    case "clear":
      db.prepare("UPDATE project SET capped = 0 WHERE id = 1").run();
      writeAudit(db, clock, { actor: "projectd", action: "capped_clear", subject: "project" });
      // Threads that stopped on the cap are `ready` again: admit them now, not at the next tick (D210).
      markAdmissible(db);
      return "normal";
    case null:
      return d.capped ? "capped" : "normal";
  }
}

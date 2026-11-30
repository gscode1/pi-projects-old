// `capped` mode and the 80 % warning (01 §7, D7, D72). One function, called inside the transaction of every `usage`
// insert (thread and coordinator `turn_end`) and on the tick (the rolling window empties, or the operator raises the
// cap): it moves `project.capped` and posts once per change. What a thread or a coordinator run does about a failing
// guard is not here: the thread's R7 and the coordinator's K9 read the same guards.

import { writeAudit } from "../audit/audit.ts";
import type { PostContext } from "../inbox/posts.ts";
import { postOperator } from "../inbox/posts.ts";
import { stampWaitExpiries } from "../mode/fault.ts";
import { markAdmissible } from "../store/txn.ts";
import { projectGuard } from "../thread/admission.ts";
import { cappedUntil, fullness, projectUse } from "./guard.ts";
import type { CostLimits } from "./limits.ts";

/** `meta` key: the 80 % warning was posted for this fill; cleared when use falls back under it. */
const WARNED = "cost_warned";

export type CostMode = "normal" | "capped";

const stamp = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const usd = (micros: number) => `$${(micros / 1e6).toFixed(2)}`;

function usedText(micros: number, tokens: number, l: CostLimits): string {
  const parts = [l.projectCapMicros === undefined ? usd(micros) : `${usd(micros)} of ${usd(l.projectCapMicros)}`];
  if (l.projectTokenCap !== undefined) parts.push(`${tokens} of ${l.projectTokenCap} tokens`);
  return parts.join(", ");
}

/** The text an operator message gets while the reserve is exhausted (01 §5.2, §7). */
export function cappedTemplate(db: PostContext["db"], now: number, l: CostLimits): string {
  const until = cappedUntil(db, now, l);
  return (
    `The project is capped${until === null ? "" : ` until ${stamp(until)}`} and the operator reserve is used up; ` +
    "your message waits. Raise the cap to continue now (`pp config set cost.project_cap <usd>`)."
  );
}

interface Decision {
  next: "cap" | "clear" | "warn" | "rearm" | null;
  capped: boolean;
  use: { micros: number; tokens: number };
  pct: number;
}

/** What the guards say now, without writing: the tick reads this to avoid a write transaction when nothing moves. */
function decide(db: PostContext["db"], now: number, l: CostLimits): Decision | undefined {
  const row = db.prepare("SELECT capped FROM project WHERE id = 1").get() as { capped: number } | undefined;
  if (row === undefined) return undefined;
  const use = projectUse(db, now, l);
  const pct = fullness(use, l) * 100;
  const over = !projectGuard(db, now, l);
  const capped = row.capped === 1;
  const base = { capped, use, pct };
  if (!capped) {
    if (over) return { ...base, next: "cap" };
    const warned = db.prepare("SELECT 1 FROM meta WHERE k = ?").get(WARNED) !== undefined;
    if (pct >= l.warnPct && !warned) return { ...base, next: "warn" };
    if (pct < l.warnPct && warned) return { ...base, next: "rearm" };
    return { ...base, next: null };
  }
  return { ...base, next: !over && pct < l.exitPct ? "clear" : null };
}

/** True when `evaluateCostMode` would write: a cheap read for the tick. */
export function costModeWouldChange(db: PostContext["db"], now: number, l: CostLimits): boolean {
  return (decide(db, now, l)?.next ?? null) !== null;
}

/** Call inside the transaction. Returns the mode after the check. */
export function evaluateCostMode(ctx: PostContext, l: CostLimits): CostMode {
  const { db, clock } = ctx;
  const now = clock.wallMs();
  const d = decide(db, now, l);
  if (d === undefined) return "normal";
  const { use, pct } = d;
  switch (d.next) {
    case "cap": {
      db.prepare("UPDATE project SET capped = 1 WHERE id = 1").run();
      stampWaitExpiries(db, now, l.waitExpiryMs);
      const until = cappedUntil(db, now, l);
      writeAudit(db, clock, {
        actor: "projectd",
        action: "capped_set",
        subject: "project",
        detail: { micros: use.micros, tokens: use.tokens, until },
      });
      postOperator(ctx, {
        kind: "notice",
        text:
          `The project hit its cost cap (${usedText(use.micros, use.tokens, l)} in the last 24 h): capped` +
          `${until === null ? "" : ` until ${stamp(until)}`} or until you raise the cap. Running threads stop at ` +
          "their next turn and nothing new starts; I can still answer you from a small reserve.",
      });
      return "capped";
    }
    case "clear":
      db.prepare("UPDATE project SET capped = 0 WHERE id = 1").run();
      db.prepare("DELETE FROM meta WHERE k = ?").run(WARNED);
      writeAudit(db, clock, { actor: "projectd", action: "capped_clear", subject: "project", detail: { pct } });
      postOperator(ctx, {
        kind: "notice",
        text: `The cost cap no longer applies (${Math.round(pct)} % used): threads and the coordinator run as before.`,
      });
      // Threads that stopped on the cap are `ready` again: admit them now, not at the next tick (D210).
      markAdmissible(db);
      return "normal";
    case "warn":
      db.prepare("INSERT INTO meta (k, v) VALUES (?, '1')").run(WARNED);
      writeAudit(db, clock, { actor: "projectd", action: "cost_warn", subject: "project", detail: { pct } });
      postOperator(ctx, {
        kind: "notice",
        text:
          `Cost warning: ${Math.round(pct)} % of the project cap is used ` +
          `(${usedText(use.micros, use.tokens, l)} in the last 24 h).`,
      });
      return "normal";
    case "rearm":
      db.prepare("DELETE FROM meta WHERE k = ?").run(WARNED);
      return "normal";
    case null:
      return d.capped ? "capped" : "normal";
  }
}

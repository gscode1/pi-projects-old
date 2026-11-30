// The reserve-exhausted answer (01 §7, D63): while the project is `capped` and the reserve guard fails, every queued
// `origin=operator` event gets one persisted template reply naming the cap. The event stays queued and unanswered by
// the coordinator, marked `auto_answered_at`, so it is delivered normally once the cap or the reserve opens.

import { writeAudit } from "../audit/audit.ts";
import type { PostContext } from "../inbox/posts.ts";
import { postOperator } from "../inbox/posts.ts";
import type { CostLimits } from "./limits.ts";
import { cappedTemplate } from "./mode.ts";

/** Call inside a transaction. Returns the event ids answered. */
export function templateAnswerOperatorEvents(ctx: PostContext, l: CostLimits): string[] {
  const { db, clock } = ctx;
  const rows = db
    .prepare(
      `SELECT id FROM events WHERE target = 'coordinator' AND origin = 'operator' AND status = 'queued'
         AND auto_answered_at IS NULL ORDER BY created_at, id`,
    )
    .all() as { id: string }[];
  if (rows.length === 0) return [];
  const now = clock.wallMs();
  const text = cappedTemplate(db, now, l);
  for (const r of rows) {
    postOperator(ctx, { kind: "notice", text, eventId: r.id });
    db.prepare("UPDATE events SET auto_answered_at = ? WHERE id = ?").run(now, r.id);
    writeAudit(db, clock, { actor: "projectd", action: "capped_template", subject: "coordinator", eventId: r.id });
  }
  return rows.map((r) => r.id);
}

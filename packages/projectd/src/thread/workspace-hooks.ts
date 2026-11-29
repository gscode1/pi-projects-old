// The thread transitions that `WorkspaceService` fires (D101): T31 (`int.workspace_ready`), T30
// (`int.workspace_failed`) and T27 by `tm.retention`. Each runs inside the service's transaction, so the workspace row
// and the thread state change together.

import type { Clock } from "../clock/index.ts";
import type { EffectiveConfig } from "../config/load.ts";
import type { IdGen } from "../ids.ts";
import { addHint } from "../inbox/digest.ts";
import { postOperator } from "../inbox/posts.ts";
import type { Db } from "../store/db.ts";
import type { WorkspaceHooks } from "../workspace/service.ts";
import { hasOpenRun } from "../workspace/rows.ts";
import { getThread, transitionThread } from "./state.ts";

export interface ThreadWorkspaceHookDeps {
  clock: Clock;
  ids: IdGen;
  config: EffectiveConfig;
  onOutbound?: () => void;
  /** A worktree became `active`: admission may now take the thread (`int.slot_free` is the same kick). */
  onReady?: () => void;
}

export function threadWorkspaceHooks(d: ThreadWorkspaceHookDeps): WorkspaceHooks {
  const ctx = (db: Db) => ({
    db,
    clock: d.clock,
    ids: d.ids,
    push: d.config.boolean("channels.ntfy.enabled"),
    ...(d.onOutbound === undefined ? {} : { onOutbound: d.onOutbound }),
  });
  return {
    ready(db, threadId) {
      // T31: `queued(workspace_creating)` → `queued`. A thread cancelled meanwhile keeps its state.
      if (getThread(db, threadId)?.state !== "queued") return;
      transitionThread(db, d.clock, { threadId, row: "T31", to: "queued", cause: null });
      d.onReady?.();
    },
    failed(db, threadId, error) {
      const t = getThread(db, threadId);
      if (t?.state !== "queued") return;
      // T30: the brief is never delivered; a later restart (T26) creates the worktree again.
      db.prepare(
        `UPDATE events SET status = 'superseded' WHERE target = ? AND kind = 'brief' AND status IN ('queued', 'delivered')`,
      ).run(threadId);
      transitionThread(db, d.clock, { threadId, row: "T30", to: "failed", cause: "worktree" });
      const text = `t${t.seq} could not start: worktree: ${error.slice(0, 300)}`;
      postOperator(ctx(db), { kind: "notice", text });
      addHint(
        ctx(db),
        { origin: "projectd", threadId, text, flush: "failed" },
        { windowMs: d.config.durationMs("digest.window"), maxHints: d.config.number("digest.max_hints") },
      );
    },
    retentionClose(db, threadId) {
      const t = getThread(db, threadId);
      if (t === undefined || !["done", "failed", "cancelled"].includes(t.state) || hasOpenRun(db, threadId)) {
        return false;
      }
      transitionThread(db, d.clock, { threadId, row: "T27", to: "closed", cause: "retention" });
      return true;
    },
  };
}

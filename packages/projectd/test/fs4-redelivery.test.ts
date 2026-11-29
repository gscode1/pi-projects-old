// M5-5 FS-4 (T1, 06 §2.2): after a crash a redelivery replays tools in a different order and with changed args; an
// identical call finds its recorded result (02 §2) and a changed one is a new operation, never a wrong cached result.
// The dead run held a slot until this row's recovery ended it, so the redelivery is also the first dispatch after it.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ToolArgs } from "@pp/protocol";
import { checklistSet } from "../src/files/checklist.ts";
import { commitDispatch } from "../src/inbox/dispatch.ts";
import { enqueueEvent } from "../src/inbox/events.ts";
import { Operations } from "../src/ops/operations.ts";
import { recoverThreadRuns } from "../src/recover/threads.ts";
import { FakeChildHost } from "../src/testing/fake-child-host.ts";
import { inboxStore } from "./inbox-fixture.ts";

type Items = ToolArgs<"checklist_set">["items"];
const A: Items = [{ text: "read the brief", done: true }];
const B: Items = [{ text: "write the report", done: false }];
const A2: Items = [{ text: "read the brief", done: false }]; // same text, changed args
const ORDERS: readonly (readonly ("A" | "B" | "A2")[])[] = [
  ["B", "A2", "A"],
  ["A2", "B", "A"],
  ["A", "A2", "B"],
  ["B", "A", "A2"],
  ["A2", "A", "B"],
  ["A", "B", "A2"],
];
const ITEMS = { A, B, A2 };

describe("FS-4: a redelivery replays tools in another order with changed args", () => {
  it.each(Array.from({ length: 10 }, (_, i) => i))("order %i of 10", async (trial) => {
    const s = inboxStore();
    const host = new FakeChildHost(s.clock);
    const filesDir = join(s.dir, "files");
    mkdirSync(filesDir);
    const ops = new Operations({ txns: s.txns, clock: s.clock, ids: s.ids });
    const deps = { filesDir, txns: s.txns, clock: s.clock, ids: s.ids, ops, quotaBytes: () => 1 << 26 };

    // Run 1: a live thread run whose dispatch calls `checklist_set` A then B, then the daemon dies before the ack.
    const { threadId, runId } = s.thread(1);
    const res = await host.spawn({
      runId,
      role: "thread",
      threadId,
      argv: [],
      cwd: s.dir,
      env: {},
      agentDir: s.dir,
      sessionDir: s.dir,
    });
    const id = res.identity;
    s.db
      .prepare("UPDATE thread_runs SET pid = ?, pgid = ?, pid_start = ?, os_boot_id = ?, containment = ? WHERE id = ?")
      .run(id.leaderPid, id.pgid, id.leaderStart, id.osBootId, id.containment, runId);
    const brief = s.db.transaction(() => enqueueEvent(s.ctx, { kind: "brief", target: "t1", payload: {} })).immediate();
    const d1 = s.txns.tx("dispatch", () =>
      commitDispatch(s.ctx, { owner: threadId, threadRunId: runId, mode: "initial", eventIds: [brief] }),
    );
    const run1 = { scope: d1.scopeEventId, dispatchId: d1.dispatchId, runGen: d1.runGen };
    expect(checklistSet(deps, threadId, { items: A }, run1)).toEqual({ revision: 1, replayed: false });
    expect(checklistSet(deps, threadId, { items: B }, run1)).toEqual({ revision: 2, replayed: false });

    // Recovery: the run is reaped and ended, its slot freed, the event queued again uncounted, the thread `ready`.
    await recoverThreadRuns({
      db: s.db,
      txns: s.txns,
      clock: s.clock,
      ids: s.ids,
      host,
      graceMs: 10,
      confirmMs: 10,
      deadAfterAttempts: 5,
      agentsDir: s.dir,
    });
    expect(
      s.db.prepare("SELECT count(*) AS n FROM thread_runs WHERE role = 'thread' AND run_state <> 'ended'").get(),
    ).toEqual({ n: 0 });
    expect(s.event(brief)).toMatchObject({ status: "queued", attempts: 0 });

    // Run 2: a new child run takes the same event (same scope) and replays in another order, with A changed.
    const run2Id = s.ids();
    s.db
      .prepare(
        `INSERT INTO thread_runs (id, role, thread_id, run_state, proc_status, agent_dir, daemon_boot_id, started_at)
         VALUES (?, 'thread', ?, 'launching', 'alive', ?, (SELECT max(id) FROM daemon_boots), ?)`,
      )
      .run(run2Id, threadId, join(s.dir, run2Id), s.clock.wallMs());
    const d2 = s.txns.tx("dispatch", () =>
      commitDispatch(s.ctx, { owner: threadId, threadRunId: run2Id, mode: "initial", eventIds: [brief] }),
    );
    expect(d2.scopeEventId).toBe(d1.scopeEventId);
    const run2 = { scope: d2.scopeEventId, dispatchId: d2.dispatchId, runGen: d2.runGen };

    const results = new Map<string, { revision: number; replayed: boolean }>();
    for (const which of ORDERS[trial % ORDERS.length] ?? []) {
      results.set(which, checklistSet(deps, threadId, { items: ITEMS[which] }, run2));
    }
    // Identical to a run-1 call: its own recorded result, not another's. Changed: executed now, once.
    expect(results.get("A")).toEqual({ revision: 1, replayed: true });
    expect(results.get("B")).toEqual({ revision: 2, replayed: true });
    expect(results.get("A2")).toEqual({ revision: 3, replayed: false });
    expect(s.db.prepare("SELECT count(*) AS n FROM operations WHERE tool = 'checklist_set'").get()).toEqual({ n: 3 });
    // Replays changed nothing: the stored checklist is the one executed call's (A2).
    expect(
      JSON.parse(
        (s.db.prepare("SELECT items FROM checklists WHERE owner = ?").get(threadId) as { items: string }).items,
      ),
    ).toEqual(A2);
  });
});

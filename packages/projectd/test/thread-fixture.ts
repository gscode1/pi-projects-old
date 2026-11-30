// A migrated project.db with the project row and one daemon boot, plus helpers to place threads in any state
// (T1 tests of the thread state machine, admission and actor).

import { loadConfig, type EffectiveConfig } from "../src/config/load.ts";
import { PI_CATALOG_PRICES } from "../src/config/pi-catalog.ts";
import { createIdGen, type IdGen } from "../src/ids.ts";
import { type Db, openProjectDb } from "../src/store/db.ts";
import { Txns } from "../src/store/txn.ts";
import { FakeClock } from "../src/testing/clock.ts";
import { createTestProject, type TestProject } from "../src/testing/project.ts";
import type { ThreadState } from "../src/thread/machine.ts";
import { tempDir } from "./helpers.ts";

export interface ThreadStore {
  project: TestProject;
  db: Db;
  clock: FakeClock;
  ids: IdGen;
  txns: Txns;
  config: EffectiveConfig;
  bootId: number;
  /** Inserts thread `t<seq>` in `state`; returns its id. */
  thread(seq: number, o?: ThreadOpts): string;
  state(threadId: string): { state: string; state_cause: string | null; ready_at: number | null };
  audit(action: string): { subject: string | null; detail: Record<string, unknown> }[];
}

export interface ThreadOpts {
  state?: ThreadState;
  type?: "readonly" | "code";
  readyAt?: number | null;
  createdAt?: number;
  /** A `workspaces` row; none by default. */
  workspace?: { kind: "worktree" | "shared" | "none"; status: string; path?: string };
  capRaises?: number;
}

export function threadStore(
  o: { toml?: string; vcs?: "git" | "none"; config?: Record<string, unknown> } = {},
): ThreadStore {
  const project = createTestProject(tempDir("pp-thread-"), {
    ...(o.toml === undefined ? {} : { toml: o.toml }),
    ...(o.config === undefined ? {} : { config: o.config }),
  });
  const clock = new FakeClock({ wallMs: Date.UTC(2026, 10, 29, 12) });
  let seed = 0;
  const ids = createIdGen(clock, () => ((seed = (seed * 9301 + 49297) % 233280), seed / 233280));
  const { db } = openProjectDb(project.paths.projectDb, project.paths.backups, clock);
  db.prepare("INSERT INTO project (id, root, vcs) VALUES (1, ?, ?)").run(project.repo, o.vcs ?? "git");
  const bootId = Number(
    db
      .prepare(
        "INSERT INTO daemon_boots (pid, pid_start, os_boot_id, pkg_version, started_at) VALUES (1, 1, 'b', '0', ?)",
      )
      .run(clock.wallMs()).lastInsertRowid,
  );
  const config = loadConfig({ projectFile: project.paths.configToml, prices: PI_CATALOG_PRICES, env: {} });
  return {
    project,
    db,
    clock,
    ids,
    txns: new Txns(db),
    config,
    bootId,
    thread(seq, t = {}) {
      const id = `t${seq}`;
      const now = clock.wallMs();
      db.prepare(
        `INSERT INTO threads (id, seq, title, type, brief, state, state_since, deadline_ms, ready_at, cap_raises,
           created_at)
         VALUES (?, ?, ?, ?, 'brief', ?, ?, 3600000, ?, ?, ?)`,
      ).run(
        id,
        seq,
        `thread ${seq}`,
        t.type ?? "readonly",
        t.state ?? "queued",
        now,
        t.readyAt === undefined ? null : t.readyAt,
        t.capRaises ?? 0,
        t.createdAt ?? now,
      );
      if (t.workspace !== undefined) {
        db.prepare("INSERT INTO workspaces (thread_id, kind, path, status) VALUES (?, ?, ?, ?)").run(
          id,
          t.workspace.kind,
          t.workspace.path ?? project.repo,
          t.workspace.status,
        );
      }
      return id;
    },
    state: (id) =>
      db.prepare("SELECT state, state_cause, ready_at FROM threads WHERE id = ?").get(id) as ReturnType<
        ThreadStore["state"]
      >,
    audit: (action) =>
      (
        db.prepare("SELECT subject, detail FROM audit WHERE action = ? ORDER BY id").all(action) as {
          subject: string | null;
          detail: string | null;
        }[]
      ).map((r) => ({
        subject: r.subject,
        detail: r.detail === null ? {} : (JSON.parse(r.detail) as Record<string, unknown>),
      })),
  };
}

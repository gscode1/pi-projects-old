// T2 harness for the coordinator actor (M3-7): a real pi 1.7.0 coordinator over pp-faux, spawned through the production
// path (`prepareSpawn`, `LocalChildHost`, `RpcBackend`, the test-build package) by an in-process `CoordinatorActor`
// whose clock is a `FakeClock`: rungs and K8 holds move only when the test advances time and ticks. Scripts ack what
// projectd delivered through pp-faux's `$delivered` args.

import { join } from "node:path";
import type { Script } from "@pp/faux/script";
import { inject, onTestFinished } from "vitest";
import { realClock } from "../src/clock/index.ts";
import { loadConfig } from "../src/config/load.ts";
import { PI_CATALOG_PRICES } from "../src/config/pi-catalog.ts";
import { CoordinatorActor, type CoordState } from "../src/coord/actor.ts";
import type { ThreadToolsWiring } from "../src/coord/thread-tools/index.ts";
import { piEntry, resolvePiRoot } from "../src/host/launch.ts";
import { LocalChildHost } from "../src/host/local.ts";
import { createIdGen, type IdGen } from "../src/ids.ts";
import { acceptOperatorMessage } from "../src/inbox/events.ts";
import { Logger } from "../src/log/logger.ts";
import { Operations } from "../src/ops/operations.ts";
import { RpcBackend } from "../src/rpc/backend.ts";
import { type Db, openProjectDb } from "../src/store/db.ts";
import { Txns } from "../src/store/txn.ts";
import { FakeClock } from "../src/testing/clock.ts";
import { readTestHooks } from "../src/testing/hooks.ts";
import { createTestProject, type TestProject } from "../src/testing/project.ts";
import { BUILD, PI_PIN, PKG_VERSION } from "../src/version.ts";
import { tempDir } from "./helpers.ts";

export interface CoordHarness {
  project: TestProject;
  db: Db;
  clock: FakeClock;
  ids: IdGen;
  actor: CoordinatorActor;
  /** Stores an operator message (02 §7.1 "Operator message in") and kicks the actor; returns its event id. */
  send(text: string): string;
  /** Polls (real time) until `pred` holds, draining the actor's mailbox between polls. */
  until(pred: () => boolean, what: string, timeoutMs?: number): Promise<void>;
  state(): CoordState;
  event(id: string): { status: string; attempts: number; ack_op_id: string | null; available_at: number };
  /** `messages(dir='out')` rows in order. */
  posts(): { author: string; kind: string; text: string; event_id: string | null; op_id: string | null }[];
  dispatches(): { id: string; thread_run_id: string; mode: string; outcome: string | null; delivered: string[] }[];
  audit(action: string): { subject: string | null; detail: Record<string, unknown> }[];
}

/** What a harness hands a test's thread-tool wiring (M4-3). */
export interface HarnessStore {
  db: Db;
  clock: FakeClock;
  ids: IdGen;
  txns: Txns;
  ops: Operations;
  project: TestProject;
}

export async function startCoordinator(
  script: Script,
  toml = "",
  o: { threadTools?: (s: HarnessStore) => ThreadToolsWiring; config?: Record<string, unknown> } = {},
): Promise<CoordHarness> {
  const project = createTestProject(tempDir("pp-coord-"), {
    toml,
    ...(o.config === undefined ? {} : { config: o.config }),
  });
  project.writeScript("coordinator", script);
  const clock = new FakeClock({ wallMs: Date.UTC(2026, 10, 29, 12) });
  const { db } = openProjectDb(project.paths.projectDb, project.paths.backups, clock);
  db.prepare("INSERT INTO project (id, root, vcs) VALUES (1, ?, 'none')").run(project.repo);
  const bootId = Number(
    db
      .prepare(
        "INSERT INTO daemon_boots (pid, pid_start, os_boot_id, pkg_version, started_at) VALUES (?, 1, 'b', ?, ?)",
      )
      .run(process.pid, PKG_VERSION, clock.wallMs()).lastInsertRowid,
  );
  const config = loadConfig({ projectFile: project.paths.configToml, prices: PI_CATALOG_PRICES, env: {} });
  const ids = createIdGen(clock);
  const txns = new Txns(db);
  const host = new LocalChildHost({ entry: piEntry(resolvePiRoot()), clock: realClock, pollMs: 50 });
  const hooks = readTestHooks(project.env);
  const log = new Logger({ clock, level: "warn", sinks: [], pid: process.pid, bootId: "b", component: "test" });
  const ops = new Operations({ txns, clock, ids });
  const threadTools = o.threadTools?.({ db, clock, ids, txns, ops, project });
  const actor = new CoordinatorActor({
    db,
    txns,
    clock,
    ids,
    ops,
    config,
    host,
    paths: project.paths,
    root: project.repo,
    bootId,
    spawn: {
      piAgentDir: project.piAgentDir,
      ppPackage: inject("piPackageEntry"),
      processEnv: project.env,
      auth: { authSource: "auth.json" },
      test: { testExtensions: hooks.testExtensions, fauxDir: hooks.fauxDir },
    },
    makeBackend: (res, runId) =>
      new RpcBackend({
        child: res,
        clock,
        rpcLog: join(project.paths.logs, `rpc-${runId}.jsonl`),
        stderrLog: { path: join(project.paths.logs, `child-${runId}.stderr`), maxBytes: 1 << 20 },
      }),
    expect: { pkgVersion: PKG_VERSION, piVersion: PI_PIN, build: BUILD },
    onOutbound: () => undefined,
    log,
    ...(threadTools === undefined ? {} : { threadTools }),
  });
  onTestFinished(async () => {
    await actor.stop();
    db.close();
  });

  const h: CoordHarness = {
    project,
    db,
    clock,
    ids,
    actor,
    send(text) {
      const r = db
        .transaction(() => acceptOperatorMessage({ db, clock, ids }, { channel: "cli", externalId: ids(), text }))
        .immediate();
      actor.kick();
      return r.eventId;
    },
    async until(pred, what, timeoutMs = 20_000) {
      // `timeoutMs` bounds a stall, not the whole wait: every audit row or state change (a spawn that finished, a
      // failure recorded) restarts it, so a loaded machine that spawns pi slowly does not fail a multi-spawn case.
      const progress = () =>
        `${h.state()}:${(db.prepare("SELECT coalesce(max(id), 0) AS n FROM audit").get() as { n: number }).n}`;
      let seen = progress();
      let end = realClock.monotonicMs() + timeoutMs;
      for (;;) {
        await actor.drain();
        if (pred()) return;
        const now = progress();
        if (now !== seen) {
          seen = now;
          end = realClock.monotonicMs() + timeoutMs;
        }
        if (realClock.monotonicMs() > end) {
          throw new Error(
            `timed out waiting for ${what}; coordinator ${h.state()}; posts ${JSON.stringify(h.posts())}`,
          );
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    },
    state: () => actor.state(),
    event: (id) =>
      db.prepare("SELECT status, attempts, ack_op_id, available_at FROM events WHERE id = ?").get(id) as ReturnType<
        CoordHarness["event"]
      >,
    posts: () =>
      db
        .prepare("SELECT author, kind, text, event_id, op_id FROM messages WHERE dir = 'out' ORDER BY id")
        .all() as ReturnType<CoordHarness["posts"]>,
    dispatches: () =>
      (
        db.prepare("SELECT id, thread_run_id, mode, outcome FROM dispatches ORDER BY run_gen").all() as Omit<
          ReturnType<CoordHarness["dispatches"]>[number],
          "delivered"
        >[]
      ).map((d) => ({
        ...d,
        delivered: (
          db.prepare("SELECT event_id FROM deliveries WHERE dispatch_id = ? ORDER BY rowid").all(d.id) as {
            event_id: string;
          }[]
        ).map((r) => r.event_id),
      })),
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
  return h;
}

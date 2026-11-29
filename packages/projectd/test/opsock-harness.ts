// Shared setup for the operator-socket tests: a project store, an `OperatorSocket` on a temp path, posts written as
// projectd's reply path would write them, and the probe client bundled for runs in other processes.

import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { OperatorClient } from "@pp/cli/client";
import { realClock, type Clock } from "../src/clock/index.ts";
import { createIdGen, type IdGen } from "../src/ids.ts";
import { coreMethods, type LiveChildren, OperatorSocket, type MethodTable } from "../src/opsock/index.ts";
import { type ProcessTable, systemProcessTable } from "../src/os/proc.ts";
import { type Db, openProjectDb } from "../src/store/db.ts";
import { tempDir } from "./helpers.ts";

export const NO_CHILDREN: LiveChildren = { pids: new Set(), pgids: new Set(), shellPgids: new Set() };

export interface OpsockFixture {
  dir: string;
  db: Db;
  ids: IdGen;
  clock: Clock;
  sock: OperatorSocket;
  socketPath: string;
  /** Mutable: what `liveChildren()` returns on the next `hello`. */
  live: { current: LiveChildren };
  connect(opts?: { pid?: number }): Promise<OperatorClient>;
  /** A `messages(dir='out')` row, committed like a `reply` (02 §1.3); returns its id. */
  post(text: string): string;
}

export async function opsockFixture(
  opts: { clock?: Clock; procs?: ProcessTable; methods?: MethodTable; dir?: string } = {},
): Promise<OpsockFixture> {
  const dir = opts.dir ?? tempDir("pp-ops-");
  const clock = opts.clock ?? realClock;
  const db = openProjectDb(join(dir, "project.db"), join(dir, "backups"), clock).db;
  onTestFinished(() => {
    db.close();
  });
  const ids = createIdGen(clock);
  // The socket's own dir under a temp dir, as with `--socket`: only that dir is projectd's.
  const runDir = join(dir, "run");
  mkdirSync(runDir, { mode: 0o700 });
  chmodSync(runDir, 0o700);
  const socketPath = join(runDir, "p1", "op.sock");
  const live = { current: NO_CHILDREN };
  const sock = await OperatorSocket.open({
    socketPath,
    ownedDirs: [join(runDir, "p1")],
    deps: { db, clock, ids, projectId: "p1" },
    methods: opts.methods ?? coreMethods(),
    server: { root: "/work/p1", pkgVersion: "0.0.0", piVersion: "1.7.0", build: "test" },
    procs: opts.procs ?? systemProcessTable,
    liveChildren: () => live.current,
  });
  onTestFinished(() => sock.close());
  return {
    dir,
    db,
    ids,
    clock,
    sock,
    socketPath,
    live,
    async connect(o = {}) {
      const c = await OperatorClient.connect({ socketPath, client: "pp/test", ...o });
      onTestFinished(() => c.close());
      return c;
    },
    post(text) {
      const id = db
        .transaction(() => {
          const id = ids();
          db.prepare(
            `INSERT INTO messages (id, dir, channel, author, kind, text, created_at)
             VALUES (?, 'out', 'cli', 'coordinator', 'chat', ?, ?)`,
          ).run(id, text, clock.wallMs());
          return id;
        })
        .immediate();
      sock.notifyOutbound();
      return id;
    },
  };
}

/** Bundles test/fixtures/opsock-probe.ts (with `pp/client`) into `dir`; returns the script path. */
export async function bundleProbe(dir: string): Promise<string> {
  const { build } = await import("esbuild");
  const outfile = join(dir, "opsock-probe.mjs");
  await build({
    entryPoints: [new URL("./fixtures/opsock-probe.ts", import.meta.url).pathname],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    logLevel: "silent",
  });
  return outfile;
}

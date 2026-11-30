// T2 harness (06 §2): a real pi 1.7.0 child over pp-faux, spawned through the production path: `createTestProject`,
// `prepareSpawn` with the test hooks (`-e pp-faux`, staged script), `LocalChildHost` and `RpcBackend`. The pi package
// is a no-op stand-in until M3, so role tools do not exist yet; built-in tools do.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Script } from "@pp/faux/script";
import { onTestFinished } from "vitest";
import type { BackendEvent } from "../src/backend/types.ts";
import { realClock } from "../src/clock/index.ts";
import { piEntry, resolvePiRoot, ROLE_TOOLS } from "../src/host/launch.ts";
import { LocalChildHost } from "../src/host/local.ts";
import { prepareSpawn } from "../src/host/spawn-spec.ts";
import type { SpawnResult } from "../src/host/types.ts";
import { RpcBackend } from "../src/rpc/backend.ts";
import { ChildSignals } from "../src/rpc/signals.ts";
import { readTestHooks } from "../src/testing/hooks.ts";
import { createTestProject, FAUX_MODEL, type TestProject } from "../src/testing/project.ts";
import { tempDir } from "./helpers.ts";

export interface T2Child {
  project: TestProject;
  runId: string;
  res: SpawnResult;
  backend: RpcBackend;
  signals: ChildSignals;
  /** Every event with its real monotonic time. */
  events: { at: number; e: BackendEvent }[];
  rpcLog: string;
  waitFor(pred: (e: BackendEvent) => boolean, timeoutMs?: number, from?: number): Promise<BackendEvent>;
  kill(): Promise<void>;
}

let runSeq = 0;
const exempt = new Set<string>([...ROLE_TOOLS.coordinator, ...ROLE_TOOLS.readonly, ...ROLE_TOOLS.code]);

/** A `code` thread `t1` with `script`, in a fresh test project (or `project`, for a respawn). */
export async function startChild(
  script: Script | undefined,
  opts: {
    project?: TestProject;
    /** `<provider>/<id>`; default pp-faux's (a test that brings its own `models.json`). */ model?: string;
    sessionFile?: string;
  } = {},
): Promise<T2Child> {
  const project = opts.project ?? createTestProject(tempDir("pp-t2-"));
  if (script !== undefined) project.writeScript("t1", script);
  const pkg = join(project.dir, "pkg.mjs");
  writeFileSync(pkg, "export default function () {}\n");
  const runId = `01T2RUN${++runSeq}`;
  const spec = await prepareSpawn(
    {
      runId,
      role: "thread",
      threadId: "th1",
      threadSeq: 1,
      threadType: "code",
      cwd: project.repo,
      paths: project.paths,
      piAgentDir: project.piAgentDir,
      ppPackage: pkg,
      model: opts.model ?? FAUX_MODEL,
      processEnv: project.env,
      auth: { authSource: "auth.json" },
      ...(opts.sessionFile === undefined ? {} : { sessionFile: opts.sessionFile }),
    },
    readTestHooks(project.env),
  );
  const host = new LocalChildHost({ entry: piEntry(resolvePiRoot()), clock: realClock, pollMs: 50 });
  const res = await host.spawn(spec);
  const rpcLog = join(project.paths.logs, `rpc-${runId}.jsonl`);
  const backend = new RpcBackend({
    child: res,
    clock: realClock,
    rpcLog,
    stderrLog: { path: join(project.paths.logs, `child-${runId}.stderr`), maxBytes: 1 << 20 },
  });
  const signals = new ChildSignals(realClock, exempt);
  const events: { at: number; e: BackendEvent }[] = [];
  const waiters: { pred: (e: BackendEvent) => boolean; resolve: (e: BackendEvent) => void }[] = [];
  backend.onEvent((e) => {
    signals.apply(e);
    events.push({ at: realClock.monotonicMs(), e });
    for (const w of [...waiters]) {
      if (w.pred(e)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(e);
      }
    }
  });
  const kill = async () => {
    await host.killTree(res.identity, [], { graceMs: 2000 });
    await host.reap(res.identity, [], { timeoutMs: 5000 });
  };
  onTestFinished(kill);
  return {
    project,
    runId,
    res,
    backend,
    signals,
    events,
    rpcLog,
    kill,
    waitFor(pred, timeoutMs = 20_000, from = 0) {
      const seen = events.slice(from).find((x) => pred(x.e));
      if (seen !== undefined) return Promise.resolve(seen.e);
      return new Promise((resolve, reject) => {
        const w = { pred, resolve };
        const timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(w), 1);
          reject(new Error(`T2: event not seen in ${timeoutMs} ms; stderr: ${backend.stderrTail().slice(-500)}`));
        }, timeoutMs);
        w.resolve = (e) => {
          clearTimeout(timer);
          resolve(e);
        };
        waiters.push(w);
      });
    },
  };
}

/** Event types without consecutive `activity` repeats (streaming deltas arrive in random chunk counts, S1). */
export function eventTypes(events: readonly { e: BackendEvent }[]): string[] {
  const out: string[] = [];
  for (const { e } of events) {
    const t = e.type === "activity" ? `activity:${e.piType}` : e.type;
    if (t !== out.at(-1) || !t.startsWith("activity:message_update")) out.push(t);
  }
  return out;
}

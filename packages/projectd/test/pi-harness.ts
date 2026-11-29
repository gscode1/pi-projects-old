// T2 harness for the agent channel: a real pi 1.7.0 child with the test-build pi package (`piPackageEntry`) over
// pp-faux, spawned through the production path (`createTestProject`, `prepareSpawn` with the test hooks,
// `LocalChildHost`, `RpcBackend`), plus projectd's `AgentChannel` on its agent stream. Unlike t2-harness.ts (whose
// package is a no-op stand-in), the child here waits for `welcome`, so each test runs the handshake.

import { join } from "node:path";
import type { Script } from "@pp/faux/script";
import { inject, onTestFinished } from "vitest";
import { AgentChannel } from "../src/agent/channel.ts";
import type { BackendEvent } from "../src/backend/types.ts";
import { realClock } from "../src/clock/index.ts";
import { piEntry, resolvePiRoot } from "../src/host/launch.ts";
import { LocalChildHost } from "../src/host/local.ts";
import { prepareSpawn } from "../src/host/spawn-spec.ts";
import type { ExitInfo, SpawnResult } from "../src/host/types.ts";
import { RpcBackend } from "../src/rpc/backend.ts";
import { readTestHooks } from "../src/testing/hooks.ts";
import { createTestProject, FAUX_MODEL, type TestProject } from "../src/testing/project.ts";
import { tempDir } from "./helpers.ts";

export interface PiChild {
  project: TestProject;
  runId: string;
  /** The host that spawned the child (its D70 (c-mac) observations are per instance). */
  host: LocalChildHost;
  agentDir: string;
  res: SpawnResult;
  channel: AgentChannel;
  backend: RpcBackend;
  /** Backend events with their real monotonic time. */
  events: { at: number; e: BackendEvent }[];
  /** Resolves with the exit and the monotonic time it was seen. */
  exit: Promise<ExitInfo & { t: number }>;
}

export interface SpawnPiOptions {
  /** Replaces the `--tools` value; it must match the role tools `welcome.tool_names` registers (03 §1.6 check 3). */
  tools?: readonly string[];
  script?: Script;
  /** More test extensions (absolute paths) after pp-faux, via `PP_TEST_EXTENSIONS`. */
  extensions?: readonly string[];
  /** Called right after spawn, before any frame is read (e.g. to pause the agent stream). */
  beforeRead?: (res: SpawnResult) => void;
  /** A `code` thread `t1` (`sessions/threads/th1`) instead of the coordinator. */
  codeThread?: boolean;
}

let runSeq = 0;

/** A coordinator child (`sessions/coordinator/1`), or a `code` thread, in a fresh test project. */
export async function spawnPi(o: SpawnPiOptions = {}): Promise<PiChild> {
  const project = createTestProject(tempDir("pp-t2-"));
  if (o.script !== undefined) project.writeScript(o.codeThread === true ? "t1" : "coordinator", o.script);
  const env = { ...project.env, PP_TEST_EXTENSIONS: ["pp-faux", ...(o.extensions ?? [])].join(",") };
  const runId = `01AGENTCH${++runSeq}`;
  const role =
    o.codeThread === true
      ? ({ role: "thread", threadId: "th1", threadSeq: 1, threadType: "code" } as const)
      : ({ role: "coordinator", coordinatorGen: 1 } as const);
  const spec = await prepareSpawn(
    {
      runId,
      ...role,
      cwd: project.repo,
      paths: project.paths,
      piAgentDir: project.piAgentDir,
      ppPackage: inject("piPackageEntry"),
      model: FAUX_MODEL,
      processEnv: env,
      auth: { authSource: "auth.json" },
    },
    readTestHooks(env),
  );
  if (o.tools !== undefined) spec.argv[spec.argv.indexOf("--tools") + 1] = o.tools.join(",");
  const host = new LocalChildHost({ entry: piEntry(resolvePiRoot()), clock: realClock, pollMs: 50 });
  const res = await host.spawn(spec);
  onTestFinished(async () => {
    await host.killTree(res.identity, [], { graceMs: 2000 });
    await host.reap(res.identity, [], { timeoutMs: 5000 });
  });
  o.beforeRead?.(res);
  const backend = new RpcBackend({
    child: res,
    clock: realClock,
    rpcLog: join(project.paths.logs, `rpc-${runId}.jsonl`),
    stderrLog: { path: join(project.paths.logs, `child-${runId}.stderr`), maxBytes: 1 << 20 },
  });
  const events: { at: number; e: BackendEvent }[] = [];
  backend.onEvent((e) => events.push({ at: realClock.monotonicMs(), e }));
  return {
    project,
    runId,
    host,
    agentDir: spec.agentDir,
    res,
    channel: new AgentChannel(res.agent),
    backend,
    events,
    exit: res.exited.then((e) => ({ ...e, t: realClock.monotonicMs() })),
  };
}

/** Polls the backend events for `pred` and returns the event's monotonic time. */
export async function waitEvent(pc: PiChild, pred: (e: BackendEvent) => boolean, timeoutMs: number): Promise<number> {
  const end = realClock.monotonicMs() + timeoutMs;
  for (;;) {
    const hit = pc.events.find((x) => pred(x.e));
    if (hit !== undefined) return hit.at;
    if (realClock.monotonicMs() > end) {
      throw new Error(`event not seen; stderr: ${pc.backend.stderrTail().slice(-500)}`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

// T2 harness for the agent channel: a real pi 1.7.0 child with the test-build pi package (`piPackageEntry`) over
// pp-faux, spawned through the production path (`createTestProject`, `prepareSpawn` with the test hooks,
// `LocalChildHost`, `RpcBackend`), plus projectd's `AgentChannel` on its agent stream. Unlike t2-harness.ts (whose
// package is a no-op stand-in), the child here waits for `welcome`, so each test runs the handshake.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Script } from "@pp/faux/script";
import { inject, onTestFinished } from "vitest";
import { AgentChannel } from "../src/agent/channel.ts";
import type { BackendEvent } from "../src/backend/types.ts";
import { realClock } from "../src/clock/index.ts";
import { piEntry, resolvePiRoot } from "../src/host/launch.ts";
import { LocalChildHost } from "../src/host/local.ts";
import { prepareSpawn } from "../src/host/spawn-spec.ts";
import type { EnvInput } from "../src/host/launch.ts";
import type { ExitInfo, SpawnResult, SpawnSpec, ThreadType } from "../src/host/types.ts";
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
  /** What the child was launched with (03 §1.6: `launchContract(spec, model)`). */
  spec: SpawnSpec;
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
  /** Called before the spawn (e.g. to write repo files pi must not load itself). */
  beforeSpawn?: (project: TestProject) => void;
  /** Called right after spawn, before any frame is read (e.g. to pause the agent stream). */
  beforeRead?: (res: SpawnResult) => void;
  /** A `code` thread `t1` (`sessions/threads/th1`) instead of the coordinator (same as `thread: "code"`). */
  codeThread?: boolean;
  /** A thread `t1` (`sessions/threads/th1`) of this type instead of the coordinator. */
  thread?: ThreadType;
  /** Edits the child's `settings.json` before spawn (e.g. small compaction limits for S13). */
  settings?: (s: Record<string, unknown>) => void;
  /** Extra keys in projectd's env (the child gets the 03 §1.4 allowlist of it). */
  env?: Record<string, string>;
  /** `auth.source` (D33); default `auth.json`. */
  auth?: EnvInput;
  /** `threads.ssh_agent` and `threads.bash_env_passthrough` (D274); applied to a `code` thread only. */
  codeEnv?: { sshAgent: boolean; bashPassthrough: readonly string[] };
}

let runSeq = 0;

/** A coordinator child (`sessions/coordinator/1`), or a thread, in a fresh test project. */
export async function spawnPi(o: SpawnPiOptions = {}): Promise<PiChild> {
  const project = createTestProject(tempDir("pp-t2-"));
  const threadType = o.thread ?? (o.codeThread === true ? "code" : undefined);
  if (o.script !== undefined) project.writeScript(threadType === undefined ? "coordinator" : "t1", o.script);
  o.beforeSpawn?.(project);
  const env = {
    ...project.env,
    ...o.env,
    PP_TEST_EXTENSIONS: ["pp-faux", ...(o.extensions ?? [])].join(","),
  };
  const runId = `01AGENTCH${++runSeq}`;
  const role =
    threadType === undefined
      ? ({ role: "coordinator", coordinatorGen: 1 } as const)
      : ({ role: "thread", threadId: "th1", threadSeq: 1, threadType } as const);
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
      auth: o.auth ?? { authSource: "auth.json" },
      ...(o.codeEnv === undefined ? {} : { codeEnv: o.codeEnv }),
    },
    readTestHooks(env),
  );
  if (o.settings !== undefined) {
    const file = join(spec.agentDir, "settings.json");
    const settings = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    o.settings(settings);
    writeFileSync(file, JSON.stringify(settings));
  }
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
    spec,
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

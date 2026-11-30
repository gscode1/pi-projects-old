// The spawn path up to `ChildHost.spawn`: agent dir, session dir, argv and env of one child (03 §1.2-§1.4, 02 §6.1,
// §6.3), returned as a `SpawnSpec`. In a test build it also adds the `PP_TEST_EXTENSIONS` extensions with `-e` and
// stages the owner's pp-faux script and cursor into the agent dir (04 §8.2, D78); a release build cannot reach either
// (D53): the code sits inside `if (__PP_TEST__)` and the release bundle drops it.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { StatePaths } from "../store/layout.ts";
import { buildArgv, buildChildEnv, childSettings, type EnvInput, launchRole, prepareAgentDir } from "./launch.ts";
import type { Role, SpawnSpec, ThreadType } from "./types.ts";

export interface SpawnInput {
  runId: string;
  role: Role;
  /** Threads only. `threadSeq` names the pp-faux owner `t<seq>` in test builds. */
  threadId?: string;
  threadSeq?: number;
  threadType?: ThreadType;
  /** Coordinator only: the rotation generation (`sessions/coordinator/<gen>/`, 02 §6.1). */
  coordinatorGen?: number;
  cwd: string;
  paths: StatePaths;
  /** The operator's pi agent dir (`operatorPiAgentDir`). */
  piAgentDir: string;
  /** The pi package's entry, loaded with `-e` in every child. */
  ppPackage: string;
  /** `<provider>/<id>` from the model map. */
  model: string;
  /** projectd's own env; the child gets the 03 §1.4 allowlist of it. */
  processEnv: Readonly<Record<string, string | undefined>>;
  auth: EnvInput;
  /**
   * `threads.ssh_agent` and `threads.bash_env_passthrough` (D274). Applied to `code` threads only: the coordinator and
   * readonly threads never get the agent socket or the passthrough names, whatever is configured.
   */
  codeEnv?: { sshAgent: boolean; bashPassthrough: readonly string[] };
  /** `--session <file>` for a resume. */
  sessionFile?: string;
}

/** Test-build hooks of the spawn path (`readTestHooks`, 04 §8.2). Ignored by a release build. */
export interface TestSpawnHooks {
  testExtensions: readonly string[];
  fauxDir: string | undefined;
  /** `PP_TEST_CHAOS_DIR`: one pp-chaos plan per owner (D232). */
  chaosDir?: string | undefined;
}

export function sessionDirOf(i: Pick<SpawnInput, "role" | "threadId" | "coordinatorGen" | "paths">): string {
  if (i.role === "coordinator") return join(i.paths.sessions, "coordinator", String(i.coordinatorGen ?? 1));
  if (i.threadId === undefined) throw new RangeError("a thread needs a thread id");
  return join(i.paths.sessions, "threads", i.threadId);
}

export async function prepareSpawn(i: SpawnInput, test?: TestSpawnHooks): Promise<SpawnSpec> {
  const role = launchRole(i.role, i.threadType);
  const agentDir = join(i.paths.agents, i.runId);
  const sessionDir = sessionDirOf(i);
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  prepareAgentDir({
    agentDir,
    piAgentDir: i.piAgentDir,
    settings: childSettings(i.model, { shortRetries: __PP_TEST__ }),
  });
  let testExtensions: readonly string[] = [];
  if (__PP_TEST__) {
    if (test !== undefined) {
      testExtensions = test.testExtensions;
      const owner = i.role === "coordinator" ? "coordinator" : (`t${i.threadSeq ?? 0}` as const);
      if (test.fauxDir !== undefined) {
        const { stageFauxScript } = await import("@pp/faux/placement");
        stageFauxScript({ fauxDir: test.fauxDir, stateDir: i.paths.stateDir, owner, agentDir });
      }
      if (test.chaosDir !== undefined) {
        const { stageChaosPlan } = await import("@pp/chaos/placement");
        stageChaosPlan({ chaosDir: test.chaosDir, stateDir: i.paths.stateDir, owner, agentDir });
      }
    }
  }
  const spec: SpawnSpec = {
    runId: i.runId,
    role: i.role,
    argv: buildArgv({
      role,
      ppPackage: i.ppPackage,
      testExtensions,
      agentDir,
      sessionDir,
      ...(i.sessionFile === undefined ? {} : { sessionFile: i.sessionFile }),
    }),
    cwd: i.cwd,
    env: buildChildEnv(
      i.processEnv,
      i.role === "thread" && i.threadType === "code" && i.codeEnv !== undefined ? { ...i.auth, ...i.codeEnv } : i.auth,
    ),
    agentDir,
    sessionDir,
  };
  if (i.threadId !== undefined) spec.threadId = i.threadId;
  if (i.threadType !== undefined) spec.threadType = i.threadType;
  return spec;
}

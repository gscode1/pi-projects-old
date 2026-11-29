// `createTestProject` (04 §8.5): the throwaway project every T2 test starts from until `pp eval` exists (M6). It writes
// the registry row, the state dir and a `config.toml` with a faux model map, plus the test hooks a test-build projectd
// and spawn path read (04 §8.2): `PP_TEST_FAUX_DIR`, `PP_TEST_EXTENSIONS=pp-faux` and, on request, `PP_CLOCK`.
// Everything lives under `dir`, including HOME and the XDG dirs; the operator's real `~/.pi/agent` is never touched.

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FauxOwner } from "@pp/faux/placement";
import type { Script } from "@pp/faux/script";
import { type Clock, realClock } from "../clock/index.ts";
import { openIndexDb } from "../store/db.ts";
import { dataRoot, ensureStateDirs, type StatePaths, statePaths } from "../store/layout.ts";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ project");

/** pp-faux's provider and default model (`@pp/faux` stream.ts). */
export const FAUX_MODEL = "pp-faux/faux-1";

export interface TestProjectConfig {
  projectId?: string;
  /** Model map for every role; defaults to pp-faux's model. */
  model?: string;
  /** Extra TOML appended to the generated `config.toml`. */
  toml?: string;
  /** Sets `PP_CLOCK=file:<dir>/clock.jsonl` in `env` (04 §8.1). */
  lockstepClock?: boolean;
  clock?: Clock;
}

export interface TestProject {
  dir: string;
  projectId: string;
  /** The project root (a plain dir with a README; `vcs = 'none'`). */
  repo: string;
  paths: StatePaths;
  /** projectd's env for this project: temp HOME and XDG dirs, PATH, and the test hooks. */
  env: Record<string, string>;
  /** `PP_TEST_FAUX_DIR`. */
  fauxDir: string;
  /** The temp HOME's pi agent dir, holding an empty `auth.json` that each agent dir links to (D14). */
  piAgentDir: string;
  /** The `PP_CLOCK` file, when `lockstepClock` was set. */
  clockFile?: string;
  /** Registers `owner`'s pp-faux script (04 §8.2: `coordinator.json`, `t<seq>.json`). */
  writeScript(owner: FauxOwner, script: Script): void;
}

/** Unpriced models need both token caps (D7); pp-faux's model is unpriced. */
function configToml(model: string, extra: string): string {
  return [
    "[models.default]",
    `coordinator = ${JSON.stringify(model)}`,
    `readonly = ${JSON.stringify(model)}`,
    `code = ${JSON.stringify(model)}`,
    "",
    "[cost]",
    "project_token_cap = 10000000",
    "thread_token_cap = 2000000",
    "",
    extra,
  ].join("\n");
}

export function createTestProject(dir: string, config: TestProjectConfig = {}): TestProject {
  const projectId = config.projectId ?? "t2";
  const clock = config.clock ?? realClock;
  const home = join(dir, "home");
  const piAgentDir = join(home, ".pi", "agent");
  mkdirSync(piAgentDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(piAgentDir, "auth.json"), "{}\n", { mode: 0o600 });
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "README.md"), "# test project\n");
  const fauxDir = join(dir, "faux");
  mkdirSync(fauxDir, { recursive: true });

  const env: Record<string, string> = {
    HOME: home,
    XDG_DATA_HOME: join(dir, "data"),
    XDG_CONFIG_HOME: join(dir, "config"),
    PP_TEST_FAUX_DIR: fauxDir,
    PP_TEST_EXTENSIONS: "pp-faux",
  };
  for (const k of ["PATH", "TMPDIR", "LANG"]) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  let clockFile: string | undefined;
  if (config.lockstepClock === true) {
    clockFile = join(dir, "clock.jsonl");
    writeFileSync(clockFile, "");
    env["PP_CLOCK"] = `file:${clockFile}`;
  }

  const paths = statePaths(dataRoot(env), projectId);
  ensureStateDirs(paths);
  chmodSync(paths.dataRoot, 0o700);
  writeFileSync(paths.configToml, configToml(config.model ?? FAUX_MODEL, config.toml ?? ""), { mode: 0o600 });
  const index = openIndexDb(paths.indexDb, clock);
  try {
    index
      .prepare("INSERT INTO projects (id, root, state_dir, vcs, created_at) VALUES (?, ?, ?, 'none', ?)")
      .run(projectId, repo, paths.stateDir, clock.wallMs());
  } finally {
    index.close();
  }

  const project: TestProject = {
    dir,
    projectId,
    repo,
    paths,
    env,
    fauxDir,
    piAgentDir,
    writeScript(owner, script) {
      writeFileSync(join(fauxDir, `${owner}.json`), JSON.stringify(script));
    },
  };
  if (clockFile !== undefined) project.clockFile = clockFile;
  return project;
}

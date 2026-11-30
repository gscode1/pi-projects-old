// `createTestProject` (04 §8.5): the throwaway project every T2 test starts from until `pp eval` exists (M6). It writes
// the registry row, the state dir and a `config.toml` with a faux model map, plus the test hooks a test-build projectd
// and spawn path read (04 §8.2): `PP_TEST_FAUX_DIR`, `PP_TEST_EXTENSIONS=pp-faux` and, on request, `PP_CLOCK`.
// Everything lives under `dir`, including HOME and the XDG dirs; the operator's real `~/.pi/agent` is never touched.

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify as toToml } from "smol-toml";
import type { ChaosPlan } from "@pp/chaos/plan";
import type { FauxOwner } from "@pp/faux/placement";
import type { Script } from "@pp/faux/script";
import { type Clock, realClock } from "../clock/index.ts";
import { openIndexDb } from "../store/db.ts";
import { dataRoot, ensureStateDirs, type StatePaths, statePaths } from "../store/layout.ts";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ project");

/** pp-faux's provider and default model (`@pp/faux` stream.ts). */
export const FAUX_MODEL = "pp-faux/faux-1";

export type ModelRole = "coordinator" | "readonly" | "code";

export interface TestProjectConfig {
  projectId?: string;
  /** Model map for every role; defaults to pp-faux's model. */
  model?: string;
  /** Per-role models (`provider/model`) over `model`: T3 binds a real model per role (06 §4.1). */
  models?: Partial<Record<ModelRole, string>>;
  /** `models.thinking.<role>` (01 §3.2). */
  thinking?: Partial<Record<ModelRole, string>>;
  /** Config overrides, merged table by table over the generated base (so a scenario may set `cost.project_cap`). */
  config?: Record<string, unknown>;
  /** Extra TOML appended to the generated `config.toml`; must not repeat a table `config` or the base defines. */
  toml?: string;
  /** The registry's `vcs` for the project root; default `none`. */
  vcs?: "git" | "none";
  /** False: no pp-faux hooks in `env` (`PP_TEST_FAUX_DIR`, `PP_TEST_EXTENSIONS`): the children run a real provider. */
  faux?: boolean;
  /** True: the children also load pp-chaos (`PP_TEST_EXTENSIONS`, `PP_TEST_CHAOS_DIR`, D232); plans via `writeChaos`. */
  chaos?: boolean;
  /** Names of process env vars copied into `env` when set (proxy and CA settings for a real provider; never keys). */
  passEnv?: readonly string[];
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
  /** `PP_TEST_CHAOS_DIR`, when `chaos` was set. */
  chaosDir?: string;
  /** Registers `owner`'s pp-chaos plan (`coordinator.json`, `t<seq>.json`, D232). */
  writeChaos(owner: FauxOwner, plan: ChaosPlan): void;
  /** Registers `owner`'s pp-faux script (04 §8.2: `coordinator.json`, `t<seq>.json`). */
  writeScript(owner: FauxOwner, script: Script): void;
}

const isTable = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function merge(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const b = out[k];
    out[k] = isTable(b) && isTable(v) ? merge(b, v) : v;
  }
  return out;
}

/** The token caps keep pp-faux's unpriced model bounded in tests; dollar caps are off unless a test sets them (D275). */
function configToml(c: TestProjectConfig): string {
  const model = c.model ?? FAUX_MODEL;
  const roles = ["coordinator", "readonly", "code"] as const;
  const base: Record<string, unknown> = {
    models: {
      default: Object.fromEntries(roles.map((r) => [r, c.models?.[r] ?? model])),
      ...(c.thinking === undefined ? {} : { thinking: c.thinking }),
    },
    cost: { project_token_cap: 10_000_000, thread_token_cap: 2_000_000 },
  };
  return `${toToml(c.config === undefined ? base : merge(base, c.config))}\n${c.toml ?? ""}`;
}

/** Every project made in this worker: the T2 after-each M-INV check (`test/m-inv.ts`) walks the new ones. */
export const createdProjects: TestProject[] = [];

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
    ...(config.faux === false ? {} : { PP_TEST_FAUX_DIR: fauxDir }),
  };
  const extensions = [...(config.faux === false ? [] : ["pp-faux"]), ...(config.chaos === true ? ["pp-chaos"] : [])];
  if (extensions.length > 0) env["PP_TEST_EXTENSIONS"] = extensions.join(",");
  const chaosDir = join(dir, "chaos");
  if (config.chaos === true) {
    mkdirSync(chaosDir, { recursive: true });
    env["PP_TEST_CHAOS_DIR"] = chaosDir;
  }
  // The operator socket lives under TMPDIR (macOS) or XDG_RUNTIME_DIR (Linux), keyed by project id, and every test
  // project is "t2". A shared base dir made concurrent projectds collide on `op.sock` ("served by another
  // process", exit 78) before their tick loop attached, so each project gets its own (03 §3.3).
  const run = join(dir, "run");
  mkdirSync(run, { recursive: true, mode: 0o700 });
  env["TMPDIR"] = run;
  env["XDG_RUNTIME_DIR"] = run;
  for (const k of ["PATH", "LANG", ...(config.passEnv ?? [])]) {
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
  writeFileSync(paths.configToml, configToml(config), { mode: 0o600 });
  const index = openIndexDb(paths.indexDb, clock);
  try {
    index
      .prepare("INSERT INTO projects (id, root, state_dir, vcs, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(projectId, repo, paths.stateDir, config.vcs ?? "none", clock.wallMs());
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
    writeChaos(owner, plan) {
      if (config.chaos !== true) throw new Error("createTestProject: set `chaos: true` to register pp-chaos plans");
      writeFileSync(join(chaosDir, `${owner}.json`), JSON.stringify(plan));
    },
    writeScript(owner, script) {
      writeFileSync(join(fauxDir, `${owner}.json`), JSON.stringify(script));
    },
  };
  if (clockFile !== undefined) project.clockFile = clockFile;
  if (config.chaos === true) project.chaosDir = chaosDir;
  createdProjects.push(project);
  return project;
}

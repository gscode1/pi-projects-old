// `pnpm check:bundle` (plan §5, 04 §8.6, D53, D79) on the release build in packages/pi-projects/dist:
//  1. 0 occurrences of the testing sentinel in any file, and no reference to the test-only pp-faux or pp-chaos extension;
//  2. the pi package bundle holds no pi or typebox sources (they stay external, resolved to pi's own modules);
//  3. `projectd --build-info` reports a release build without test hooks;
//  4. a release projectd exits 78, naming the variable, when any test-hook env var is set (PP_FAULT and PP_BOOT_ID with
//     real values too), and no release file carries the PP_FAULT driver;
//  5. the operator extension (M6-3, D129): `dist/pi-operator.js` is the package's only `pi.extensions` entry, keeps pi and
//     its TUI external, and a real pi loads it and lists exactly `/pp` and `/pp-decide` (no tool);
//  6. the release `pp` runs (M3-11): `pp init` has no pp-faux path, so every provider goes through the bundled pi's
//     `pi auth check` (here against a temp agent dir), and `pp status` reads the store without starting projectd.

import { spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { RELEASE_DIR, ROOT } from "./bundle.mjs";

const SENTINEL = "__pp_test_sentinel__";
const TEST_HOOK_ENV = [
  "PP_CLOCK",
  "PP_FAULT",
  "PP_TEST_EXTENSIONS",
  "PP_TEST_FAUX_DIR",
  "PP_TEST_CHAOS_DIR",
  "PP_BOOT_ID",
  "PP_TEST_FETCH_LOOPBACK",
];
const problems = [];

const files = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : [p];
  });

let all;
try {
  all = files(RELEASE_DIR);
} catch {
  console.error(`check:bundle: ${RELEASE_DIR} missing; run pnpm build:release first`);
  process.exit(1);
}

for (const f of all) {
  const text = readFileSync(f, "utf8");
  const n = text.split(SENTINEL).length - 1;
  if (n > 0) problems.push(`${relative(ROOT, f)}: ${n} occurrence(s) of ${SENTINEL}`);
  const driver = /class FaultDriver|class FaultSpecError|injected fault/.exec(text);
  if (driver) problems.push(`${relative(ROOT, f)}: carries the PP_FAULT driver (${driver[0]}, D53)`);
  const faux = /pp-faux|@pp\/faux|faux-script|pp-chaos|@pp\/chaos|chaos-plan/.exec(text);
  if (faux) problems.push(`${relative(ROOT, f)}: references the test-only pp-faux or pp-chaos (${faux[0]}, D53)`);
}

// esbuild marks every bundled module with a `// <path>` comment; a pi or typebox path means pi sources were inlined.
const pkgDir = join(RELEASE_DIR, "package");
for (const f of files(pkgDir).filter((f) => f.endsWith(".js"))) {
  const text = readFileSync(f, "utf8");
  const inlined = text.match(/^\/\/ .*node_modules\/.*(@earendil-works|typebox).*$/gm) ?? [];
  if (inlined.length > 0) problems.push(`${relative(ROOT, f)}: bundles ${inlined[0].slice(3)}`);
  if (/function getAgentDir\b/.test(text)) problems.push(`${relative(ROOT, f)}: defines pi's getAgentDir`);
}

// The operator extension (D129): the package manifest names it and only it, and it keeps pi's modules external.
const operatorJs = join(RELEASE_DIR, "pi-operator.js");
{
  const manifest = JSON.parse(readFileSync(join(ROOT, "packages/pi-projects/package.json"), "utf8"));
  if (JSON.stringify(manifest.pi) !== JSON.stringify({ extensions: ["./dist/pi-operator.js"] })) {
    problems.push(`packages/pi-projects/package.json: pi must be { extensions: ["./dist/pi-operator.js"] } (D129)`);
  }
  let text = "";
  try {
    text = readFileSync(operatorJs, "utf8");
  } catch {
    problems.push(`${relative(ROOT, operatorJs)} missing`);
  }
  const inlined = text.match(/^\/\/ .*node_modules\/.*@earendil-works.*$/gm) ?? [];
  if (inlined.length > 0) problems.push(`pi-operator.js bundles ${inlined[0].slice(3)}`);
  if (/function getAgentDir\b/.test(text)) problems.push("pi-operator.js defines pi's getAgentDir");
  if (/registerTool\(|sendUserMessage\(|sendMessage\(/.test(text)) {
    problems.push("pi-operator.js registers a tool or sends a message into the session (D129)");
  }
}

const projectd = join(RELEASE_DIR, "projectd.js");
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !TEST_HOOK_ENV.includes(k)));
const info = spawnSync(process.execPath, [projectd, "--build-info"], { encoding: "utf8", env: cleanEnv });
try {
  const parsed = JSON.parse(info.stdout);
  if (info.status !== 0 || parsed.build !== "release" || parsed.test_hooks !== false) {
    problems.push(`projectd --build-info: exit ${info.status}, ${info.stdout.trim()}`);
  }
} catch {
  problems.push(`projectd --build-info printed no JSON (exit ${info.status}): ${info.stderr.trim()}`);
}

// Realistic values too: a well-formed PP_FAULT or PP_BOOT_ID must be refused, not parsed (M5-8, D53).
const HOOK_VALUES = { PP_FAULT: "reply:after_txn1:kill", PP_BOOT_ID: "boot-test", PP_CLOCK: "file:/tmp/pp-clock" };
for (const k of TEST_HOOK_ENV) {
  for (const v of ["1", HOOK_VALUES[k]].filter((x, i, a) => x !== undefined && a.indexOf(x) === i)) {
    const r = spawnSync(process.execPath, [projectd, "--build-info"], {
      encoding: "utf8",
      env: { ...cleanEnv, [k]: v },
    });
    if (r.status !== 78) problems.push(`release projectd with ${k}=${v} exited ${r.status}, expected 78`);
    else if (!r.stderr.includes(k)) problems.push(`release projectd with ${k}=${v}: stderr does not name ${k}`);
  }
}
{
  const r = spawnSync(process.execPath, [projectd, "--print-defaults"], {
    encoding: "utf8",
    env: { ...cleanEnv, PP_FAULT: HOOK_VALUES.PP_FAULT, PP_BOOT_ID: HOOK_VALUES.PP_BOOT_ID },
  });
  if (r.status !== 78)
    problems.push(`release projectd --print-defaults with both hooks set exited ${r.status}, expected 78`);
}

/** A real pi (RPC mode, no model, offline) loads the release extension: `get_commands` lists `/pp` and `/pp-decide` only. */
async function operatorSmoke(sandbox, env) {
  const cli = join(ROOT, "packages/projectd/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
  const agentDir = join(sandbox, "operator-agent");
  mkdirSync(agentDir, { recursive: true });
  const child = spawn(
    process.execPath,
    [cli, "--mode", "rpc", "--agent-dir", agentDir, "-ne", "-e", operatorJs, "--no-tools", "--no-session", "--offline"],
    { env, cwd: sandbox, stdio: ["pipe", "pipe", "pipe"] },
  );
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  const result = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), 30_000);
    child.stdout.on("data", () => {
      const line = out.split("\n").find((l) => l.includes('"get_commands"') && l.includes('"response"'));
      if (line !== undefined) {
        clearTimeout(timer);
        resolve(line);
      }
    });
    child.once("exit", () => {
      clearTimeout(timer);
      resolve("exit");
    });
    child.stdin.write(JSON.stringify({ id: "1", type: "get_commands" }) + "\n");
  });
  child.kill("SIGKILL");
  try {
    const res = JSON.parse(result);
    const names = (res.data?.commands ?? [])
      .filter((c) => c.source === "extension")
      .map((c) => c.name)
      .sort();
    if (JSON.stringify(names) !== JSON.stringify(["pp", "pp-decide"])) {
      problems.push(`pi loading pi-operator.js lists extension commands ${JSON.stringify(names)}`);
    }
  } catch {
    problems.push(`pi did not load pi-operator.js (${String(result).slice(0, 80)}): ${err.trim().slice(0, 300)}`);
  }
}

const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "pp-release-smoke-")));
try {
  const home = join(sandbox, "home");
  const agentDir = join(home, ".pi", "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "sk-smoke" } }));
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    XDG_DATA_HOME: join(sandbox, "data"),
    XDG_CONFIG_HOME: join(sandbox, "config"),
    XDG_STATE_HOME: join(sandbox, "state"),
  };
  const pp = (args, cwd = sandbox) => {
    const r = spawnSync(process.execPath, [join(RELEASE_DIR, "pp.js"), ...args], { encoding: "utf8", env, cwd });
    let json;
    try {
      json = JSON.parse(r.stdout);
    } catch {
      json = undefined;
    }
    return { ...r, json };
  };
  const expectThat = (ok, what, r) => {
    if (!ok) problems.push(`release pp ${what}: exit ${r.status}, ${r.stdout.trim()} ${r.stderr.trim()}`);
  };
  let r = pp(["--version"]);
  expectThat(r.status === 0 && r.stdout.includes("(release)"), "--version", r);
  for (const name of ["faux", "real"]) mkdirSync(join(sandbox, name));
  r = pp([
    "--json",
    "init",
    "--no-watchdog", // the release runner is real: never load a unit from a check
    join(sandbox, "faux"),
    "--model-map",
    "pp-faux/faux-1",
    "--token-cap",
    "project=100,thread=10",
  ]);
  const fauxAuth = r.json?.data?.auth?.[0];
  expectThat(
    r.status === 0 && fauxAuth?.status === "not_ready" && fauxAuth?.reason === "provider_not_found",
    "init without a faux path",
    r,
  );
  r = pp(["--json", "init", "--no-watchdog", join(sandbox, "real"), "--model-map", "anthropic/claude-sonnet-4-5"]);
  expectThat(r.status === 0 && r.json?.data?.auth?.[0]?.status === "ready", "init runs pi auth check", r);
  r = pp(["--json", "status"], join(sandbox, "real"));
  expectThat(r.status === 0 && r.json?.data?.running === false && r.json?.data?.coordinator === "down", "status", r);
  r = pp(["--no-start", "send", "hi"], join(sandbox, "real"));
  expectThat(r.status === 3, "send --no-start", r);
  r = pp(["eval", "run"], join(sandbox, "real"));
  expectThat(r.status === 2, "eval (test builds only)", r);
  await operatorSmoke(sandbox, env);
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}

if (problems.length > 0) {
  for (const p of problems) console.error(`check:bundle: ${p}`);
  process.exit(1);
}
console.log(
  `check:bundle ok (${all.length} files, 0 sentinels, ${TEST_HOOK_ENV.length} test hooks refused, release pp smoke)`,
);

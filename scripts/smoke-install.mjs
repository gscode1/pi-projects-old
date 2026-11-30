// The install smoke (plan M9-4, 04 §8.6 checks 3 and 4, D245). Plain Node built-ins only, so a fresh Ubuntu or macOS CI
// job runs it from a checkout that has no `node_modules`:
//   node scripts/smoke-install.mjs --release <release.tgz> --test <test.tgz>
// Everything happens in one temp sandbox: a temp npm prefix (never the operator's global prefix), HOME, XDG dirs and npm
// cache. Nothing is published.
//   Release tarball: `npm i -g`, the pi pin resolved by npm, `--build-info`, every test hook refused with exit 78,
//     `pp eval` exit 2, `pp init` and `pp status`.
//   Test tarball (same layout, `__PP_TEST__=true`, pp-faux inside): `npm i -g`, `pp init`, one faux loop (`pp send`
//     answered by a real pi coordinator over pp-faux), clean `pp daemon stop`. A release build cannot run pp-faux (D53).
//   Upgrade (with `--next <test-next.tgz>`, the same build one patch version up, M9-5, D259): `npm i -g` of the newer
//     tarball over the older one in the same prefix while projectd runs, then `pp daemon restart`: the new code runs,
//     the store and its history survive, `meta.pkg_version` moves with a `version_change` audit row, and a second faux
//     loop is answered. 04 §7.5 says the same in prose.

import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const PI_PIN = "1.7.0";
const TEST_HOOK_ENV = [
  "PP_CLOCK",
  "PP_FAULT",
  "PP_TEST_EXTENSIONS",
  "PP_TEST_FAUX_DIR",
  "PP_BOOT_ID",
  "PP_TEST_FETCH_LOOPBACK",
];
const HOOK_VALUES = { PP_FAULT: "reply:after_txn1:kill", PP_BOOT_ID: "boot-test", PP_CLOCK: "file:/tmp/pp-clock" };

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? resolve(process.argv[i + 1] ?? "") : undefined;
};
const releaseTgz = arg("--release");
const testTgz = arg("--test");
const nextTgz = arg("--next");
if (releaseTgz === undefined || testTgz === undefined) {
  console.error("usage: smoke-install.mjs --release <release.tgz> --test <test.tgz> [--next <test-next.tgz>]");
  process.exit(2);
}

const problems = [];
const expectThat = (ok, what, r) => {
  if (!ok) {
    const out = r === undefined ? "" : `: exit ${r.status}, ${String(r.stdout).trim()} ${String(r.stderr).trim()}`;
    problems.push(`${what}${out}`);
  }
};

const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "pp-smoke-")));
const home = join(sandbox, "home");
const agentDir = join(home, ".pi", "agent");
const run = join(sandbox, "run");
mkdirSync(agentDir, { recursive: true, mode: 0o700 });
mkdirSync(run, { mode: 0o700 });
writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "sk-smoke" } }));

const baseEnv = {
  PATH: process.env.PATH ?? "",
  HOME: home,
  XDG_DATA_HOME: join(sandbox, "data"),
  XDG_CONFIG_HOME: join(sandbox, "config"),
  XDG_STATE_HOME: join(sandbox, "state"),
  XDG_RUNTIME_DIR: run,
  // macOS keeps the operator socket under TMPDIR; keep it short and inside the sandbox.
  TMPDIR: run,
  npm_config_cache: join(sandbox, "npm-cache"),
  npm_config_update_notifier: "false",
  npm_config_fund: "false",
  npm_config_audit: "false",
};

const exec = (cmd, args, env, cwd = sandbox) => spawnSync(cmd, args, { encoding: "utf8", env, cwd, timeout: 240_000 });

/** `npm i -g --prefix <sandbox>/<name> <tgz>`; returns the installed bin dir and package dir. */
function install(name, tgz) {
  const prefix = join(sandbox, name);
  const r = exec("npm", ["i", "-g", "--prefix", prefix, tgz], baseEnv);
  if (r.status !== 0) throw new Error(`npm i -g ${tgz} failed: ${r.stderr}`);
  return { bin: join(prefix, "bin"), pkg: join(prefix, "lib", "node_modules", "pi-projects") };
}

const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function releaseSmoke() {
  const { bin, pkg } = install("release-prefix", releaseTgz);
  const env = baseEnv;
  const pp = (args, cwd) => exec(join(bin, "pp"), args, env, cwd);
  const projectd = (args, extra = {}) => exec(join(bin, "projectd"), args, { ...env, ...extra });

  // The pi dependency (D79): npm resolved exactly the pin, once, for pi and pi-ai.
  for (const name of ["pi-coding-agent", "pi-ai"]) {
    let v;
    try {
      v = readJson(join(pkg, "node_modules", "@earendil-works", name, "package.json")).version;
    } catch {
      v = "missing";
    }
    if (v !== PI_PIN) problems.push(`installed @earendil-works/${name} is ${v}, expected ${PI_PIN}`);
  }
  const deps = readJson(join(pkg, "package.json")).dependencies ?? {};
  for (const [name, spec] of Object.entries(deps)) {
    if (!/^\d+\.\d+\.\d+$/.test(spec)) problems.push(`package.json dependency ${name}@${spec} is not an exact version`);
  }

  // 4: --build-info.
  let r = projectd(["--build-info"]);
  let info;
  try {
    info = JSON.parse(r.stdout);
  } catch {
    info = undefined;
  }
  expectThat(
    r.status === 0 && info?.build === "release" && info?.test_hooks === false && info?.pi_version === PI_PIN,
    "installed projectd --build-info",
    r,
  );
  r = pp(["--version"]);
  expectThat(r.status === 0 && r.stdout.includes("(release)"), "installed pp --version", r);

  // 3: each test hook is refused with exit 78 naming the variable; `pp eval` exits 2.
  for (const k of TEST_HOOK_ENV) {
    for (const v of ["1", HOOK_VALUES[k]].filter((x, i, a) => x !== undefined && a.indexOf(x) === i)) {
      r = projectd(["--build-info"], { [k]: v });
      expectThat(r.status === 78 && r.stderr.includes(k), `installed projectd with ${k}=${v}: exit 78 naming it`, r);
    }
  }
  r = pp(["eval", "run"]);
  expectThat(r.status === 2, "installed pp eval run: exit 2 (test build required)", r);

  // Install is usable: init goes through the bundled pi's auth check, status reads the store without a daemon.
  const repo = join(sandbox, "release-repo");
  mkdirSync(repo);
  r = pp(["--json", "init", repo, "--model-map", "anthropic/claude-sonnet-4-5", "--no-watchdog"], repo);
  let init;
  try {
    init = JSON.parse(r.stdout);
  } catch {
    init = undefined;
  }
  expectThat(r.status === 0 && init?.data?.auth?.[0]?.status === "ready", "installed pp init", r);
  r = pp(["--json", "status"], repo);
  expectThat(r.status === 0 && JSON.parse(r.stdout)?.data?.running === false, "installed pp status", r);
}

async function fauxLoop() {
  const { bin, pkg } = install("test-prefix", testTgz);
  const fauxDir = join(sandbox, "faux");
  mkdirSync(fauxDir);
  const env = {
    ...baseEnv,
    PP_TEST_FAUX_DIR: fauxDir,
    PP_TEST_EXTENSIONS: join(pkg, "dist", "testing", "pp-faux.js"),
  };
  const repo = join(sandbox, "repo");
  mkdirSync(repo);
  const pp = (args) => exec(join(bin, "pp"), args, env, repo);
  expectThat(exec("git", ["init", "-q"], env, repo).status === 0, "git init");
  const reply = (id, text) => ({
    kind: "tools",
    calls: [{ name: "reply", args: { event_ids: "$delivered", text, kind: "info" }, id }],
  });
  writeFileSync(
    join(fauxDir, "coordinator.json"),
    JSON.stringify({ steps: [reply("r0", "hello from the faux loop")] }),
  );
  try {
    let r = pp([
      "--json",
      "init",
      "--model-map",
      "pp-faux/faux-1",
      "--token-cap",
      "project=10000000,thread=2000000",
      "--no-watchdog",
    ]);
    expectThat(r.status === 0, "test build pp init", r);
    r = pp(["send", "hello", "--wait", "60s"]);
    expectThat(
      r.status === 0 && r.stdout.includes("hello from the faux loop"),
      "faux loop: pp send --wait shows the reply",
      r,
    );
    r = pp(["status"]);
    for (let i = 0; i < 40 && !/coordinator +idle/.test(r.stdout); i++) {
      await sleep(250);
      r = pp(["status"]);
    }
    expectThat(/projectd +running\ncoordinator +idle/.test(r.stdout), "faux loop: coordinator idle after the reply", r);
  } finally {
    const r = pp(["daemon", "stop"]);
    expectThat(r.status === 0, "pp daemon stop", r);
    expectThat(/not running/.test(pp(["daemon", "status"]).stdout), "daemon stopped");
  }
}

/** A read-only look into the project store with `node:sqlite` (Node >= 22.5); undefined where it is missing. */
async function readStore(sql) {
  let sqlite;
  try {
    sqlite = await import("node:sqlite");
  } catch {
    return undefined;
  }
  const found = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name));
      else if (e.name === "project.db") found.push(join(dir, e.name));
    }
  };
  walk(join(sandbox, "data"));
  // The earlier steps of this run left their own projects in the sandbox; the one in use is the newest.
  found.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  if (found.length === 0) throw new Error("no project.db in the sandbox");
  const db = new sqlite.DatabaseSync(found[0], { readOnly: true });
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}

async function upgradeSmoke() {
  const fauxDir = join(sandbox, "faux-up");
  mkdirSync(fauxDir);
  const prefix = join(sandbox, "upgrade-prefix");
  const bin = join(prefix, "bin");
  const pkg = join(prefix, "lib", "node_modules", "pi-projects");
  const npmInstall = (tgz) => {
    const r = exec("npm", ["i", "-g", "--prefix", prefix, tgz], baseEnv);
    if (r.status !== 0) throw new Error(`npm i -g ${tgz} failed: ${r.stderr}`);
  };
  const env = {
    ...baseEnv,
    PP_TEST_FAUX_DIR: fauxDir,
    PP_TEST_EXTENSIONS: join(pkg, "dist", "testing", "pp-faux.js"),
  };
  const repo = join(sandbox, "repo-up");
  mkdirSync(repo);
  const pp = (args) => exec(join(bin, "pp"), args, env, repo);
  const version = () => {
    try {
      return JSON.parse(exec(join(bin, "projectd"), ["--build-info"], env).stdout).pkg_version;
    } catch {
      return undefined;
    }
  };
  const reply = (id, text) => ({
    kind: "tools",
    calls: [{ name: "reply", args: { event_ids: "$delivered", text, kind: "info" }, id }],
  });
  expectThat(exec("git", ["init", "-q"], env, repo).status === 0, "upgrade: git init");
  writeFileSync(
    join(fauxDir, "coordinator.json"),
    JSON.stringify({ steps: [reply("r0", "hello before the upgrade"), reply("r1", "hello after the upgrade")] }),
  );
  npmInstall(testTgz);
  const before = version();
  try {
    let r = pp([
      "--json",
      "init",
      "--model-map",
      "pp-faux/faux-1",
      "--token-cap",
      "project=10000000,thread=2000000",
      "--no-watchdog",
    ]);
    expectThat(r.status === 0, "upgrade: pp init on the old version", r);
    r = pp(["send", "first message", "--wait", "60s"]);
    expectThat(r.status === 0 && r.stdout.includes("hello before the upgrade"), "upgrade: loop on the old version", r);

    // The newer tarball goes over the old one while projectd still runs: the running process keeps its code (04 §7.5).
    npmInstall(nextTgz);
    const after = version();
    expectThat(
      before !== undefined && after !== undefined && before !== after,
      `upgrade: installed version changed (${before} -> ${after})`,
    );
    expectThat(/projectd +running/.test(pp(["status"]).stdout), "upgrade: old projectd still serves after the install");

    r = pp(["daemon", "restart"]);
    expectThat(r.status === 0, "upgrade: pp daemon restart", r);
    r = pp(["send", "second message", "--wait", "60s"]);
    expectThat(r.status === 0 && r.stdout.includes("hello after the upgrade"), "upgrade: loop on the new version", r);
    r = pp(["inbox", "--all", "--no-mark"]);
    expectThat(r.stdout.includes("hello before the upgrade"), "upgrade: history from the old version survives", r);

    const meta = await readStore("SELECT v FROM meta WHERE k = 'pkg_version'");
    const audit = await readStore("SELECT detail FROM audit WHERE action = 'version_change'");
    if (meta === undefined) console.log("smoke-install: node:sqlite missing, store checks of the upgrade skipped");
    else {
      expectThat(meta[0]?.v === after, `upgrade: meta.pkg_version is ${meta[0]?.v}, expected ${after}`);
      const moved = audit?.some((a) => {
        const d = JSON.parse(String(a.detail));
        return d.key === "pkg_version" && d.from === before && d.to === after;
      });
      expectThat(moved === true, "upgrade: a version_change audit row records the move");
    }
  } finally {
    const r = pp(["daemon", "stop"]);
    expectThat(r.status === 0, "upgrade: pp daemon stop", r);
  }
}

try {
  releaseSmoke();
  await fauxLoop();
  if (nextTgz !== undefined) await upgradeSmoke();
} catch (e) {
  problems.push(e instanceof Error ? e.message : String(e));
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}

if (problems.length > 0) {
  for (const p of problems) console.error(`smoke-install: ${p}`);
  process.exit(1);
}
console.log(
  `smoke-install ok (${process.platform}, node ${process.version}): release refusals, pi ${PI_PIN}, init, one faux loop${nextTgz === undefined ? "" : ", upgrade over a running install"}`,
);

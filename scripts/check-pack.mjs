// `pnpm check:pack` (plan §5, 04 §8.6, D53, D245): the tarball proof on what `npm pack` would ship, after
// `pnpm build:release`. Nothing is published.
//   1. the packed file list holds only `package.json`, LICENSE and `dist/**`, none of them under
//      `testing/` or named pp-faux or pp-chaos;
//   2. the extracted tarball holds 0 occurrences of `__pp_test_sentinel__` and no pp-faux, pp-chaos or fault driver;
//   3. and 4. run on an installed copy by `smoke-install.mjs`: every test env var exits 78, `pp eval` exits 2,
//      `projectd --build-info` prints a release build without test hooks. The same script installs a test-build
//      tarball and runs one faux loop (D245).

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { ROOT } from "./bundle.mjs";
import { packRelease, packTest } from "./pack.mjs";

const SENTINEL = "__pp_test_sentinel__";
const problems = [];

/** Checks 1: the packed file list holds only what a release ships. */
function checkFileList(listed) {
  for (const p of listed) {
    if (/(^|\/)testing\/|pp-faux|pp-chaos/.test(p)) problems.push(`tarball lists ${p} (check 1)`);
    if (!(p === "package.json" || p === "LICENSE" || p.startsWith("dist/")))
      problems.push(`tarball lists unexpected ${p}`);
  }
  for (const must of [
    "package.json",
    "LICENSE",
    "dist/pp.js",
    "dist/projectd.js",
    "dist/pi-operator.js",
    "dist/package/index.js",
  ]) {
    if (!listed.includes(must)) problems.push(`tarball lacks ${must}`);
  }
}

const work = realpathSync(mkdtempSync(join(tmpdir(), "pp-pack-")));
try {
  const out = join(work, "tarballs");
  mkdirSync(out);
  const release = packRelease(out);
  const test = await packTest(out);

  // The list of the very tarball (`npm pack --dry-run --json` printed no usable list on one runner's npm).
  const ls = spawnSync("tar", ["-tzf", release], { encoding: "utf8" });
  if (ls.status !== 0) throw new Error(`tar -t: ${ls.stderr}`);
  const listed = ls.stdout
    .split("\n")
    .filter((l) => l !== "" && !l.endsWith("/"))
    .map((l) => l.replace(/^package\//, ""));
  checkFileList(listed);

  const extract = join(work, "x");
  mkdirSync(extract);
  const tar = spawnSync("tar", ["-xzf", release, "-C", extract], { encoding: "utf8" });
  if (tar.status !== 0) throw new Error(`tar: ${tar.stderr}`);
  const files = (dir) =>
    readdirSync(dir).flatMap((n) => {
      const p = join(dir, n);
      return statSync(p).isDirectory() ? files(p) : [p];
    });
  const all = files(extract);
  for (const f of all) {
    const text = readFileSync(f, "utf8");
    const n = text.split(SENTINEL).length - 1;
    if (n > 0) problems.push(`${relative(extract, f)}: ${n} occurrence(s) of ${SENTINEL} (check 2)`);
    const bad = /pp-faux|pp-chaos|class FaultDriver|injected fault/.exec(text);
    if (bad) problems.push(`${relative(extract, f)}: carries ${bad[0]} (check 2)`);
  }
  if (readFileSync(join(extract, "package/LICENSE"), "utf8") !== readFileSync(join(ROOT, "LICENSE"), "utf8")) {
    problems.push("packages/pi-projects/LICENSE differs from the repository LICENSE");
  }

  const smoke = spawnSync(
    process.execPath,
    [join(ROOT, "scripts/smoke-install.mjs"), "--release", release, "--test", test],
    {
      stdio: "inherit",
    },
  );
  if (smoke.status !== 0) problems.push("smoke-install failed (checks 3 and 4, install, faux loop)");
  if (problems.length === 0) {
    console.log(
      `check:pack ok (${listed.length} files in the tarball, 0 sentinels; checks 1-4 and the faux loop passed)`,
    );
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
if (problems.length > 0) {
  for (const p of problems) console.error(`check:pack: ${p}`);
  process.exit(1);
}

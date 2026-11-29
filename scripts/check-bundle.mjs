// `pnpm check:bundle` (plan §5, 04 §8.6, D53, D79) on the release build in packages/pi-projects/dist:
//  1. 0 occurrences of the testing sentinel in any file, and no reference to the test-only pp-faux extension;
//  2. the pi package bundle holds no pi or typebox sources (they stay external, resolved to pi's own modules);
//  3. `projectd --build-info` reports a release build without test hooks;
//  4. a release projectd exits 78 when any test-hook env var is set.

import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { RELEASE_DIR, ROOT } from "./bundle.mjs";

const SENTINEL = "__pp_test_sentinel__";
const TEST_HOOK_ENV = ["PP_CLOCK", "PP_FAULT", "PP_TEST_EXTENSIONS", "PP_TEST_FAUX_DIR", "PP_BOOT_ID"];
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
  const faux = /pp-faux|@pp\/faux|faux-script/.exec(text);
  if (faux) problems.push(`${relative(ROOT, f)}: references the test-only pp-faux (${faux[0]}, D53)`);
}

// esbuild marks every bundled module with a `// <path>` comment; a pi or typebox path means pi sources were inlined.
const pkgDir = join(RELEASE_DIR, "package");
for (const f of files(pkgDir).filter((f) => f.endsWith(".js"))) {
  const text = readFileSync(f, "utf8");
  const inlined = text.match(/^\/\/ .*node_modules\/.*(@earendil-works|typebox).*$/gm) ?? [];
  if (inlined.length > 0) problems.push(`${relative(ROOT, f)}: bundles ${inlined[0].slice(3)}`);
  if (/function getAgentDir\b/.test(text)) problems.push(`${relative(ROOT, f)}: defines pi's getAgentDir`);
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

for (const k of TEST_HOOK_ENV) {
  const r = spawnSync(process.execPath, [projectd, "--build-info"], {
    encoding: "utf8",
    env: { ...cleanEnv, [k]: "1" },
  });
  if (r.status !== 78) problems.push(`release projectd with ${k} set exited ${r.status}, expected 78`);
}

if (problems.length > 0) {
  for (const p of problems) console.error(`check:bundle: ${p}`);
  process.exit(1);
}
console.log(`check:bundle ok (${all.length} files, 0 sentinels, ${TEST_HOOK_ENV.length} test hooks refused)`);

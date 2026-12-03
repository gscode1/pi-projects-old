// `pnpm check:pins` (plan §5, AGENTS.md, D79): every dependency is an exact version; pi is 1.7.0 everywhere and equal
// to projectd's PI_PIN; typebox equals pi's own typebox dependency; pi's own @earendil-works deps are the same pin.

import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./bundle.mjs";

const PI = "@earendil-works/pi-coding-agent";
const EXACT = /^\d+\.\d+\.\d+$/;
const problems = [];
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

// The workspace globs of pnpm-workspace.yaml: packages/*, the test-only packages/testing/* and evals.
const packageDirs = (dir) =>
  readdirSync(dir)
    .map((d) => join(dir, d))
    .filter((d) => existsSync(join(d, "package.json")));
const manifests = [
  join(ROOT, "package.json"),
  ...[...packageDirs(join(ROOT, "packages")), ...packageDirs(join(ROOT, "packages/testing"))].map((d) =>
    join(d, "package.json"),
  ),
  join(ROOT, "evals/package.json"),
];

const piPin = /export const PI_PIN = "([^"]+)"/.exec(
  readFileSync(join(ROOT, "packages/projectd/src/version.ts"), "utf8"),
)?.[1];
if (piPin === undefined) problems.push("packages/projectd/src/version.ts: PI_PIN not found");

const typeboxPins = new Set();
for (const file of manifests) {
  const pkg = readJson(file);
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    for (const [name, spec] of Object.entries(pkg[field] ?? {})) {
      if (spec.startsWith("workspace:")) continue;
      if (!EXACT.test(spec)) problems.push(`${file}: ${name}@${spec} is not an exact version`);
      if (name.startsWith("@earendil-works/") && spec !== piPin) {
        problems.push(`${file}: ${name}@${spec} differs from PI_PIN ${piPin}`);
      }
      if (name === "typebox") typeboxPins.add(spec);
    }
  }
}

// Resolve the installed pi from projectd, where it is a dependency.
let piPkg;
try {
  const piDir = realpathSync(join(ROOT, "packages/projectd/node_modules", PI));
  piPkg = readJson(join(piDir, "package.json"));
} catch (err) {
  problems.push(`cannot read installed ${PI}: ${err.message}`);
}
if (piPkg !== undefined) {
  if (piPkg.version !== piPin) problems.push(`installed ${PI} is ${piPkg.version}, pin is ${piPin}`);
  const piTypebox = piPkg.dependencies?.typebox;
  for (const tb of typeboxPins) {
    if (tb !== piTypebox) problems.push(`typebox ${tb} differs from pi's typebox dependency ${piTypebox} (D79)`);
  }
  for (const [name, spec] of Object.entries(piPkg.dependencies ?? {})) {
    if (name.startsWith("@earendil-works/") && spec !== piPin) {
      problems.push(`pi depends on ${name}@${spec}, not the pin ${piPin}`);
    }
  }
}

for (const name of ["better-sqlite3", "typebox"]) {
  const declared = readJson(join(ROOT, "packages/projectd/package.json")).dependencies[name];
  const installed = readJson(join(realpathSync(join(ROOT, "packages/projectd/node_modules", name)), "package.json"));
  if (installed.version !== declared) problems.push(`installed ${name} ${installed.version} != declared ${declared}`);
}

if (problems.length > 0) {
  for (const p of problems) console.error(`check:pins: ${p}`);
  process.exit(1);
}
console.log(`check:pins ok (${PI} ${piPin}, typebox ${[...typeboxPins].join(", ")})`);

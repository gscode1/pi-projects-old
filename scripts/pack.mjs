// Packs the two local tarballs the install proof uses (04 §8.6, D245). Never publishes: `npm pack` only.
//   release: `packages/pi-projects` after `pnpm build:release` (what a release would ship);
//   test:    the same package layout built with `__PP_TEST__=true` plus pp-faux at `dist/testing/pp-faux.js`, so one
//            faux loop can run on an installed copy. It is a CI artefact and is never uploaded anywhere.
// Usage: `node scripts/pack.mjs <out-dir>` writes `pi-projects-release.tgz` and `pi-projects-test.tgz`.

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT, bundleCli, bundleFaux, bundleOperator, bundlePiPackage, bundleProjectd } from "./bundle.mjs";

const PKG_DIR = join(ROOT, "packages/pi-projects");

/** `npm pack` into `dest`; returns the tarball path under the given name. */
function npmPack(cwd, dest, name) {
  // `--json` output is not relied on: it was empty under one Node/npm pair. The file name is `<name>-<version>.tgz`.
  const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
  const file = join(dest, `${pkg.name}-${pkg.version}.tgz`);
  const r = spawnSync("npm", ["pack", "--pack-destination", dest], { cwd, encoding: "utf8" });
  if (r.status !== 0 || !existsSync(file)) {
    throw new Error(
      `npm pack failed (exit ${r.status}, ${file} ${existsSync(file) ? "exists" : "missing"}): ${r.stdout} ${r.stderr}`,
    );
  }
  renameSync(file, join(dest, name));
  return join(dest, name);
}

export function packRelease(dest) {
  mkdirSync(dest, { recursive: true });
  return npmPack(PKG_DIR, dest, "pi-projects-release.tgz");
}

export async function packTest(dest) {
  mkdirSync(dest, { recursive: true });
  const stage = mkdtempSync(join(tmpdir(), "pp-test-stage-"));
  try {
    const dist = join(stage, "dist");
    await bundleProjectd({ outfile: join(dist, "projectd.js"), test: true });
    await bundleCli({ outfile: join(dist, "pp.js"), test: true });
    await bundleOperator({ outfile: join(dist, "pi-operator.js"), test: true });
    await bundlePiPackage({ outdir: join(dist, "package"), test: true });
    await bundleFaux({ outfile: join(dist, "testing/pp-faux.js") });
    cpSync(join(PKG_DIR, "package.json"), join(stage, "package.json"));
    return npmPack(stage, dest, "pi-projects-test.tgz");
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = process.argv[2];
  if (out === undefined) {
    console.error("usage: pack.mjs <out-dir>   (run `pnpm build:release` first)");
    process.exit(2);
  }
  const dest = resolve(out);
  console.log(packRelease(dest));
  console.log(await packTest(dest));
}

// Builds the test bundles (`__PP_TEST__=true`) once per T1/T2 run: projectd and `pp`, so process-level tests (exit codes, the
// instance lock) run the same code shape as a release, and the pi package, which pi children load with `-e` (pi
// cannot load its source: the build constants exist only in a bundle). They land in node_modules/.cache, where
// `better-sqlite3` resolves and pi maps the package's external imports to its own modules (D79); test state still
// lives only in temp dirs.

import { dirname, join } from "node:path";
import type { TestProject } from "vitest/node";
// @ts-expect-error -- plain ESM build script without type declarations
import { bundleCli, bundleOperator, bundlePiPackage, bundleProjectd, ROOT } from "../../scripts/bundle.mjs";

type Bundle = (o: { outfile?: string; outdir?: string; test: boolean }) => Promise<void>;

export default async function setup(project: TestProject): Promise<void> {
  const outfile = join(ROOT as string, "packages/projectd/node_modules/.cache/pp-test-build/projectd.js");
  const pkgDir = join(ROOT as string, "packages/pi-package/node_modules/.cache/pp-test-build/package");
  await Promise.all([
    (bundleProjectd as Bundle)({ outfile, test: true }),
    // `pp` starts the projectd beside it (`dist/pp.js` next to `dist/projectd.js`, 04 §7.5).
    (bundleCli as Bundle)({ outfile: join(dirname(outfile), "pp.js"), test: true }),
    // `pp chat` launches pi with the extension that ships beside `pp` (`dist/pi-operator.js`, D129).
    (bundleOperator as Bundle)({ outfile: join(dirname(outfile), "pi-operator.js"), test: true }),
    (bundlePiPackage as Bundle)({ outdir: pkgDir, test: true }),
    // projectd spawns its children with the package that ships beside it (`dist/package/`, 04 §7.5).
    (bundlePiPackage as Bundle)({ outdir: join(dirname(outfile), "package"), test: true }),
  ]);
  project.provide("projectdBin", outfile);
  project.provide("piOperatorEntry", join(dirname(outfile), "pi-operator.js"));
  project.provide("ppBin", join(dirname(outfile), "pp.js"));
  project.provide("piPackageEntry", join(pkgDir, "index.js"));
}

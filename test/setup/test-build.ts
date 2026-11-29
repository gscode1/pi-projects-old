// Builds the projectd test bundle (`__PP_TEST__=true`) once per T1 run, so process-level tests (exit codes, the
// instance lock) run the same code shape as a release. It lands in projectd's node_modules/.cache, where
// `better-sqlite3` resolves; test state still lives only in temp dirs.

import { join } from "node:path";
import type { TestProject } from "vitest/node";
// @ts-expect-error -- plain ESM build script without type declarations
import { bundleProjectd, ROOT } from "../../scripts/bundle.mjs";

export default async function setup(project: TestProject): Promise<void> {
  const outfile = join(ROOT as string, "packages/projectd/node_modules/.cache/pp-test-build/projectd.js");
  await (bundleProjectd as (o: { outfile: string; test: boolean }) => Promise<void>)({ outfile, test: true });
  project.provide("projectdBin", outfile);
}

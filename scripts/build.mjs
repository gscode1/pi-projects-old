// `pnpm build:release`: the release bundle of 04 §7.5 / §8.6 with `__PP_TEST__=false`.
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { RELEASE_DIR, bundleCli, bundleOperator, bundlePiPackage, bundleProjectd } from "./bundle.mjs";

if (!process.argv.includes("--release")) {
  console.error("usage: build.mjs --release");
  process.exit(2);
}
await rm(RELEASE_DIR, { recursive: true, force: true });
await bundleProjectd({ outfile: join(RELEASE_DIR, "projectd.js"), test: false });
await bundleCli({ outfile: join(RELEASE_DIR, "pp.js"), test: false });
await bundleOperator({ outfile: join(RELEASE_DIR, "pi-operator.js"), test: false });
await bundlePiPackage({ outdir: join(RELEASE_DIR, "package"), test: false });
console.log(`release bundle written to ${RELEASE_DIR}`);

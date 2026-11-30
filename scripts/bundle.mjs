// esbuild configuration shared by the release build (`pnpm build:release`) and the T1 test bundle.
// `__PP_TEST__` is a compile-time constant (04 §8.6, D53): false for release, so every `if (__PP_TEST__)` branch and
// the testing modules it imports are removed by dead-code elimination.

import { build } from "esbuild";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const RELEASE_DIR = join(ROOT, "packages/pi-projects/dist");

/** `import text from "./x.sql?raw"`: the same syntax vitest (vite) understands natively. */
const rawPlugin = {
  name: "raw",
  setup(b) {
    b.onResolve({ filter: /\?raw$/ }, (args) => ({
      path: join(args.resolveDir, args.path.slice(0, -"?raw".length)),
      namespace: "raw",
    }));
    b.onLoad({ filter: /.*/, namespace: "raw" }, async (args) => ({
      contents: await readFile(args.path, "utf8"),
      loader: "text",
    }));
  },
};

/** The package version; `PP_PACK_VERSION` overrides it so `scripts/pack.mjs` can build a "newer" tarball for the upgrade proof. */
export async function pkgVersion() {
  if (process.env.PP_PACK_VERSION !== undefined) return process.env.PP_PACK_VERSION;
  const pkg = JSON.parse(await readFile(join(ROOT, "packages/pi-projects/package.json"), "utf8"));
  return pkg.version;
}

async function bundle({ entry, outfile, test, external, banner }) {
  await mkdir(dirname(outfile), { recursive: true });
  await build({
    entryPoints: [join(ROOT, entry)],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external,
    define: { __PP_TEST__: String(test), __PP_PKG_VERSION__: JSON.stringify(await pkgVersion()) },
    banner: banner ? { js: banner } : undefined,
    plugins: [rawPlugin],
    logLevel: "warning",
    legalComments: "none",
  });
}

const NODE_BANNER = "#!/usr/bin/env node";

/** projectd inlines typebox, smol-toml and ulid; pi and the native SQLite binding stay external (04 §7.5). */
export function bundleProjectd({ outfile, test }) {
  return bundle({
    entry: "packages/projectd/src/main.ts",
    outfile,
    test,
    external: ["better-sqlite3", "@earendil-works/*"],
    banner: NODE_BANNER,
  });
}

/** `pp` shares projectd's store and config code (`pp init`, read-only `pp status`), so the same externals. */
export function bundleCli({ outfile, test }) {
  return bundle({
    entry: "packages/cli/src/main.ts",
    outfile,
    test,
    external: ["better-sqlite3", "@earendil-works/*"],
    banner: NODE_BANNER,
  });
}

/**
 * The operator's pi extension (D129, `dist/pi-operator.js`): loaded by the operator's own pi, never by a child. pi and its
 * TUI stay external so they resolve to the running pi's own modules; the client code and typebox are inlined like `pp`.
 */
export function bundleOperator({ outfile, test }) {
  return bundle({
    entry: "packages/cli/src/operator/main.ts",
    outfile,
    test,
    external: ["better-sqlite3", "@earendil-works/*"],
  });
}

/** The pi package keeps pi and typebox external so they resolve to pi's own modules (D79). */
export async function bundlePiPackage({ outdir, test }) {
  await bundle({
    entry: "packages/pi-package/src/index.ts",
    outfile: join(outdir, "index.js"),
    test,
    external: ["@earendil-works/*", "typebox", "typebox/*"],
  });
  await writeFile(
    join(outdir, "package.json"),
    JSON.stringify({ type: "module", pi: { extensions: ["./index.js"] } }, null, 2) + "\n",
  );
}

/** The test-only pp-faux extension as one file, for the test tarball of the install smoke (04 §8.6, never released). */
export function bundleFaux({ outfile }) {
  return bundle({
    entry: "packages/testing/pp-faux/src/index.ts",
    outfile,
    test: true,
    external: ["@earendil-works/*", "typebox", "typebox/*"],
  });
}

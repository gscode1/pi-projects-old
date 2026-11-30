// M6-7 (T1): `pp eval run` (test builds only, D53) finds the checkout, forwards its flags to the eval runner and
// returns the runner's exit code. The runner here is a stub script; the real one is exercised by `pnpm eval:run`.

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { run } from "../src/cli.ts";
import { findRepoRoot } from "../src/testing/eval-run.ts";

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pp-cli-eval-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function checkout(script: string): string {
  const root = tempDir();
  mkdirSync(join(root, "scripts"));
  writeFileSync(join(root, "scripts", "run-eval.mjs"), script);
  return root;
}

async function pp(argv: string[], env: Record<string, string>) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, env, tempDir(), { out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("pp eval run", () => {
  it("forwards its flags to the runner in the checkout and exits with the runner's code", async () => {
    const root = checkout(
      `import { writeFileSync } from "node:fs"; writeFileSync("argv.json", JSON.stringify(process.argv.slice(2))); process.exit(7);`,
    );
    const r = await pp(["eval", "run", "--smoke", "--dry-run", "--out", "/x"], {
      PP_REPO_ROOT: root,
      PATH: process.env["PATH"] ?? "",
    });
    expect(r.code).toBe(7);
    // The runner starts in the checkout, with the flags exactly as given.
    expect(JSON.parse(readFileSync(join(root, "argv.json"), "utf8"))).toEqual(["--smoke", "--dry-run", "--out", "/x"]);
  });

  it("--json reports the runner's exit code", async () => {
    const root = checkout("process.exit(0);");
    const r = await pp(["--json", "eval", "run", "--smoke"], { PP_REPO_ROOT: root });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ ok: true, data: { exit_code: 0 } });
  });

  it("needs the checkout: PP_REPO_ROOT without the runner is not found", async () => {
    const r = await pp(["eval", "run"], { PP_REPO_ROOT: tempDir() });
    expect(r.code).toBe(4);
    expect(r.err).toContain("PP_REPO_ROOT");
  });

  it("takes only `run`", async () => {
    expect((await pp(["eval"], {})).code).toBe(2);
    expect((await pp(["eval", "compare"], {})).code).toBe(2);
  });

  it("finds the checkout from a parent of the working directory", () => {
    const root = checkout("");
    const deep = join(root, "a", "b");
    mkdirSync(deep, { recursive: true });
    expect(findRepoRoot({}, deep, undefined)).toBe(root);
    expect(findRepoRoot({}, tempDir(), undefined)).toBeUndefined();
  });
});

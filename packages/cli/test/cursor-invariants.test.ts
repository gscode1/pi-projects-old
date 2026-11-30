import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { OperatorClient } from "@pp/cli/client";
import { pullFromCursor, readCursor, writeCursor } from "@pp/cli/client";
import { buildSync } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "pp-cursor-test-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const cursor = (n: number) => `m:${String(n).padStart(26, "0")}`;

describe("shared cursor", () => {
  it("never rewinds when several processes race to advance it", async () => {
    const dir = temp();
    const file = join(dir, "cursor");
    const bundle = join(dir, "cursor.cjs");
    buildSync({
      entryPoints: [resolve("packages/cli/src/client/cursor.ts")],
      bundle: true,
      platform: "node",
      format: "cjs",
      outfile: bundle,
    });
    const workers = Array.from(
      { length: 8 },
      (_, i) =>
        new Promise<void>((done, reject) => {
          const script = `const {writeCursor}=require(process.argv[1]); for(let n=0;n<40;n++) writeCursor(process.argv[2], 'm:'+String(${i}*40+n).padStart(26,'0'));`;
          const child = spawn(process.execPath, ["-e", script, bundle, file], { stdio: "pipe" });
          let error = "";
          child.stderr.on("data", (data: Buffer) => {
            error += data.toString();
          });
          child.on("error", reject);
          child.on("exit", (code) => (code === 0 ? done() : reject(new Error(error))));
        }),
    );
    await Promise.all(workers);
    expect(readCursor(file)).toBe(cursor(319));
    writeCursor(file, cursor(2));
    expect(readCursor(file)).toBe(cursor(319));
  });

  it("does not show or commit an obsolete in-flight page", async () => {
    const file = join(temp(), "cursor");
    let finish!: (value: unknown) => void;
    const response = new Promise((resolve) => {
      finish = resolve;
    });
    const client = { call: () => response } as unknown as OperatorClient;
    let current = true;
    let shown = false;
    const pulling = pullFromCursor(
      client,
      file,
      {
        checkCurrent: () => {
          if (!current) throw new Error("stale");
        },
      },
      () => {
        shown = true;
      },
    );
    current = false;
    finish({ items: [{}], cursor: cursor(3), unseen: 0 });
    await expect(pulling).rejects.toThrow("stale");
    expect(shown).toBe(false);
    expect(readCursor(file)).toBeUndefined();
  });
});

// Shared harness of the verb tests (verbs.test.ts, verbs-git.t2.test.ts): an in-process projectd and `pp` runs against it.

import { realpathSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startVerbDaemon, type VerbDaemon } from "@pp/projectd/testing";
import { afterEach, onTestFinished } from "vitest";
import { run } from "../src/cli.ts";

export function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pp-verbs-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export interface Ran {
  code: number;
  out: string[];
  err: string[];
  /** Questions `ctx.confirm` was asked. */
  asked: string[];
  /** The one `--json` object, when there is one. */
  json?:
    | { ok: boolean; data?: Record<string, unknown>; error?: { code: string; message: string; retryable: boolean } }
    | undefined;
}

export interface Harness {
  d: VerbDaemon;
  /** `pp --project repo --socket <sock> <argv>`; `answers` feed `ctx.confirm` in order (default: no). */
  pp(argv: string[], answers?: boolean[]): Promise<Ran>;
  /** The same without a socket, so the verb falls back to the store or reports projectd unreachable. */
  ppOffline(argv: string[]): Promise<Ran>;
}

let daemons: VerbDaemon[] = [];
afterEach(async () => {
  for (const d of daemons) await d.stop();
  daemons = [];
});

export async function harness(opts: Parameters<typeof startVerbDaemon>[1] = {}): Promise<Harness> {
  const d = await startVerbDaemon(tempDir(), opts);
  daemons.push(d);
  const exec = async (argv: string[], answers: boolean[]): Promise<Ran> => {
    const out: string[] = [];
    const err: string[] = [];
    const asked: string[] = [];
    const queue = [...answers];
    const code = await run(argv, d.project.env, d.project.repo, {
      out: (t) => out.push(t),
      err: (t) => err.push(t),
      confirm: (q) => {
        asked.push(q);
        return Promise.resolve(queue.shift() ?? false);
      },
    });
    const ran: Ran = { code, out, err, asked };
    if (argv.includes("--json") && out.length === 1) ran.json = JSON.parse(out[0] ?? "") as Ran["json"];
    return ran;
  };
  return {
    d,
    pp: (argv, answers = []) => exec(["--project", "repo", "--socket", d.socketPath, ...argv], answers),
    ppOffline: (argv) => exec(["--project", "repo", "--socket", join(d.dir, "none.sock"), ...argv], []),
  };
}

export const errorCode = (r: Ran): string | undefined => r.json?.error?.code;

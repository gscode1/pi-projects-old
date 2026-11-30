// M7-1 (T1): `pp memory get | list | set | delete` against an in-process projectd (04 §5). Reserved prefixes are
// accepted, nothing prompts (so `ssh host pp memory set …` works without a TTY), and the M4-11 rules surface as exit codes.

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startVerbDaemon } from "@pp/projectd/testing";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { run } from "../src/cli.ts";

interface Ran {
  code: number;
  out: string[];
  err: string[];
  asked: string[];
  json?: { ok: boolean; data?: Record<string, unknown>; error?: { code: string } } | undefined;
}

let stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const s of stops) await s();
  stops = [];
});

async function harness() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pp-mem-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const d = await startVerbDaemon(dir);
  stops.push(() => d.stop());
  const pp = async (argv: string[]): Promise<Ran> => {
    const out: string[] = [];
    const err: string[] = [];
    const asked: string[] = [];
    const code = await run(["--project", "repo", "--socket", d.socketPath, ...argv], d.project.env, d.project.repo, {
      out: (t) => out.push(t),
      err: (t) => err.push(t),
      confirm: (q) => {
        asked.push(q);
        return Promise.resolve(false);
      },
    });
    const ran: Ran = { code, out, err, asked };
    if (argv.includes("--json") && out.length === 1) ran.json = JSON.parse(out[0] ?? "") as Ran["json"];
    return ran;
  };
  return { d, pp };
}

describe("pp memory", () => {
  it("sets a reserved key without any prompt, reads it back, updates it at its revision and deletes it", async () => {
    const { d, pp } = await harness();
    const set = await pp(["memory", "set", "policy/deploy", "never", "on", "Fridays"]);
    expect(set.code).toBe(0);
    expect(set.out).toEqual(["policy/deploy set (revision 1)"]);
    expect(set.asked).toEqual([]);
    const got = await pp(["--json", "memory", "get", "policy/deploy"]);
    expect(got.json).toEqual({
      ok: true,
      data: {
        rows: [{ key: "policy/deploy", value: "never on Fridays", provenance: "[operator cli]", revision: 1 }],
      },
    });
    expect((await pp(["memory", "set", "policy/deploy", "never on Fridays or Mondays"])).out).toEqual([
      "policy/deploy set (revision 2)",
    ]);
    const list = await pp(["memory", "list"]);
    expect(list.out[0]).toMatch(/^KEY\s+VALUE\s+SOURCE\s+REV$/u);
    expect(list.out[1]).toMatch(/^policy\/deploy\s+never on Fridays or Mondays\s+\[operator cli\]\s+2$/u);
    const del = await pp(["memory", "delete", "policy/deploy"]);
    expect(del.out).toEqual(["policy/deploy deleted"]);
    expect(del.asked).toEqual([]);
    expect(d.db.prepare("SELECT count(*) AS n FROM memory").get()).toEqual({ n: 0 });
    expect((await pp(["memory", "list"])).out).toEqual(["no memory rows"]);
  });

  it("--expires stores a wall-clock expiry", async () => {
    const { d, pp } = await harness();
    expect((await pp(["memory", "set", "env/tmp", "use nvm", "--expires", "2h"])).code).toBe(0);
    const row = d.db.prepare("SELECT expires_at FROM memory WHERE key = 'env/tmp'").get() as { expires_at: number };
    expect(row.expires_at).toBeGreaterThan(Date.now());
    expect(row.expires_at).toBeLessThanOrEqual(Date.now() + 2 * 3_600_000);
    expect((await pp(["memory", "set", "env/tmp", "v", "--expires", "soon"])).code).toBe(2);
  });

  it("maps the rules to exit codes: E_SECRET 1, E_CAP 1, missing key 4, usage 2", async () => {
    const { pp } = await harness();
    const secret = await pp(["--json", "memory", "set", "cred/gh", "ghp_abcdefghijklmnop1234"]);
    expect([secret.code, secret.json?.error?.code]).toEqual([1, "E_SECRET"]);
    expect((await pp(["memory", "set", "build/sha", "9d82458f1c0e4b2a7d3e6f5a8b9c0d1e2f3a4b5c"])).code).toBe(0);
    const cap = await pp(["--json", "memory", "set", "a/b", "x".repeat(301)]);
    expect([cap.code, cap.json?.error?.code]).toEqual([1, "E_CAP"]);
    const missing = await pp(["--json", "memory", "get", "nope/x"]);
    expect([missing.code, missing.json?.error?.code]).toEqual([4, "E_NOT_FOUND"]);
    expect((await pp(["memory", "delete", "nope/x"])).code).toBe(4);
    expect((await pp(["memory", "set", "only-key"])).code).toBe(2);
    expect((await pp(["memory", "bogus"])).code).toBe(2);
    expect((await pp(["memory"])).code).toBe(2);
    expect((await pp(["memory", "set", "Bad Key", "v"])).code).toBe(1);
  });
});

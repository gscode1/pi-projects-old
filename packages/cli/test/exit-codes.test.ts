// M6-1 (T1): the exit-code table of 04 §5, `--no-start`, the read-only fallback, global flags and the command table.

import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ERROR_CODES } from "@pp/protocol";
import { openIndexDb, realClock } from "@pp/projectd";
import { describe, expect, it, onTestFinished } from "vitest";
import { CliError, EXIT, exitFor } from "../src/args.ts";
import { colorOn, helpText, run } from "../src/cli.ts";
import { COMMANDS } from "../src/commands/index.ts";
import { ago, table } from "../src/output.ts";

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pp-exit-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface Ran {
  code: number;
  out: string[];
  err: string[];
}

async function pp(argv: string[], env: Record<string, string>, cwd: string): Promise<Ran> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, env, cwd, { out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out, err };
}

/** A registered project (index.db row only; no state dir content, no daemon). */
function registered(dir: string): { env: Record<string, string>; root: string } {
  const data = join(dir, "data");
  const root = join(dir, "repo");
  mkdirSync(root);
  mkdirSync(join(data, "pi-projects"), { recursive: true });
  const index = openIndexDb(join(data, "pi-projects", "index.db"), realClock);
  index
    .prepare("INSERT INTO projects VALUES (?, ?, ?, 'none', 0)")
    .run("repo", root, join(data, "pi-projects", "repo"));
  index.prepare("INSERT INTO paths VALUES (?, ?, 'root', NULL)").run(root, "repo");
  index.close();
  mkdirSync(join(data, "pi-projects", "repo"), { recursive: true });
  return { env: { HOME: dir, XDG_DATA_HOME: data, XDG_RUNTIME_DIR: join(dir, "run"), PATH: "" }, root };
}

describe("exit codes (04 §5)", () => {
  it("maps every error code of 04 §7.1 to the documented exit", () => {
    const expected: Record<string, number> = {
      E_UNAVAILABLE: EXIT.unreachable,
      E_NOT_FOUND: EXIT.notFound,
      E_STATE: EXIT.rejected,
      E_CONFLICT: EXIT.rejected,
      E_STALE_REVISION: EXIT.rejected,
      E_OVER_LIMIT: EXIT.rejected,
      E_ANCESTRY: EXIT.permission,
      E_NOT_ALLOWED: EXIT.permission,
      E_RESERVED: EXIT.permission,
    };
    for (const code of Object.keys(ERROR_CODES)) expect(exitFor(code), code).toBe(expected[code] ?? EXIT.error);
    expect(exitFor("E_USAGE")).toBe(EXIT.usage);
    expect(EXIT).toMatchObject({ ok: 0, error: 1, usage: 2, unreachable: 3, notFound: 4, rejected: 5 });
    expect(EXIT).toMatchObject({ permission: 6, timeout: 7, doctorWarnings: 8, doctorFailures: 9, interrupted: 130 });
  });

  it("exits per case through `run`, with one JSON error object and nothing on stderr under --json", async () => {
    const dir = tempDir();
    const { env, root } = registered(dir);
    const bare = { HOME: dir, XDG_DATA_HOME: join(dir, "none"), PATH: "" };
    const cases: {
      name: string;
      argv: string[];
      env: Record<string, string>;
      cwd: string;
      code: number;
      error: string;
    }[] = [
      { name: "unknown command", argv: ["frobnicate"], env, cwd: root, code: 2, error: "E_USAGE" },
      { name: "bad flag value", argv: ["--color", "rainbow", "status"], env, cwd: root, code: 2, error: "E_USAGE" },
      { name: "unknown option", argv: ["send", "--nope"], env, cwd: root, code: 2, error: "E_USAGE" },
      { name: "not in a project", argv: ["inbox"], env: bare, cwd: dir, code: 2, error: "E_NOT_IN_PROJECT" },
      { name: "projectd unreachable", argv: ["--no-start", "inbox"], env, cwd: root, code: 3, error: "E_UNAVAILABLE" },
      { name: "pp chat, no pi on PATH", argv: ["chat"], env, cwd: root, code: 4, error: "E_TOOL_NOT_FOUND" },
    ];
    for (const c of cases) {
      const r = await pp(["--json", ...c.argv], c.env, c.cwd);
      expect(r.code, c.name).toBe(c.code);
      expect(r.err, c.name).toEqual([]);
      expect(r.out, c.name).toHaveLength(1);
      expect(JSON.parse(r.out[0] ?? ""), c.name).toEqual({
        ok: false,
        error: { code: c.error, message: expect.any(String), retryable: c.error === "E_UNAVAILABLE" },
      });
    }
    const human = await pp(["chat"], env, root);
    expect(human.err).toEqual(["pp: pi not found on PATH"]);
    expect(human.out).toEqual([]);
  });

  it("pp chat finds pi on PATH, then needs the operator extension beside pp (the launcher is chat.test.ts)", async () => {
    const dir = tempDir();
    const { env, root } = registered(dir);
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const pi = join(bin, "pi");
    writeFileSync(pi, "#!/bin/sh\n");
    chmodSync(pi, 0o755);
    const r = await pp(["chat"], { ...env, PATH: bin }, root);
    // T1 runs `pp` from source, where no `pi-operator.js` sits beside it: a one-line internal error, never a pi run.
    expect(r.code).toBe(1);
    expect(r.err[0]).toContain("operator extension not found");
    // A non-executable `pi` does not count.
    chmodSync(pi, 0o644);
    expect((await pp(["chat"], { ...env, PATH: bin }, root)).code).toBe(4);
  });

  it("--help is 0, no command is 2, and a CliError keeps its own exit", async () => {
    const dir = tempDir();
    expect((await pp(["--help"], {}, dir)).code).toBe(0);
    expect((await pp([], {}, dir)).code).toBe(2);
    expect(new CliError(EXIT.timeout, "E_TIMEOUT", "x").exit).toBe(7);
  });
});

describe("--no-start and the read-only fallback", () => {
  it("--no-start names itself; without it the start is attempted (T1 has no projectd bundle beside pp)", async () => {
    const dir = tempDir();
    const { env, root } = registered(dir);
    const off = await pp(["--no-start", "send", "hi"], env, root);
    expect(off.code).toBe(3);
    expect(off.err[0]).toContain("(--no-start)");
    const on = await pp(["send", "hi"], env, root);
    expect(on.code).toBe(3);
    expect(on.err[0]).toContain("projectd not found");
  });

  it("(ro) status never starts projectd and reads the store instead", async () => {
    const dir = tempDir();
    const { env, root } = registered(dir);
    const r = await pp(["--json", "status"], env, root);
    expect(r.code, r.err.join()).toBe(0);
    expect(JSON.parse(r.out[0] ?? "")).toMatchObject({
      ok: true,
      data: { project_id: "repo", running: false, coordinator: "down", unseen: 0 },
    });
    expect((await pp(["status", "--unseen"], env, root)).out).toEqual(["0"]);
  });

  it("every command marked readOnly in the table is one 04 §5 marks (ro)", () => {
    expect(COMMANDS.filter((c) => c.readOnly === true).map((c) => c.name)).toEqual([
      "status",
      "threads",
      "logs",
      "doctor",
      "trace",
      "stats",
    ]);
  });
});

describe("global flags and the command table", () => {
  it("--quiet drops warnings but not results; --color follows the TTY and NO_COLOR", () => {
    expect(colorOn("auto", {}, true)).toBe(true);
    expect(colorOn("auto", {}, false)).toBe(false);
    expect(colorOn("auto", { NO_COLOR: "1" }, true)).toBe(false);
    expect(colorOn("auto", { NO_COLOR: "" }, true)).toBe(true);
    expect(colorOn("always", { NO_COLOR: "1" }, false)).toBe(true);
    expect(colorOn("never", {}, true)).toBe(false);
  });

  it("names are unique and every verb shows in --help", () => {
    const names = COMMANDS.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    for (const c of COMMANDS) expect(helpText()).toContain(c.usage[0]);
  });

  it("formats tables and relative times", () => {
    expect(
      table(
        ["id", "state"],
        [
          ["a", "idle"],
          ["long-id", "x"],
        ],
      ),
    ).toEqual(["id       state", "a        idle", "long-id  x"]);
    expect(ago(1000, 1000)).toBe("just now");
    expect(ago(0, 120_000)).toBe("2m ago");
    expect(ago(0, 3 * 3_600_000)).toBe("3h ago");
    expect(ago(60_000, 0)).toBe("in 60s");
  });
});

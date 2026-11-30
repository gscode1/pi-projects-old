// M3-11 (T1): `pp` argument parsing, the `pp init` config it writes, and project resolution over `index.db`.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, NO_PRICES, openIndexDb, PI_CATALOG_PRICES, realClock } from "@pp/projectd";
import { describe, expect, it, onTestFinished } from "vitest";
import { CliError, parseDuration, parseFlags } from "../src/args.ts";
import { run } from "../src/cli.ts";
import { configToml, parseModelMap, parseTokenCaps, projectIdFor } from "../src/commands/init.ts";
import { generateNtfyTopic, initWarnings, instructionsTemplate } from "../src/init-files.ts";
import { resolveProject } from "../src/project.ts";

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pp-cli-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const fail = (fn: () => unknown): CliError => {
  try {
    fn();
  } catch (e) {
    if (e instanceof CliError) return e;
    throw e;
  }
  throw new Error("expected a CliError");
};

describe("pp arguments", () => {
  it("parses flags anywhere, values inline or separate, and -- ends flags", () => {
    const p = parseFlags(["a", "--wait=5s", "--no-mark", "b", "--wait", "7s", "--", "--x"], {
      bool: ["--no-mark"],
      value: ["--wait"],
    });
    expect(p.positionals).toEqual(["a", "b", "--x"]);
    expect([...p.bools]).toEqual(["--no-mark"]);
    expect(p.values.get("--wait")).toEqual(["5s", "7s"]);
    expect(fail(() => parseFlags(["--nope"], {})).exit).toBe(2);
    expect(fail(() => parseFlags(["--wait"], { value: ["--wait"] })).exit).toBe(2);
  });

  it("parses durations", () => {
    expect(parseDuration("500ms")).toBe(500);
    expect(parseDuration("30s")).toBe(30_000);
    expect(parseDuration("2m")).toBe(120_000);
    expect(fail(() => parseDuration("soon")).exit).toBe(2);
  });

  it("builds the model map per type or from one model", () => {
    expect(parseModelMap(["a/b"])).toEqual({ coordinator: "a/b", readonly: "a/b", code: "a/b" });
    expect(parseModelMap(["a/b", "code=c/d"])).toEqual({ coordinator: "a/b", readonly: "a/b", code: "c/d" });
    expect(fail(() => parseModelMap(["coordinator=a/b"])).message).toContain("readonly, code");
    expect(fail(() => parseModelMap(["nope"])).exit).toBe(2);
    expect(fail(() => parseModelMap(["boss=a/b"])).exit).toBe(2);
    expect(parseTokenCaps("project=10,thread=2")).toEqual({ project: 10, thread: 2 });
    expect(fail(() => parseTokenCaps("project=10")).exit).toBe(2);
  });

  it("derives a free project id from the root's name", () => {
    expect(projectIdFor("/x/My Repo!", () => false)).toBe("My-Repo-");
    expect(projectIdFor("/x/.hidden", () => false)).toBe("hidden");
    expect(projectIdFor("/x/...", () => false)).toBe("project");
    const taken = new Set(["repo", "repo-2"]);
    expect(projectIdFor("/x/repo", (id) => taken.has(id))).toBe("repo-3");
  });

  it("writes a config.toml projectd's loader accepts; the token caps are optional for an unpriced model (D275)", () => {
    const dir = tempDir();
    const file = join(dir, "config.toml");
    const models = { coordinator: "x/unpriced", readonly: "x/unpriced", code: "x/unpriced" };
    writeFileSync(file, configToml(models, { project: 1000, thread: 100 }, "upstream", "a".repeat(32)));
    const cfg = loadConfig({ projectFile: file, prices: NO_PRICES });
    expect(cfg.get("models.default.code")).toBe("x/unpriced");
    expect(cfg.get("cost.thread_token_cap")).toBe(100);
    expect(cfg.get("workspace.push_remote")).toBe("upstream");
    writeFileSync(file, configToml(models, undefined, undefined, "b".repeat(32)));
    expect(loadConfig({ projectFile: file, prices: NO_PRICES }).get("cost.thread_token_cap")).toBe("none");
    const priced = "anthropic/claude-sonnet-4-5";
    writeFileSync(
      file,
      configToml({ coordinator: priced, readonly: priced, code: priced }, undefined, undefined, "b".repeat(32)),
    );
    expect(loadConfig({ projectFile: file, prices: PI_CATALOG_PRICES }).get("models.default.coordinator")).toBe(priced);
  });
});

describe("pp init files", () => {
  it("generates a 128-bit hex topic, writes it disabled, and warns on non-git", () => {
    expect(generateNtfyTopic()).toMatch(/^[0-9a-f]{32}$/);
    expect(generateNtfyTopic()).not.toBe(generateNtfyTopic());
    const dir = tempDir();
    const file = join(dir, "config.toml");
    const priced = "anthropic/claude-sonnet-4-5";
    writeFileSync(
      file,
      configToml({ coordinator: priced, readonly: priced, code: priced }, undefined, undefined, "c".repeat(32)),
    );
    const cfg = loadConfig({ projectFile: file, prices: PI_CATALOG_PRICES });
    expect(cfg.get("channels.ntfy.topic")).toBe("c".repeat(32));
    expect(cfg.get("channels.ntfy.enabled")).toBe(false);
    expect(initWarnings("none").join("\n")).toContain("not a git repository");
    expect(initWarnings("git").join("\n")).not.toContain("not a git repository");
    expect(initWarnings("git").join("\n")).toMatch(/threat model[^]*no irreversible gate/);
    expect(instructionsTemplate("/r")).toContain("# Project instructions");
  });
});

describe("project resolution", () => {
  it("takes the longest registered prefix of the cwd, or --project", () => {
    const dir = tempDir();
    const env = { HOME: join(dir, "home"), XDG_DATA_HOME: join(dir, "data") };
    const outer = join(dir, "outer");
    const inner = join(outer, "sub", "inner");
    mkdirSync(join(inner, "deep"), { recursive: true });
    expect(fail(() => resolveProject(env, outer)).code).toBe("E_NOT_IN_PROJECT");
    mkdirSync(join(dir, "data", "pi-projects"), { recursive: true });
    const index = openIndexDb(join(dir, "data", "pi-projects", "index.db"), realClock);
    for (const [id, root] of [
      ["outer", outer],
      ["inner", inner],
    ] as const) {
      index.prepare("INSERT INTO projects VALUES (?, ?, ?, 'none', 0)").run(id, root, join(dir, id));
      index.prepare("INSERT INTO paths VALUES (?, ?, 'root', NULL)").run(root, id);
    }
    index.close();
    expect(resolveProject(env, join(outer, "sub")).id).toBe("outer");
    expect(resolveProject(env, join(inner, "deep")).id).toBe("inner");
    expect(resolveProject(env, dir, "inner").root).toBe(inner);
    expect(resolveProject(env, dir, outer).id).toBe("outer");
    expect(fail(() => resolveProject(env, dir)).exit).toBe(2);
    // A sibling whose name extends a root is not inside it.
    mkdirSync(`${outer}-2`);
    expect(fail(() => resolveProject(env, `${outer}-2`)).exit).toBe(2);
  });
});

describe("pp run", () => {
  const io = () => {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, io: { out: (t: string) => out.push(t), err: (t: string) => err.push(t) } };
  };

  it("--json prints exactly one object, also for errors; exit codes follow 04 §5", async () => {
    const dir = tempDir();
    const env = { HOME: dir, XDG_DATA_HOME: join(dir, "data") };
    let o = io();
    expect(await run(["--json", "send", "hi"], env, dir, o.io)).toBe(2);
    expect(o.out.map((l) => JSON.parse(l) as unknown)).toEqual([
      { ok: false, error: { code: "E_NOT_IN_PROJECT", message: expect.any(String), retryable: false } },
    ]);
    expect(o.err).toEqual([]);
    o = io();
    expect(await run(["frobnicate"], env, dir, o.io)).toBe(2);
    expect(o.err[0]).toContain("unknown or unavailable command");
    o = io();
    expect(await run(["--version", "--json"], env, dir, o.io)).toBe(0);
    expect(JSON.parse(o.out[0] ?? "")).toEqual({ ok: true, data: { pp: expect.any(String), build: "test" } });
    o = io();
    expect(await run([], env, dir, o.io)).toBe(2);
    expect(await run(["--help"], env, dir, io().io)).toBe(0);
  });
});

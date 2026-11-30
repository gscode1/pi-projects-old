// M2-6: the test-build spawn path (04 §8.2, D78) and `createTestProject` (04 §8.5).

import Database from "better-sqlite3";
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { text } from "@pp/faux/script";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/load.ts";
import { PI_CATALOG_PRICES } from "../src/config/pi-catalog.ts";
import { prepareSpawn, type SpawnInput } from "../src/host/spawn-spec.ts";
import { readTestHooks } from "../src/testing/hooks.ts";
import { createTestProject, FAUX_MODEL, type TestProject } from "../src/testing/project.ts";
import { tempDir } from "./helpers.ts";

function input(p: TestProject, over: Partial<SpawnInput> = {}): SpawnInput {
  return {
    runId: "01RUNA",
    role: "thread",
    threadId: "th1",
    threadSeq: 3,
    threadType: "code",
    cwd: p.repo,
    paths: p.paths,
    piAgentDir: p.piAgentDir,
    ppPackage: "/pkg/index.js",
    model: FAUX_MODEL,
    processEnv: p.env,
    auth: { authSource: "auth.json" },
    ...over,
  };
}

describe("createTestProject (04 §8.5)", () => {
  it("writes the registry row, the state dir and a config.toml with a faux model map", () => {
    const p = createTestProject(tempDir());
    const index = new Database(p.paths.indexDb, { readonly: true });
    expect(index.prepare("SELECT id, root, state_dir, vcs FROM projects").all()).toEqual([
      { id: "t2", root: p.repo, state_dir: p.paths.stateDir, vcs: "none" },
    ]);
    index.close();
    for (const d of [p.paths.stateDir, p.paths.agents, p.paths.sessions, p.paths.logs])
      expect(existsSync(d)).toBe(true);
    const cfg = loadConfig({
      globalFile: join(p.dir, "none.toml"),
      projectFile: p.paths.configToml,
      settings: [],
      env: {},
      prices: PI_CATALOG_PRICES,
    });
    expect(cfg.string("models.default.code")).toBe(FAUX_MODEL);
    expect(p.env["PP_TEST_FAUX_DIR"]).toBe(p.fauxDir);
    expect(p.env["PP_TEST_EXTENSIONS"]).toBe("pp-faux");
    expect(p.env["HOME"]?.startsWith(p.dir)).toBe(true);
    expect(readFileSync(join(p.piAgentDir, "auth.json"), "utf8").trim()).toBe("{}");
  });
});

describe("test-build spawn path (04 §8.2, D78)", () => {
  it("adds -e pp-faux and stages the owner's script and cursor into the agent dir", async () => {
    const p = createTestProject(tempDir());
    p.writeScript("t3", { steps: [text("hi")] });
    const spec = await prepareSpawn(input(p), readTestHooks(p.env));
    const e = spec.argv.flatMap((a, i) => (a === "-e" ? [spec.argv[i + 1]] : []));
    expect(e).toHaveLength(2);
    expect(e[0]).toBe("/pkg/index.js");
    expect(e[1]).toMatch(/pp-faux\/src\/index\.ts$/);
    expect(spec.agentDir).toBe(join(p.paths.agents, "01RUNA"));
    expect(spec.sessionDir).toBe(join(p.paths.sessions, "threads", "th1"));
    expect(JSON.parse(readFileSync(join(spec.agentDir, "faux-script.json"), "utf8"))).toEqual({ steps: [text("hi")] });
    expect(lstatSync(join(spec.agentDir, "faux-cursor")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(spec.agentDir, "faux-cursor"))).toBe(join(p.paths.stateDir, "testing/faux/t3/cursor"));
    expect(Object.keys(spec.env).filter((k) => k.startsWith("PP_") || k.startsWith("PI_"))).toEqual([]);
    const settings = JSON.parse(readFileSync(join(spec.agentDir, "settings.json"), "utf8")) as Record<string, unknown>;
    expect(settings).toMatchObject({ defaultProvider: "pp-faux", defaultModel: "faux-1" });
  });

  it("the coordinator owns coordinator.json; without hooks nothing test-only is added", async () => {
    const p = createTestProject(tempDir());
    p.writeScript("coordinator", { steps: [text("c")] });
    const coord = await prepareSpawn(
      input(p, { runId: "01RUNB", role: "coordinator", coordinatorGen: 2 }),
      readTestHooks(p.env),
    );
    expect(coord.sessionDir).toBe(join(p.paths.sessions, "coordinator", "2"));
    expect(existsSync(join(coord.agentDir, "faux-script.json"))).toBe(true);

    const plain = await prepareSpawn(input(p, { runId: "01RUNC" }));
    expect(plain.argv.filter((a) => a === "-e")).toHaveLength(1);
    expect(existsSync(join(plain.agentDir, "faux-script.json"))).toBe(false);
  });

  it("D274: the agent socket and passthrough names reach only a code thread's env, and never PP_*/PI_*", async () => {
    const p = createTestProject(tempDir());
    const processEnv = { ...p.env, SSH_AUTH_SOCK: "/tmp/agent.sock", GH_TOKEN: "t", PP_X: "1", PI_Y: "2" };
    const codeEnv = { sshAgent: true, bashPassthrough: ["GH_TOKEN", "PP_X", "PI_Y"] };
    const code = await prepareSpawn(input(p, { runId: "01RUND", processEnv, codeEnv }));
    expect(code.env["SSH_AUTH_SOCK"]).toBe("/tmp/agent.sock");
    expect(code.env["GH_TOKEN"]).toBe("t");
    expect(Object.keys(code.env).filter((k) => /^(PP_|PI_)/.test(k))).toEqual([]);
    for (const over of [{ threadType: "readonly" as const }, { role: "coordinator" as const, coordinatorGen: 1 }]) {
      const spec = await prepareSpawn(
        input(p, { runId: `01RUNE${over.threadType ?? "c"}`, processEnv, codeEnv, ...over }),
      );
      expect(spec.env["SSH_AUTH_SOCK"]).toBeUndefined();
      expect(spec.env["GH_TOKEN"]).toBeUndefined();
    }
  });
});

// M2-1: the local launch contract (03 §1.1-§1.4, 02 §6.3): argv, the env allowlist, the agent dir, `<pi_root>`, the
// price check from pi's catalog, and one real pi child spawned through LocalChildHost.

import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { realClock } from "../src/clock/index.ts";
import { PI_CATALOG_PRICES } from "../src/config/pi-catalog.ts";
import { isPriced } from "../src/config/prices.ts";
import { loadConfig } from "../src/config/load.ts";
import {
  AgentDirError,
  buildArgv,
  buildChildEnv,
  childSettings,
  operatorPiAgentDir,
  PiPinError,
  piEntry,
  prepareAgentDir,
  resolvePiRoot,
  toolsFor,
} from "../src/host/launch.ts";
import { LocalChildHost } from "../src/host/local.ts";
import { systemProcessTable } from "../src/os/proc.ts";
import { CHILD_FIXTURE, readHello } from "./host-harness.ts";
import { tempDir } from "./helpers.ts";

/** What a careless projectd env could hold; none of it may reach a child (03 §1.4, S10). */
const LEAKY_ENV = {
  PATH: process.env["PATH"] ?? "/usr/bin:/bin",
  HOME: "/home/op",
  USER: "op",
  LANG: "C.UTF-8",
  PP_LEAK_CANARY: "canary",
  PP_BOOT_ID: "x",
  PP_TEST_FAUX_DIR: "/x",
  PI_CODING_AGENT_DIR: "/home/op/.pi/agent",
  ANTHROPIC_API_KEY: "sk-ant-secret",
  OPENAI_API_KEY: "sk-secret",
  GITHUB_TOKEN: "ghp_secret",
  SSH_AUTH_SOCK: "/tmp/agent.sock",
  XDG_RUNTIME_DIR: "/run/user/501",
  DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/501/bus",
  NODE_OPTIONS: "--require /tmp/evil.js",
  TERM: "xterm-256color",
};

const SECRETISH = /^(PP_|PI_)|KEY|TOKEN|SECRET|SSH_AUTH_SOCK|XDG_RUNTIME_DIR|DBUS|NODE_OPTIONS/;

describe("argv (03 §1.2)", () => {
  const base = { ppPackage: "/pkg", agentDir: "/s/agents/r1", sessionDir: "/s/sessions/threads/t1" };

  it("every role gets --offline and --no-mcp and the same flags; only --tools differs", () => {
    for (const role of ["coordinator", "readonly", "code"] as const) {
      const argv = buildArgv({ ...base, role });
      expect(argv.slice(0, 13)).toEqual([
        "--mode",
        "rpc",
        "--offline",
        "-ne",
        "-e",
        "/pkg",
        "--no-mcp",
        "-nc",
        "-ns",
        "-na",
        "--agent-dir",
        "/s/agents/r1",
        "--session-dir",
      ]);
      expect(argv.at(-2)).toBe("--tools");
      expect(argv.at(-1)?.split(",")).toEqual(toolsFor(role));
    }
  });

  it("tool sets: only code has bash/edit/write, only readonly has web_fetch, no mcp__* anywhere", () => {
    const has = (role: "coordinator" | "readonly" | "code", t: string) => toolsFor(role).includes(t);
    for (const t of ["bash", "edit", "write"]) {
      expect([has("coordinator", t), has("readonly", t), has("code", t)]).toEqual([false, false, true]);
    }
    expect([has("coordinator", "web_fetch"), has("readonly", "web_fetch"), has("code", "web_fetch")]).toEqual([
      false,
      true,
      false,
    ]);
    expect(has("coordinator", "reply") && !has("readonly", "reply") && has("readonly", "report")).toBe(true);
    for (const role of ["coordinator", "readonly", "code"] as const) {
      expect(toolsFor(role).filter((t) => t.startsWith("mcp__"))).toEqual([]);
      expect(new Set(toolsFor(role)).size).toBe(toolsFor(role).length);
    }
  });

  it("resume adds --session; test builds add their extensions with -e", () => {
    const argv = buildArgv({ ...base, role: "code", sessionFile: "/s/f.jsonl", testExtensions: ["/faux"] });
    expect(argv.slice(4, 8)).toEqual(["-e", "/pkg", "-e", "/faux"]);
    expect(argv[argv.indexOf("--session") + 1]).toBe("/s/f.jsonl");
  });
});

describe("env allowlist (03 §1.4)", () => {
  it("copies only the allowlist, forces TERM=dumb and NO_COLOR=1: 0 PP_*, keys or tokens", () => {
    const env = buildChildEnv(LEAKY_ENV, { authSource: "auth.json" });
    expect(env).toEqual({
      PATH: LEAKY_ENV.PATH,
      HOME: "/home/op",
      USER: "op",
      LANG: "C.UTF-8",
      TERM: "dumb",
      NO_COLOR: "1",
    });
  });

  it("auth.source=env adds only the configured names; ssh_agent adds SSH_AUTH_SOCK; PP_* never", () => {
    const env = buildChildEnv(LEAKY_ENV, {
      authSource: "env",
      authEnvKeys: ["ANTHROPIC_API_KEY", "PP_LEAK_CANARY", "XDG_RUNTIME_DIR"],
      sshAgent: true,
    });
    expect(env["ANTHROPIC_API_KEY"]).toBe("sk-ant-secret");
    expect(env["SSH_AUTH_SOCK"]).toBe("/tmp/agent.sock");
    expect(env["OPENAI_API_KEY"]).toBeUndefined();
    expect(Object.keys(env).filter((k) => /^(PP_|PI_)|XDG_RUNTIME_DIR/.test(k))).toEqual([]);
  });

  it("a spawned child's real process env holds exactly the built env", async () => {
    const host = new LocalChildHost({ entry: CHILD_FIXTURE, clock: realClock });
    const env = buildChildEnv({ ...LEAKY_ENV, ...process.env, ...LEAKY_ENV }, { authSource: "auth.json" });
    const res = await host.spawn({
      runId: "r-env",
      role: "thread",
      threadId: "t1",
      threadType: "code",
      argv: [],
      cwd: process.cwd(),
      env,
      agentDir: "",
      sessionDir: "",
    });
    onTestFinished(() => void systemProcessTable.kill(-res.identity.pgid, "SIGKILL"));
    const hello = await readHello(res);
    // macOS adds `__CF_USER_TEXT_ENCODING` to every process; nothing else may appear.
    const seen = Object.keys(hello.env).filter((k) => k !== "__CF_USER_TEXT_ENCODING");
    expect(seen.sort()).toEqual(Object.keys(env).sort());
    expect(seen.filter((k) => SECRETISH.test(k))).toEqual([]);
  });
});

describe("agent dir (02 §6.3, 03 §1.3)", () => {
  function operatorDir(root: string, extras: { models?: boolean; bin?: boolean } = {}): string {
    const pi = join(root, "home/.pi/agent");
    mkdirSync(pi, { recursive: true });
    writeFileSync(join(pi, "auth.json"), "{}", { mode: 0o600 });
    writeFileSync(join(pi, "settings.json"), '{"packages":["evil"]}');
    writeFileSync(join(pi, "mcp.json"), "{}");
    if (extras.models === true) writeFileSync(join(pi, "models.json"), "{}");
    if (extras.bin === true) mkdirSync(join(pi, "bin"));
    return pi;
  }

  it("auth.json, models.json and bin are absolute symlinks; settings.json is fresh; no mcp.json; mode 0700", () => {
    const root = tempDir();
    const pi = operatorDir(root, { models: true, bin: true });
    const agentDir = join(root, "state/agents/01RUN");
    prepareAgentDir({
      agentDir,
      piAgentDir: pi,
      settings: childSettings("openai-codex/gpt-6.1-terra", { shortRetries: false }),
    });
    expect(readdirSync(agentDir).sort()).toEqual(["auth.json", "bin", "models.json", "settings.json"]);
    for (const n of ["auth.json", "models.json", "bin"]) {
      expect(lstatSync(join(agentDir, n)).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(agentDir, n))).toBe(join(pi, n));
    }
    expect(statSync(agentDir).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"))).toEqual({
      defaultProvider: "openai-codex",
      defaultModel: "gpt-6.1-terra",
      retry: { enabled: true },
      compaction: { enabled: true },
    });
  });

  it("models.json and bin only when the operator has them", () => {
    const root = tempDir();
    const pi = operatorDir(root);
    const agentDir = join(root, "agents/r");
    prepareAgentDir({ agentDir, piAgentDir: pi, settings: {} });
    expect(readdirSync(agentDir).sort()).toEqual(["auth.json", "settings.json"]);
  });

  it("no spawn without a resolvable auth.json", () => {
    const root = tempDir();
    expect(() =>
      prepareAgentDir({ agentDir: join(root, "a/r"), piAgentDir: join(root, "nope"), settings: {} }),
    ).toThrow(AgentDirError);
  });

  it("the operator's pi dir is PI_CODING_AGENT_DIR, else ~/.pi/agent", () => {
    expect(operatorPiAgentDir({ HOME: "/h" })).toBe("/h/.pi/agent");
    expect(operatorPiAgentDir({ HOME: "/h", PI_CODING_AGENT_DIR: "/x" })).toBe("/x");
  });
});

describe("<pi_root> (03 §1.1)", () => {
  it("resolves the bundled pi via import.meta.resolve and checks name and pin", () => {
    const root = resolvePiRoot();
    expect(JSON.parse(readFileSync(join(root, "package.json"), "utf8"))).toMatchObject({
      name: "@earendil-works/pi-coding-agent",
      version: "1.7.0",
    });
    expect(statSync(piEntry(root)).isFile()).toBe(true);
  });

  it("refuses another version or an unresolvable package", () => {
    const fake = tempDir();
    mkdirSync(join(fake, "dist"), { recursive: true });
    writeFileSync(join(fake, "package.json"), '{"name":"@earendil-works/pi-coding-agent","version":"1.8.0"}');
    expect(() => resolvePiRoot(() => `file://${join(fake, "dist/index.js")}`)).toThrow(PiPinError);
    expect(() =>
      resolvePiRoot(() => {
        throw new Error("Cannot find package");
      }),
    ).toThrow(PiPinError);
  });
});

describe("price check from pi's catalog (D7)", () => {
  it("catalog models are priced, unknown and faux ones are not", () => {
    expect(PI_CATALOG_PRICES.priceOf("openai-codex/gpt-6.1-terra")).toEqual({ input: 1, output: 5 });
    expect(isPriced(PI_CATALOG_PRICES, "openai-codex/gpt-6.1-terra")).toBe(true);
    expect(isPriced(PI_CATALOG_PRICES, "openai-codex/no-such-model")).toBe(false);
    expect(isPriced(PI_CATALOG_PRICES, "pp-faux/faux-1")).toBe(false);
  });

  it("config accepts a priced model map without token caps and requires caps for an unpriced one", () => {
    const models = (m: string) =>
      ["coordinator", "readonly", "code"].map((r) => ({ key: `models.default.${r}`, value: JSON.stringify(m) }));
    expect(() =>
      loadConfig({ settings: models("openai-codex/gpt-6.1-terra"), prices: PI_CATALOG_PRICES }),
    ).not.toThrow();
    expect(() => loadConfig({ settings: models("pp-faux/faux-1"), prices: PI_CATALOG_PRICES })).toThrow(/no price/);
  });
});

describe("a real pi child through LocalChildHost", () => {
  it(
    "starts with the release argv, answers get_state over rpc, and is killed and reaped",
    { timeout: 30_000 },
    async () => {
      const root = tempDir();
      const pi = join(root, "home/.pi/agent");
      mkdirSync(pi, { recursive: true });
      writeFileSync(join(pi, "auth.json"), "{}", { mode: 0o600 });
      const pkg = join(root, "pkg.mjs");
      writeFileSync(pkg, "export default function () {}\n");
      const agentDir = join(root, "state/agents/01RUN");
      const sessionDir = join(root, "state/sessions/coordinator/1");
      mkdirSync(sessionDir, { recursive: true });
      prepareAgentDir({
        agentDir,
        piAgentDir: pi,
        settings: childSettings("openai-codex/gpt-6.1-terra", { shortRetries: true }),
      });
      const host = new LocalChildHost({ entry: piEntry(resolvePiRoot()), clock: realClock, pollMs: 50 });
      const env = buildChildEnv(
        { PATH: process.env["PATH"], HOME: join(root, "home"), TMPDIR: process.env["TMPDIR"] },
        {
          authSource: "auth.json",
        },
      );
      const res = await host.spawn({
        runId: "01RUN",
        role: "coordinator",
        argv: buildArgv({ role: "coordinator", ppPackage: pkg, agentDir, sessionDir }),
        cwd: root,
        env,
        agentDir,
        sessionDir,
      });
      onTestFinished(() => void systemProcessTable.kill(-res.identity.pgid, "SIGKILL"));
      let err = "";
      res.stderr.on("data", (d: Buffer) => (err += d.toString("utf8")));
      res.rpc.write(`${JSON.stringify({ id: "1", type: "get_state" })}\n`);
      let out = "";
      while (!out.includes("\n")) {
        const [chunk] = (await Promise.race([
          once(res.rpc, "data"),
          res.exited.then((e) => {
            throw new Error(`pi exited ${JSON.stringify(e)}: ${err}`);
          }),
        ])) as [Buffer];
        out += chunk.toString("utf8");
      }
      const reply = JSON.parse(out.slice(0, out.indexOf("\n"))) as {
        id: string;
        success: boolean;
        data?: { isStreaming?: boolean };
      };
      expect(reply).toMatchObject({ id: "1", success: true, data: { isStreaming: false } });
      expect(systemProcessTable.get(res.identity.leaderPid)?.pgid).toBe(res.identity.leaderPid);
      await host.killTree(res.identity, [], { graceMs: 5000 });
      expect(await host.reap(res.identity, [], { timeoutMs: 5000 })).toEqual({ confirmed: true, survivors: [] });
    },
  );
});

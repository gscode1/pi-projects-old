// S10 on a release build (plan M3-5, 03 §1.6 check 3): the release pi package (`pnpm build:release`,
// packages/pi-projects/dist/package) in real pi 1.7.0 children with the release argv (no pp-faux, no test
// extension), over a local mock HTTP provider reached through `models.json` (the S1 fallback). Each role passes the
// launch contract check with `build: "release"`, and a `code` thread's `bash -c env` is clean in both `auth_source`
// modes. Needs the release build, so it runs only with PP_S10_RELEASE=1: the nightly job (.github/workflows/nightly.yml).

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROLE_TOOLS, type WelcomeLimits } from "@pp/protocol";
import { describe, expect, it, onTestFinished } from "vitest";
import { AgentChannel } from "../src/agent/channel.ts";
import { launchContract, launchHandshake } from "../src/agent/launch-check.ts";
import { realClock } from "../src/clock/index.ts";
import { type EnvInput, type LaunchRole, packageToolsFor, piEntry, resolvePiRoot } from "../src/host/launch.ts";
import { LocalChildHost } from "../src/host/local.ts";
import { prepareSpawn } from "../src/host/spawn-spec.ts";
import { RpcBackend } from "../src/rpc/backend.ts";
import { createTestProject } from "../src/testing/project.ts";
import { PI_PIN, PKG_VERSION } from "../src/version.ts";
import { tempDir } from "./helpers.ts";
import { startMockProvider } from "./mock-openai.ts";

const enabled = process.env["PP_S10_RELEASE"] === "1";
const RELEASE_PKG = join(import.meta.dirname, "..", "..", "pi-projects", "dist", "package", "index.js");
const MODEL = "mock/mock-1";
const LIMITS: WelcomeLimits = {
  req_timeout_ms: 30_000,
  req_timeout_ms_by_method: {},
  gate_ack_timeout_ms: 10_000,
  bash_default_timeout_s: 60,
  bash_max_timeout_s: 120,
  shell_kill_grace_ms: 2000,
  log_max_per_run: 64,
  log_max_bytes: 4096,
  repo_context_max_bytes: 32_768,
  summary_max_bytes: 1024,
};
const CANARIES: Record<string, string> = {
  ANTHROPIC_API_KEY: "sk-ant-canary-1",
  OPENAI_API_KEY: "sk-canary-2",
  GITHUB_TOKEN: "ghp_canary3",
  PP_LEAK_CANARY: "pp-canary-4",
  SSH_AUTH_SOCK: "/tmp/ssh-canary-5/agent.sock",
};

let seq = 0;

async function launchRelease(role: LaunchRole, auth: EnvInput = { authSource: "auth.json" }) {
  const mock = await startMockProvider((messages) =>
    messages.at(-1)?.role === "tool"
      ? { text: "done" }
      : { tool: { id: "call_env", name: "bash", args: { command: "env" } } },
  );
  const project = createTestProject(tempDir("pp-s10r-"));
  writeFileSync(join(project.piAgentDir, "models.json"), mock.modelsJson);
  const runId = `01S10REL${++seq}`;
  const spec = await prepareSpawn({
    runId,
    ...(role === "coordinator"
      ? { role: "coordinator" as const, coordinatorGen: 1 }
      : { role: "thread" as const, threadId: "th1", threadSeq: 1, threadType: role }),
    cwd: project.repo,
    paths: project.paths,
    piAgentDir: project.piAgentDir,
    ppPackage: RELEASE_PKG,
    model: MODEL,
    processEnv: { ...project.env, ...CANARIES },
    auth,
  });
  const host = new LocalChildHost({ entry: piEntry(resolvePiRoot()), clock: realClock, pollMs: 50 });
  const res = await host.spawn(spec);
  onTestFinished(async () => {
    await host.killTree(res.identity, [], { graceMs: 2000 });
    await host.reap(res.identity, [], { timeoutMs: 5000 });
  });
  const backend = new RpcBackend({
    child: res,
    clock: realClock,
    rpcLog: join(project.paths.logs, `rpc-${runId}.jsonl`),
    stderrLog: { path: join(project.paths.logs, `child-${runId}.stderr`), maxBytes: 1 << 20 },
  });
  const settled = new Promise<void>((resolve) =>
    backend.onEvent((e) => {
      if (e.type === "agent_settled") resolve();
    }),
  );
  const channel = new AgentChannel(res.agent);
  channel.setRequestHandler(() => ({ ok: true, r: {} }));
  const contract = launchContract(spec, MODEL);
  const head = role === "coordinator" ? { role } : { role: "thread" as const, thread_type: role };
  const hs = await launchHandshake(
    channel,
    backend,
    { pkgVersion: PKG_VERSION, piVersion: PI_PIN, build: "release" },
    {
      ...head,
      run_id: runId,
      run_gen: 1,
      limits: LIMITS,
      sections: { role_prompt: "", project_instructions: "", project_memory: "", repo_context: "" },
      tool_names: packageToolsFor(role),
    },
    contract,
  );
  if (!hs.ok) throw new Error(`launch: ${hs.reason} ${hs.detail}; ${backend.stderrTail()}`);
  return { spec, contract, hs, backend, settled, mock };
}

describe.skipIf(!enabled)("S10 on a release build with a mock HTTP provider", () => {
  it("the release package bundle exists (pnpm build:release)", () => {
    expect(existsSync(RELEASE_PKG)).toBe(true);
  });

  it.each(["coordinator", "readonly", "code"] as const)(
    "%s: release argv, launch contract exact",
    async (role) => {
      const { spec, contract, hs } = await launchRelease(role);
      expect(spec.argv.filter((a) => a === "-e")).toHaveLength(1);
      expect(contract.testExtensionSources).toEqual([]);
      expect(hs.ok && hs.hello.build).toBe("release");
      if (role === "coordinator") {
        expect(hs.ok && [...hs.ready.active_tools].sort()).toEqual(
          ["read", "grep", "find", ...ROLE_TOOLS.coordinator].sort(),
        );
      }
    },
    30_000,
  );

  it.each<[string, EnvInput]>([
    ["auth.json", { authSource: "auth.json" }],
    ["env", { authSource: "env", authEnvKeys: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"] }],
  ])(
    "code: bash -c env is clean (auth_source = %s)",
    async (_mode, auth) => {
      const { spec, backend, settled, mock } = await launchRelease("code", auth);
      expect(await backend.prompt("go")).toEqual({ ok: true });
      await settled;
      expect(mock.requests.length).toBeGreaterThanOrEqual(2);
      const out = readdirSync(spec.sessionDir, { recursive: true, encoding: "utf8" })
        .filter((f) => f.endsWith(".jsonl"))
        .map((f) => readFileSync(join(spec.sessionDir, f), "utf8"))
        .join("");
      expect(out).toContain("PATH=");
      for (const v of Object.values(CANARIES)) expect(out).not.toContain(v);
      expect(out).not.toMatch(/PP_[A-Z_]+=/);
    },
    30_000,
  );
});

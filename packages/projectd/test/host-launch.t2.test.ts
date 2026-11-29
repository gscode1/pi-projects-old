// M2-1 (T2): one real pi 1.7.0 child spawned through LocalChildHost with the release argv (03 §1.2), the env
// allowlist and a prepared agent dir; no model call (only `get_state`).

import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { realClock } from "../src/clock/index.ts";
import {
  buildArgv,
  buildChildEnv,
  childSettings,
  piEntry,
  prepareAgentDir,
  resolvePiRoot,
} from "../src/host/launch.ts";
import { LocalChildHost } from "../src/host/local.ts";
import { systemProcessTable } from "../src/os/proc.ts";
import { tempDir } from "./helpers.ts";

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

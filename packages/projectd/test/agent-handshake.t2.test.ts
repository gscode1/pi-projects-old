// M3-1 (T2): the D60 handshake between projectd and the real pi package in pi 1.7.0 children over pp-faux.
//   S15c: no process pi or an extension starts inherits the agent stream on fd 3 (first test of M3-1).
//   S22:  the async factory blocks session start until `welcome`; `ready` follows; EOF before `welcome` ends the
//         child; no `welcome` at all fails the extension load after the fixed 5 s.
//   A version mismatch in `hello` is `launch_rejected` and no `welcome` is sent.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { text } from "@pp/faux/script";
import { PROTOCOL_VERSION } from "@pp/protocol";
import { describe, expect, it } from "vitest";
import { type HandshakeExpect, runHandshake, type WelcomeBody } from "../src/agent/handshake.ts";
import { realClock } from "../src/clock/index.ts";
import { BUILTIN_TOOLS } from "../src/host/launch.ts";
import { BUILD, PI_PIN, PKG_VERSION } from "../src/version.ts";
import { spawnPi, waitEvent } from "./pi-harness.ts";

const FD_PROBE_EXT = fileURLToPath(new URL("./fixtures/fd-probe-ext.ts", import.meta.url));
const EXPECT: HandshakeExpect = { pkgVersion: PKG_VERSION, piVersion: PI_PIN, build: BUILD };
// These tests send no `tool_names`, so only pi built-ins are active: `--tools` names exactly those (the role tools are
// role-tools.t2.test.ts).
const TOOLS = BUILTIN_TOOLS.coordinator;
const WELCOME: WelcomeBody = {
  role: "coordinator",
  run_id: "01RUN",
  run_gen: 1,
  limits: {
    req_timeout_ms: 30_000,
    req_timeout_ms_by_method: { web_fetch: 40_000 },
    gate_ack_timeout_ms: 10_000,
    bash_default_timeout_s: 120,
    bash_max_timeout_s: 1200,
    shell_kill_grace_ms: 2000,
    log_max_per_run: 64,
    log_max_bytes: 4096,
    repo_context_max_bytes: 32_768,
    summary_max_bytes: 1024,
  },
  sections: { role_prompt: "", project_instructions: "", project_memory: "", repo_context: "" },
  tool_names: [],
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("agent channel handshake with a real pi child", () => {
  it(
    "S15c: processes started via pi.exec, git and child_process do not inherit fd 3",
    { timeout: 30_000 },
    async () => {
      const pc = await spawnPi({ tools: TOOLS, extensions: [FD_PROBE_EXT] });
      const hs = await runHandshake(pc.channel, EXPECT, WELCOME);
      expect(hs.ok).toBe(true);
      const file = join(pc.agentDir, "fd-probe.json");
      for (let i = 0; i < 200 && !existsSync(file); i++) await sleep(50);
      const probe = JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
      expect(probe).toEqual({
        pi_exec: "open=;sock=",
        git_via_pi_exec: "open=;sock=",
        child_process_spawn: "open=;sock=",
        explicit_fd3: "open=3,;sock=3,",
      });
    },
  );

  it(
    "S22: no prompt is accepted before welcome; ready follows with active_tools == --tools",
    { timeout: 30_000 },
    async () => {
      const pc = await spawnPi({
        tools: TOOLS,
        script: { steps: [text("s22")] },
        // projectd reads nothing on the agent stream for 2.5 s, so `welcome` goes out late.
        beforeRead: (res) => res.agent.pause(),
      });
      // The prompt goes to stdin at t=0, before hello.
      const prompted = pc.backend.prompt("go").then((r) => ({ r, at: realClock.monotonicMs() }));
      const hs = runHandshake(pc.channel, EXPECT, WELCOME);
      await sleep(2500);
      const welcomeAfter = realClock.monotonicMs();
      pc.res.agent.resume();
      const r = await hs;
      const readyAt = realClock.monotonicMs();
      if (!r.ok) throw new Error(`handshake: ${r.reason} ${r.detail}; ${pc.backend.stderrTail()}`);
      expect(r.hello).toEqual({ proto: PROTOCOL_VERSION, pkg_version: PKG_VERSION, pi_version: PI_PIN, build: "test" });
      expect([...r.ready.active_tools].sort()).toEqual([...TOOLS].sort());
      expect(r.ready.tools.map((t) => t.name)).toEqual(expect.arrayContaining([...TOOLS]));

      const resp = await prompted;
      expect(resp.r).toEqual({ ok: true });
      await waitEvent(pc, (e) => e.type === "agent_settled", 20_000);
      const startAt = await waitEvent(pc, (e) => e.type === "agent_start", 0);
      expect(resp.at).toBeGreaterThan(welcomeAfter);
      expect(startAt).toBeGreaterThan(welcomeAfter);
      expect(readyAt).toBeGreaterThan(welcomeAfter);
    },
  );

  it(
    "S22 variant: the parent end closed before welcome takes the child down within 5 s",
    { timeout: 30_000 },
    async () => {
      const pc = await spawnPi({ tools: TOOLS });
      await new Promise<void>((resolve) => pc.channel.onEvent((m) => m === "hello" && resolve()));
      const closedAt = realClock.monotonicMs();
      pc.channel.close();
      const ex = await Promise.race([pc.exit, sleep(10_000).then(() => undefined)]);
      expect(ex).toBeDefined();
      expect((ex?.t ?? Number.POSITIVE_INFINITY) - closedAt).toBeLessThan(5000);
    },
  );

  it(
    "S22 observation: without welcome the package throws after the fixed 5 s and pi exits 1",
    { timeout: 30_000 },
    async () => {
      const pc = await spawnPi({ tools: TOOLS });
      let helloAt = 0;
      pc.channel.onEvent((m) => {
        if (m === "hello") helloAt = realClock.monotonicMs();
      });
      const ex = await Promise.race([pc.exit, sleep(15_000).then(() => undefined)]);
      expect(ex?.code).toBe(1);
      expect((ex?.t ?? 0) - helloAt).toBeGreaterThanOrEqual(4900);
      expect(pc.backend.stderrTail()).toMatch(/no welcome within 5000 ms/);
    },
  );

  it("a package version mismatch in hello is launch_rejected and gets no welcome", { timeout: 30_000 }, async () => {
    const pc = await spawnPi({ tools: TOOLS });
    const frames: string[] = [];
    pc.channel.onEvent((m) => frames.push(m));
    const r = await runHandshake(pc.channel, { ...EXPECT, pkgVersion: "9.9.9" }, WELCOME);
    expect(r).toMatchObject({ ok: false, reason: "pkg_version" });
    // The child never learns its role: with no welcome it fails its own load (03 §1.6 check 1) and exits.
    const ex = await Promise.race([pc.exit, sleep(15_000).then(() => undefined)]);
    expect(ex?.code).toBe(1);
    expect(frames).toEqual(["hello"]);
  });
});

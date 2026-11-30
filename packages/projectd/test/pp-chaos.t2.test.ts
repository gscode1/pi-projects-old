// M8-5 (T2, D232): pp-chaos in a real pi 1.7.0 child. The tool rules run over pp-faux (the same rules a dry run of a
// T4 scenario uses); the provider rules run over a local OpenAI-compatible HTTP provider reached through
// `models.json`, the only kind of provider pp-chaos's proxy can stand in front of.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { LOG_FILE, readCounters, statePathOf } from "@pp/chaos/placement";
import type { ChaosPlan } from "@pp/chaos/plan";
import { text, tool } from "@pp/faux/script";
import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createTestProject } from "../src/testing/project.ts";
import { startMockProvider } from "./mock-openai.ts";
import { tempDir } from "./helpers.ts";
import { startChild } from "./t2-harness.ts";

const chaosLog = (agentDir: string) =>
  readFileSync(join(agentDir, LOG_FILE), "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown>);

describe("pp-chaos tool rules (over pp-faux)", () => {
  it("a hung tool call stays open until pi aborts it, then the run settles aborted", { timeout: 60_000 }, async () => {
    const project = createTestProject(tempDir("pp-chaos-hang-"), { chaos: true });
    const plan: ChaosPlan = { rules: [{ tool: "bash", action: "hang", at: 1 }] };
    project.writeChaos("t1", plan);
    const c = await startChild({ steps: [tool("bash", { command: "echo hi" }, "b1"), text("never")] }, { project });
    expect(await c.backend.prompt("go")).toEqual({ ok: true });
    await c.waitFor((e) => e.type === "tool_start" && e.toolName === "bash");
    // The call is open and nothing ends it: the watchdog's per_tool rung (R2) is what a real run waits for.
    await new Promise((r) => setTimeout(r, 1500));
    expect(c.events.some((x) => x.e.type === "tool_end")).toBe(false);
    expect(await c.backend.abort()).toEqual({ ok: true });
    await c.waitFor((e) => e.type === "agent_settled");
    const dir = join(project.paths.agents, c.runId);
    expect(chaosLog(dir)).toMatchObject([{ rule: 0, action: "hang", tool: "bash", n: 1 }]);
    expect(readCounters(statePathOf(project.paths.stateDir, "t1"))).toEqual({ "tool:0": 1 });
  });

  it(
    "kill after the call ends the child with SIGKILL once the tool ran, and a respawn is not killed again",
    { timeout: 90_000 },
    async () => {
      const project = createTestProject(tempDir("pp-chaos-kill-"), { chaos: true });
      project.writeChaos("t1", { rules: [{ tool: "*", action: "kill", at: 1, phase: "after" }] });
      const marker = join(project.repo, "ran.txt");
      const c1 = await startChild(
        {
          steps: [
            tool("bash", { command: "echo ran > ran.txt" }, "b1"),
            tool("bash", { command: "echo second" }, "b2"),
            text("finished"),
          ],
        },
        { project },
      );
      expect(await c1.backend.prompt("go")).toEqual({ ok: true });
      const gone = await c1.waitFor((e) => e.type === "exit", 30_000);
      expect(gone).toMatchObject({ type: "exit", signal: "SIGKILL" });
      expect(existsSync(marker)).toBe(true);
      expect(chaosLog(join(project.paths.agents, c1.runId))).toMatchObject([
        { rule: 0, action: "kill", tool: "bash", n: 1, phase: "after" },
      ]);

      // The respawn continues the faux script (step 1) and the counters (the rule is spent): no second kill.
      const c2 = await startChild(undefined, { project });
      expect(await c2.backend.prompt("go on")).toEqual({ ok: true });
      await c2.waitFor((e) => e.type === "agent_settled");
      expect(c2.events.some((x) => x.e.type === "exit")).toBe(false);
      expect(readCounters(statePathOf(project.paths.stateDir, "t1"))).toEqual({ "tool:0": 2 });
    },
  );
});

describe("pp-chaos provider rules (over a local HTTP provider)", () => {
  async function withMock(plan: ChaosPlan) {
    const mock = await startMockProvider(() => ({ text: "hello from the mock" }));
    const project = createTestProject(tempDir("pp-chaos-prov-"), { chaos: true, faux: false });
    writeFileSync(join(project.piAgentDir, "models.json"), mock.modelsJson);
    project.writeChaos("t1", plan);
    const c = await startChild(undefined, { project, model: "mock/mock-1" });
    return { mock, project, c };
  }

  it(
    "an injected 503 on the first request is retried by pi and the second reaches the real provider",
    { timeout: 60_000 },
    async () => {
      const { mock, project, c } = await withMock({ rules: [{ provider: "error", at: 1, status: 503 }] });
      expect(await c.backend.prompt("hi")).toEqual({ ok: true });
      await c.waitFor((e) => e.type === "agent_settled", 40_000);
      expect(mock.requests).toHaveLength(1);
      expect(c.events.some((x) => x.e.type === "message_end" && x.e.stopReason === "stop")).toBe(true);
      expect(readCounters(statePathOf(project.paths.stateDir, "t1"))).toEqual({ request: 2 });
      expect(chaosLog(join(project.paths.agents, c.runId))).toMatchObject([
        { request: 1, action: "error", status: 503 },
      ]);
    },
  );

  it("a hung request reaches no provider and ends when pi aborts it", { timeout: 60_000 }, async () => {
    const { mock, c } = await withMock({ rules: [{ provider: "hang", at: 1 }] });
    expect(await c.backend.prompt("hi")).toEqual({ ok: true });
    await c.waitFor((e) => e.type === "agent_start");
    await new Promise((r) => setTimeout(r, 1500));
    expect(mock.requests).toHaveLength(0);
    expect(await c.backend.abort()).toEqual({ ok: true });
    await c.waitFor((e) => e.type === "agent_settled", 30_000);
  });
});

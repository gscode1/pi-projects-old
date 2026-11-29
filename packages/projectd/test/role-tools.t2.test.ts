// M3-2 (T2): the role tools in a real pi 1.7.0 coordinator over pp-faux. `--tools` and `welcome.tool_names` come from
// the one allowlist (03 §2.3); pi accepts the TypeBox schemas, the registered tools are active, and calls reach
// projectd as `req m=<tool>`. A test-side responder stands in for the handlers of M3-6/M3-7.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { terminal, text, tool } from "@pp/faux/script";
import { errorBody, ROLE_TOOLS } from "@pp/protocol";
import { describe, expect, it } from "vitest";
import type { ChildRequest } from "../src/agent/channel.ts";
import { type HandshakeExpect, runHandshake, type WelcomeBody } from "../src/agent/handshake.ts";
import { toolsFor } from "../src/host/launch.ts";
import { BUILD, PI_PIN, PKG_VERSION } from "../src/version.ts";
import { spawnPi, waitEvent } from "./pi-harness.ts";

const EXPECT: HandshakeExpect = { pkgVersion: PKG_VERSION, piVersion: PI_PIN, build: BUILD };
const E1 = `01J${"A".repeat(23)}`;
const M1 = `01J${"M".repeat(23)}`;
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
  tool_names: [...ROLE_TOOLS.coordinator],
};

describe("role tools in a real pi coordinator", () => {
  it(
    "active tools == --tools == built-ins + coordinator allowlist; calls forward and errors read <code>: <message>",
    { timeout: 30_000 },
    async () => {
      const pc = await spawnPi({
        tools: toolsFor("coordinator"),
        script: {
          steps: [
            tool("thread_list", { limit: 5 }, "c1"),
            tool("no_reply_needed", { event_ids: [E1], reason: "noise" }, "c2"),
            terminal("reply", { event_ids: [E1], text: "done", kind: "outcome" }, "c3"),
            text("not reached: reply ends the run"),
          ],
        },
      });
      const reqs: ChildRequest[] = [];
      pc.channel.setRequestHandler((req) => {
        reqs.push(req);
        if (req.m === "thread_list") return { ok: true, r: { threads: [], replayed: false } };
        if (req.m === "no_reply_needed") {
          return { ok: false, e: errorBody("E_NEEDS_REPLY", `event ${E1} is from the operator`) };
        }
        return { ok: true, r: { message_id: M1, unacked: [], replayed: false } };
      });
      const hs = await runHandshake(pc.channel, EXPECT, WELCOME);
      if (!hs.ok) throw new Error(`handshake: ${hs.reason} ${hs.detail}; ${pc.backend.stderrTail()}`);
      expect([...hs.ready.active_tools].sort()).toEqual([...toolsFor("coordinator")].sort());
      const sources = new Map(hs.ready.tools.map((t) => [t.name, t.source]));
      for (const name of ROLE_TOOLS.coordinator) expect(sources.get(name), name).toBeDefined();

      expect(await pc.backend.prompt("go")).toEqual({ ok: true });
      await waitEvent(pc, (e) => e.type === "agent_settled", 20_000);

      expect(reqs.map((r) => [r.m, r.p])).toEqual([
        ["thread_list", { tool_call_id: "c1", args: { limit: 5 } }],
        [
          "no_reply_needed",
          {
            tool_call_id: "c2",
            args: { event_ids: [E1], reason: "noise" },
            raw_args: { event_ids: [E1], reason: "noise" },
          },
        ],
        // Terminal tools carry the raw arguments too (S21, D81; hooks.t2.test.ts).
        [
          "reply",
          {
            tool_call_id: "c3",
            args: { event_ids: [E1], text: "done", kind: "outcome" },
            raw_args: { event_ids: [E1], text: "done", kind: "outcome" },
          },
        ],
      ]);
      const ends = pc.events.flatMap(({ e }) => (e.type === "tool_end" ? [[e.toolCallId, e.isError]] : []));
      expect(ends).toEqual([
        ["c1", false],
        ["c2", true],
        ["c3", false],
      ]);
      // `reply` is terminal: pi stops after its batch, so the fourth script step is never requested.
      // What the model saw: the session file holds the tool results.
      const dir = join(pc.project.paths.sessions, "coordinator", "1");
      const session = readdirSync(dir, { recursive: true, encoding: "utf8" })
        .filter((f) => f.endsWith(".jsonl"))
        .map((f) => readFileSync(join(dir, f), "utf8"))
        .join("");
      expect(session).toContain(`E_NEEDS_REPLY: event ${E1} is from the operator`);
      expect(session).toContain(`"message_id":"${M1}"`);
      expect(session).not.toContain("not reached");
    },
  );
});

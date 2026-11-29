// T1 (M3-2): role-tool registration and forwarding (04 §1.1, 03 §2.3) against a fake pi and an in-memory agent
// stream, with a test-side responder standing in for projectd's handlers (M3-6, M3-7, M4).

import { duplexPair } from "node:stream";
import type { AgentToolResult, ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  encodeFrame,
  type ErrorBody,
  errorBody,
  type Frame,
  FrameDecoder,
  ROLE_TOOLS,
  TOOLS,
  type ToolName,
  type WelcomePayload,
} from "@pp/protocol";
import { describe, expect, it } from "vitest";
import type { PackageContext } from "../src/context.ts";
import { startPackage } from "../src/index.ts";
import type { ToolDetails } from "../src/tools/index.ts";

const E1 = `01J${"A".repeat(23)}`;
const E2 = `01J${"B".repeat(23)}`;

const BASE: Omit<WelcomePayload, "role" | "tool_names"> = {
  proto: "1.0",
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
};

const welcomeFor = (role: "coordinator" | "readonly" | "code", tool_names: readonly string[] = ROLE_TOOLS[role]) =>
  role === "coordinator"
    ? { ...BASE, role, tool_names: [...tool_names] }
    : { ...BASE, role: "thread" as const, thread_type: role, tool_names: [...tool_names] };

type Responder = (m: string, p: { tool_call_id: string; args: unknown }) => { r: unknown } | { e: ErrorBody } | null;

async function boot(welcome: Record<string, unknown>, respond: Responder = () => null) {
  const [childEnd, parentEnd] = duplexPair();
  const tools = new Map<string, ToolDefinition>();
  const pi = {
    on() {},
    registerTool(def: ToolDefinition) {
      tools.set(def.name, def);
    },
    getActiveTools: () => [],
    getAllTools: () => [],
  } as unknown as ExtensionAPI;
  const reqs: Frame[] = [];
  const dec = new FrameDecoder();
  parentEnd.on("data", (b: Buffer) => {
    for (const f of dec.push(b)) {
      if (f.t !== "req") continue;
      reqs.push(f);
      const out = respond(f.m, f.p as { tool_call_id: string; args: unknown });
      if (out === null) continue;
      parentEnd.write(
        encodeFrame(
          "r" in out
            ? { v: 1, id: f.id, t: "res", ok: true, r: out.r }
            : { v: 1, id: f.id, t: "res", ok: false, e: out.e },
        ),
      );
    }
  });
  const started = startPackage(pi, { openTransport: () => childEnd, exit: () => {}, welcomeWaitMs: 2000 });
  parentEnd.write(encodeFrame({ v: 1, id: 1, t: "evt", m: "welcome", p: welcome }));
  const ctx: PackageContext = await started;
  const call = (name: ToolName, args: unknown, id = "call-1") => {
    const def = tools.get(name);
    if (def === undefined) throw new Error(`${name} not registered`);
    return def.execute(id, args as never, undefined, undefined, {} as never) as Promise<AgentToolResult<ToolDetails>>;
  };
  return { ctx, tools, reqs, call, parentEnd };
}

const text = (r: AgentToolResult<ToolDetails>) => r.content.map((c) => (c.type === "text" ? c.text : "")).join("");

describe("registration (03 §2.3)", () => {
  it.each(["coordinator", "readonly", "code"] as const)(
    "%s: the registered tools equal the role allowlist, each with its 04 §1.3 schema",
    async (role) => {
      const s = await boot(welcomeFor(role));
      expect([...s.tools.keys()]).toEqual([...ROLE_TOOLS[role]]);
      for (const [name, def] of s.tools) {
        expect(def.parameters, name).toBe(TOOLS[name as ToolName].args);
        expect(def.description, name).toBe(TOOLS[name as ToolName].description);
      }
    },
  );

  it("registers only the names welcome lists (tools the role lacks are not registered)", async () => {
    const s = await boot(welcomeFor("coordinator", ["reply", "thread_list", "reply"]));
    expect([...s.tools.keys()]).toEqual(["reply", "thread_list"]);
  });

  it("a code thread's welcome may name bash; it is left to the bash override (M3-2 x M3-4)", async () => {
    const s = await boot(welcomeFor("code", [...ROLE_TOOLS.code, "bash"]));
    for (const name of ROLE_TOOLS.code) expect(s.tools.has(name), name).toBe(true);
  });

  it.each([
    ["bash in a readonly thread", welcomeFor("readonly", ["bash"]), /bash is not a readonly tool/],
    ["bash in the coordinator", welcomeFor("coordinator", ["bash"]), /bash is not a coordinator tool/],
    ["a coordinator tool in a thread", welcomeFor("code", ["reply"]), /reply is not a code tool/],
    ["web_fetch in a code thread", welcomeFor("code", ["web_fetch"]), /web_fetch is not a code tool/],
    ["report in the coordinator", welcomeFor("coordinator", ["report"]), /report is not a coordinator tool/],
    ["an unknown name", welcomeFor("coordinator", ["job_start"]), /unknown tool job_start/],
    ["a thread without thread_type", { ...BASE, role: "thread", tool_names: [] }, /no thread_type/],
  ])("fails the extension load for %s", async (_what, welcome, err) => {
    await expect(boot(welcome)).rejects.toThrow(err);
  });
});

describe("forwarding (04 §1.1, §2)", () => {
  it("sends req m=<tool> with the tool call id and args, and returns the result as JSON text", async () => {
    const r = { threads: [], replayed: false };
    const s = await boot(welcomeFor("coordinator"), () => ({ r }));
    const res = await s.call("thread_list", { limit: 5 }, "tc-7");
    expect(s.reqs).toEqual([
      { v: 1, id: 2, t: "req", m: "thread_list", p: { tool_call_id: "tc-7", args: { limit: 5 } } },
    ]);
    expect(res.isError).toBeUndefined();
    expect(res.terminate).toBeUndefined();
    expect(JSON.parse(text(res))).toEqual(r);
    expect(res.details).toEqual({ ok: true, r });
  });

  it('maps an error frame to a tool error with text "<code>: <message>"', async () => {
    const s = await boot(welcomeFor("coordinator"), () => ({
      e: errorBody("E_NEEDS_REPLY", `event ${E1} is from the operator; use reply`),
    }));
    const res = await s.call("no_reply_needed", { event_ids: [E1], reason: "noise" });
    expect(res.isError).toBe(true);
    expect(res.terminate).toBeUndefined();
    expect(text(res)).toBe(`E_NEEDS_REPLY: event ${E1} is from the operator; use reply`);
    expect(res.details).toMatchObject({ ok: false, e: { code: "E_NEEDS_REPLY", retryable: false } });
  });

  it("terminal tools return terminate: true; non-terminal ones do not", async () => {
    const s = await boot(welcomeFor("readonly"), (m) =>
      m === "report"
        ? { r: { report_id: E1, accepted: true, replayed: false } }
        : { r: { ticket_id: "tk1", replayed: false } },
    );
    expect((await s.call("report", { kind: "done", summary: "ok" })).terminate).toBe(true);
    expect((await s.call("ask_coordinator", { question: "q?" })).terminate).toBeUndefined();
  });

  it("an ack-taking result narrows the run's unacked ids; a non-ack result leaves them", async () => {
    const s = await boot(welcomeFor("coordinator"), (m) =>
      m === "thread_start"
        ? {
            r: {
              thread_id: "t1",
              state: "queued",
              unacked: [E1],
              workspace: {
                kind: "none",
                status: "active",
                base_dirty: false,
                dirty_count: 0,
                includes_uncommitted: false,
              },
              replayed: false,
            },
          }
        : m === "reply"
          ? { r: { message_id: E2, unacked: [], replayed: false } }
          : { r: { threads: [], replayed: false } },
    );
    s.ctx.run.start({
      run_gen: 2,
      delivered: [
        { event_id: E1, origin: "operator" },
        { event_id: E2, origin: "thread" },
      ],
    });
    await s.call("thread_start", { event_ids: [E2], title: "Fix CI", type: "readonly", brief: "b" });
    expect(s.ctx.run.unacked).toEqual([E1]);
    await s.call("thread_list", {});
    expect(s.ctx.run.unacked).toEqual([E1]);
    const res = await s.call("reply", { event_ids: [E1], text: "done", kind: "outcome" });
    expect(res.terminate).toBe(true);
    expect(s.ctx.run.unacked).toEqual([]);
  });

  it("a result that fails its schema becomes E_INTERNAL and leaves unacked alone", async () => {
    const s = await boot(welcomeFor("coordinator"), () => ({ r: { message_id: E1, replayed: false } }));
    s.ctx.run.start({ run_gen: 1, delivered: [{ event_id: E1, origin: "operator" }] });
    const res = await s.call("reply", { event_ids: [E1], text: "x", kind: "info" });
    expect(res.isError).toBe(true);
    expect(text(res)).toBe("E_INTERNAL: projectd returned an invalid reply result");
    expect(s.ctx.run.unacked).toEqual([E1]);
  });

  it("uses the per-method timeout from welcome.limits and maps no answer to E_UNAVAILABLE", async () => {
    const w = welcomeFor("readonly");
    w.limits = { ...w.limits, req_timeout_ms: 20, req_timeout_ms_by_method: { web_fetch: 60 } };
    const s = await boot(w);
    const t0 = performance.now();
    const fetched = await s.call("web_fetch", { url: "https://example.com/" });
    const fetchMs = performance.now() - t0;
    expect(text(fetched)).toBe("E_UNAVAILABLE: projectd did not answer web_fetch within 60 ms");
    expect(fetchMs).toBeGreaterThanOrEqual(55);
    const listed = await s.call("files_list", {});
    expect(text(listed)).toBe("E_UNAVAILABLE: projectd did not answer files_list within 20 ms");
  });

  it("fails an in-flight call with E_UNAVAILABLE when the channel closes", async () => {
    const s = await boot(welcomeFor("code"));
    const pending = s.call("wake_me", { in_minutes: 5, reason: "poll" });
    await new Promise((r) => setImmediate(r));
    s.parentEnd.end(); // like the factory test: on Node 22 a destroyed duplexPair end does not end its peer
    const res = await pending;
    expect(res.isError).toBe(true);
    expect(text(res)).toBe("E_UNAVAILABLE: supervisor unavailable");
  });
});

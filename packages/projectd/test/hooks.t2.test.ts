// M3-3 (T2): the package hooks in real pi 1.7.0 children over pp-faux (03 §2.2). S21 first (raw args), then the
// stage-A regressions S3 (terminating batch, with both variants), S2 (nudge) and S13 (compaction cancel). A test-side
// responder stands in for projectd's role-tool handlers (M3-6, M3-7, M4).

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { batch, error, type Script, type Step, terminal, text, tool } from "@pp/faux/script";
import { type Payload, ROLE_TOOLS, type RunStartPayload } from "@pp/protocol";
import { describe, expect, it } from "vitest";
import type { ChildRequest } from "../src/agent/channel.ts";
import { isOverflowStop, rotationFor } from "../src/agent/compaction.ts";
import { type HandshakeExpect, runHandshake, type WelcomeBody } from "../src/agent/handshake.ts";
import { promptCoordinator } from "../src/agent/run-start.ts";
import type { BackendEvent } from "../src/backend/types.ts";
import { realClock } from "../src/clock/index.ts";
import type { ThreadType } from "../src/host/types.ts";
import { BUILD, PI_PIN, PKG_VERSION } from "../src/version.ts";
import { type PiChild, type SpawnPiOptions, spawnPi } from "./pi-harness.ts";

const EXPECT: HandshakeExpect = { pkgVersion: PKG_VERSION, piVersion: PI_PIN, build: BUILD };
const ULID = (c: string) => `01J${c.repeat(23)}`;
const LIMITS: WelcomeBody["limits"] = {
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
};
const SECTIONS = { role_prompt: "", project_instructions: "", project_memory: "", repo_context: "" };

type Role = "coordinator" | ThreadType;

function welcomeFor(role: Role): WelcomeBody {
  return role === "coordinator"
    ? { role, run_id: "01RUN", run_gen: 1, limits: LIMITS, sections: SECTIONS, tool_names: [...ROLE_TOOLS[role]] }
    : {
        role: "thread",
        thread_type: role,
        run_id: "01RUN",
        run_gen: 1,
        limits: LIMITS,
        sections: SECTIONS,
        // A code thread also names `bash`, so the package's override (M3-4) is the bash in play.
        tool_names: role === "code" ? [...ROLE_TOOLS[role], "bash"] : [...ROLE_TOOLS[role]],
      };
}

interface Harness {
  pc: PiChild;
  reqs: (ChildRequest & { at: number })[];
  frames: { m: string; p: Payload }[];
  /** What the next ack-taking result reports as still unacked. */
  unacked: string[];
}

/** Spawns, answers role tools like projectd would on success, records child frames, runs the handshake. */
async function start(role: Role, script: Script, extra: Omit<SpawnPiOptions, "script"> = {}): Promise<Harness> {
  const pc = await spawnPi({ script, ...(role === "coordinator" ? {} : { thread: role }), ...extra });
  const h: Harness = { pc, reqs: [], frames: [], unacked: [] };
  pc.channel.onEvent((m, p) => h.frames.push({ m, p }));
  pc.channel.setRequestHandler((req) => {
    h.reqs.push({ ...req, at: realClock.monotonicMs() });
    const rest = { unacked: h.unacked, replayed: false };
    switch (req.m) {
      case "report":
        return { ok: true, r: { report_id: ULID("R"), accepted: true, replayed: false } };
      case "reply":
        return { ok: true, r: { message_id: ULID("M"), ...rest } };
      case "no_reply_needed":
        return { ok: true, r: { acked: [], ...rest } };
      case "decision_request":
        return { ok: true, r: { decision_id: ULID("D"), ...rest } };
      case "thread_send":
        return { ok: true, r: { event_id: ULID("S"), thread_state: "running", ...rest } };
      default:
        return { ok: true, r: {} };
    }
  });
  const hs = await runHandshake(pc.channel, EXPECT, welcomeFor(role));
  if (!hs.ok) throw new Error(`handshake: ${hs.reason} ${hs.detail}; ${pc.backend.stderrTail()}`);
  return h;
}

const settledCount = (pc: PiChild) => pc.events.filter((x) => x.e.type === "agent_settled").length;

/** Prompts (with `run_start` for a coordinator when `delivered` is given) and waits for that run to settle. */
async function runOnce(h: Harness, delivered?: RunStartPayload["delivered"]): Promise<BackendEvent[]> {
  const from = h.pc.events.length;
  const n = settledCount(h.pc);
  const res =
    delivered === undefined
      ? await h.pc.backend.prompt("go")
      : await promptCoordinator(h.pc.channel, h.pc.backend, { runGen: 1, delivered, text: "go" });
  expect(res).toEqual({ ok: true });
  const end = realClock.monotonicMs() + 20_000;
  while (settledCount(h.pc) <= n) {
    if (realClock.monotonicMs() > end) throw new Error(`no settle; stderr ${h.pc.backend.stderrTail().slice(-500)}`);
    await new Promise((r) => setTimeout(r, 10));
  }
  return h.pc.events.slice(from).map((x) => x.e);
}

function sessionText(pc: PiChild, role: Role): string {
  const dir =
    role === "coordinator"
      ? join(pc.project.paths.sessions, "coordinator", "1")
      : join(pc.project.paths.sessions, "threads", "th1");
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => readFileSync(join(dir, f), "utf8"))
    .join("");
}

/** The raw `toolCall.arguments` the model sent, from the session file (what pi's stdout `message_end` carries). */
function sessionToolArgs(pc: PiChild, role: Role, id: string): unknown {
  for (const line of sessionText(pc, role).split("\n")) {
    if (line === "") continue;
    const e = JSON.parse(line) as { type?: string; message?: { role?: string; content?: unknown[] } };
    if (e.type !== "message" || e.message?.role !== "assistant") continue;
    for (const c of e.message.content ?? []) {
      const tc = c as { type?: string; id?: string; arguments?: unknown };
      if (tc.type === "toolCall" && tc.id === id) return tc.arguments;
    }
  }
  return undefined;
}

const labels = (h: Harness, kind: string) =>
  h.frames.filter((f) => f.m === "run_label" && f.p["kind"] === kind).map((f) => f.p["tool_call_id"]);
const modelCalls = (ev: BackendEvent[]) => ev.filter((e) => e.type === "message_end").length;
const toolEnds = (ev: BackendEvent[]) =>
  Object.fromEntries(ev.flatMap((e) => (e.type === "tool_end" ? [[e.toolCallId, e.isError]] : [])));

describe("S21: raw args reach projectd with the terminal tool's req (D81)", () => {
  const RUNS = 10;

  it(
    'coordinator decision_request: raw `recommended: "1"` beside the coerced 1, 10/10',
    { timeout: 60_000 },
    async () => {
      const E = ULID("A");
      const steps: Step[] = [];
      for (let i = 0; i < RUNS; i++) {
        steps.push(
          terminal(
            "decision_request",
            { event_ids: [E], question: "ship it?", options: ["yes", "no"], recommended: "1", reason: "s21" },
            `dr${i}`,
          ),
        );
      }
      const h = await start("coordinator", { steps });
      let rawFirst = 0;
      for (let i = 0; i < RUNS; i++) {
        await runOnce(h, [{ event_id: E, origin: "operator" }]);
        const req = h.reqs.find((r) => r.p["tool_call_id"] === `dr${i}`);
        expect(req?.m).toBe("decision_request");
        const raw = sessionToolArgs(h.pc, "coordinator", `dr${i}`);
        expect(raw).toMatchObject({ recommended: "1" });
        expect(req?.p["raw_args"]).toEqual(raw);
        expect(req?.p["args"]).toMatchObject({ recommended: 1 });
        // Arrival order of pi's stdout `message_end` vs the fd-3 req; recorded, not required (the fallback is taken).
        const me = h.pc.events.filter((x) => x.e.type === "message_end")[i];
        if (me !== undefined && req !== undefined && me.at <= req.at) rawFirst++;
      }
      console.log(`S21: stdout message_end seen before the fd-3 req in ${rawFirst}/${RUNS} runs`);
    },
  );

  it(
    'thread report: raw `commands: "make"` beside the coerced ["make"]; non-terminal tools carry no raw_args',
    {
      timeout: 60_000,
    },
    async () => {
      const h = await start("readonly", {
        steps: [
          tool("memory_get", { keys: ["a"] }, "mg"),
          terminal("report", { kind: "done", summary: "s21", deliverables: { commands: "make" } }, "rp"),
        ],
      });
      await runOnce(h);
      const report = h.reqs.find((r) => r.m === "report");
      expect(report?.p["args"]).toMatchObject({ deliverables: { commands: ["make"] } });
      expect(report?.p["raw_args"]).toEqual({ kind: "done", summary: "s21", deliverables: { commands: "make" } });
      expect(h.reqs.find((r) => r.m === "memory_get")?.p).not.toHaveProperty("raw_args");
    },
  );
});

describe("S3: terminating batch (D21, D81)", () => {
  const RUNS = 5;
  const rep = (i: number) => terminal("report", { kind: "done", summary: "s3" }, `rep${i}`);
  const read = (i: number) => tool("read", { path: "README.md" }, `rd${i}`);

  for (const p of [
    { name: "[report, read]", parts: (i: number) => [rep(i), read(i)], blocked: (i: number) => [`rd${i}`] },
    { name: "[read, report]", parts: (i: number) => [read(i), rep(i)], blocked: (i: number) => [`rd${i}`] },
  ]) {
    it(
      `${p.name}: one model call, sibling blocked with E_TERMINAL_BATCH + run_label, report once`,
      {
        timeout: 60_000,
      },
      async () => {
        const steps = Array.from({ length: RUNS }, (_, i) => batch(p.parts(i)));
        const h = await start("readonly", { steps: [...steps, text("not reached")] });
        for (let i = 0; i < RUNS; i++) {
          const ev = await runOnce(h);
          expect(modelCalls(ev)).toBe(1);
          expect(toolEnds(ev)).toEqual({
            [`rep${i}`]: false,
            ...Object.fromEntries(p.blocked(i).map((b) => [b, true])),
          });
        }
        expect(h.reqs.map((r) => r.m)).toEqual(Array(RUNS).fill("report"));
        expect(labels(h, "terminal_reject")).toEqual(Array.from({ length: RUNS }, (_, i) => p.blocked(i)).flat());
        expect(labels(h, "nudge_fired")).toEqual([]);
        const session = sessionText(h.pc, "readonly");
        expect(session).toContain("E_TERMINAL_BATCH: not executed: the terminal call must be last and alone");
        expect(session).not.toContain("not reached");
      },
    );
  }

  it("[report, bash touch marker] in a code thread: the command never runs", { timeout: 60_000 }, async () => {
    // The child's cwd is the project repo, so the markers would land there.
    const g = await start("code", {
      steps: Array.from({ length: RUNS }, (_, i) =>
        batch([rep(i), tool("bash", { command: `touch "$PWD/marker-${i}"` }, `bs${i}`)]),
      ),
    });
    for (let i = 0; i < RUNS; i++) {
      const ev = await runOnce(g);
      expect(modelCalls(ev)).toBe(1);
      expect(toolEnds(ev)).toEqual({ [`rep${i}`]: false, [`bs${i}`]: true });
    }
    for (let i = 0; i < RUNS; i++) expect(existsSync(join(g.pc.project.repo, `marker-${i}`))).toBe(false);
    expect(labels(g, "terminal_reject")).toEqual(Array.from({ length: RUNS }, (_, i) => `bs${i}`));
  });

  it("[reply, no_reply_needed]: both coordinator terminals run and the run ends", { timeout: 60_000 }, async () => {
    const [E1, E2] = [ULID("A"), ULID("B")];
    const steps = Array.from({ length: RUNS }, (_, i) =>
      batch([
        terminal("reply", { event_ids: [E1], text: "hi", kind: "ack" }, `rp${i}`),
        terminal("no_reply_needed", { event_ids: [E2], reason: "noise" }, `nr${i}`),
      ]),
    );
    const h = await start("coordinator", { steps: [...steps, text("not reached")] });
    for (let i = 0; i < RUNS; i++) {
      const ev = await runOnce(h, [
        { event_id: E1, origin: "operator" },
        { event_id: E2, origin: "thread" },
      ]);
      expect(modelCalls(ev)).toBe(1);
      expect(toolEnds(ev)).toEqual({ [`rp${i}`]: false, [`nr${i}`]: false });
    }
    expect(labels(h, "terminal_reject")).toEqual([]);
    expect(labels(h, "nudge_fired")).toEqual([]);
  });

  it(
    "variant [report, read{bad args}]: pi rejects the sibling first, one more turn, report accepted once",
    {
      timeout: 60_000,
    },
    async () => {
      const steps = Array.from({ length: RUNS }, (_, i) => [
        batch([rep(i), tool("read", { nopath: 1 }, `bad${i}`)]),
        text(`after ${i}`),
      ]).flat();
      const h = await start("readonly", { steps });
      for (let i = 0; i < RUNS; i++) {
        const ev = await runOnce(h);
        expect(modelCalls(ev)).toBe(2);
        expect(toolEnds(ev)).toEqual({ [`rep${i}`]: false, [`bad${i}`]: true });
      }
      expect(h.reqs.map((r) => r.m)).toEqual(Array(RUNS).fill("report"));
      expect(labels(h, "terminal_reject")).toEqual([]);
      // The report was accepted, so the run is finished: no nudge.
      expect(labels(h, "nudge_fired")).toEqual([]);
      expect(sessionText(h.pc, "readonly")).toContain("Validation failed");
    },
  );

  it(
    "variant [report, nosuchtool], then a later call: blocked after the accepted report (rule 2)",
    {
      timeout: 60_000,
    },
    async () => {
      const steps = Array.from({ length: RUNS }, (_, i) => [
        batch([rep(i), tool("nosuchtool", {}, `nst${i}`)]),
        read(i),
      ]).flat();
      const h = await start("readonly", { steps: [...steps, text("not reached")] });
      for (let i = 0; i < RUNS; i++) {
        const ev = await runOnce(h);
        expect(modelCalls(ev)).toBe(2);
        expect(toolEnds(ev)).toEqual({ [`rep${i}`]: false, [`nst${i}`]: true, [`rd${i}`]: true });
      }
      expect(h.reqs.map((r) => r.m)).toEqual(Array(RUNS).fill("report"));
      expect(labels(h, "terminal_reject")).toEqual(Array.from({ length: RUNS }, (_, i) => `rd${i}`));
      const session = sessionText(h.pc, "readonly");
      expect(session).toContain("Tool nosuchtool not found");
      expect(session).toContain("E_TERMINAL_BATCH: not executed: a terminal call was already accepted in this run");
      expect(session).not.toContain("not reached");
    },
  );
});

describe("S2: the nudge (D1) fires iff the run is unfinished, once per run", () => {
  it("thread: once when ignored; once and then a report; never after an error stop", { timeout: 60_000 }, async () => {
    const h = await start("readonly", {
      steps: [
        text("no report 1"),
        text("still no report"),
        text("no report 2"),
        terminal("report", { kind: "done", summary: "x" }, "r2"),
        error(400, { message: "400 status code: bad request" }),
        text("spare"),
      ],
    });
    let ev = await runOnce(h);
    expect(modelCalls(ev)).toBe(2);
    ev = await runOnce(h);
    expect(modelCalls(ev)).toBe(2);
    expect(toolEnds(ev)).toEqual({ r2: false });
    expect(labels(h, "nudge_fired")).toHaveLength(2);
    // A provider error stop is projectd's to classify (01 §3.6, K8): no continuation masks it.
    ev = await runOnce(h);
    expect(ev.filter((e) => e.type === "message_end").map((e) => e.type === "message_end" && e.stopReason)).toEqual([
      "error",
    ]);
    expect(labels(h, "nudge_fired")).toHaveLength(2);
    const session = sessionText(h.pc, "readonly");
    expect(session).toContain('"customType":"pp-nudge"');
    expect(session).not.toContain("spare");
  });

  it("coordinator: iff delivered ids (digest members included) are unacked", { timeout: 60_000 }, async () => {
    const [OP, DG, M1, M2, T1, T2, M3] = ["A", "B", "C", "D", "E", "F", "G"].map(ULID) as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    const h = await start("coordinator", {
      steps: [
        // Run 1: all unacked → nudge → reply acks all.
        text("thinking"),
        terminal("reply", { event_ids: [OP, DG, M1, M2], text: "ok", kind: "ack" }, "rp1"),
        // Run 2: a non-terminal ack-taking tool acks everything → no nudge.
        tool("thread_send", { thread_id: "t1", text: "go on", event_ids: [T1] }, "ts2"),
        text("done 2"),
        // Run 3: a digest member stays unacked → nudge once, ignored.
        tool("thread_send", { thread_id: "t1", text: "go on", event_ids: [T2] }, "ts3"),
        text("done 3"),
        text("ignored nudge"),
        // Run 4: nothing delivered → no nudge.
        text("idle"),
        text("spare"),
      ],
    });
    h.unacked = [];
    let ev = await runOnce(h, [
      { event_id: OP, origin: "operator" },
      { event_id: DG, origin: "digest" },
      { event_id: M1, origin: "thread" },
      { event_id: M2, origin: "thread" },
    ]);
    expect(modelCalls(ev)).toBe(2);
    expect(labels(h, "nudge_fired")).toHaveLength(1);
    const nudge = sessionText(h.pc, "coordinator");
    for (const id of [OP, DG, M1, M2]) expect(nudge).toContain(id);
    expect(nudge).toContain(`${OP} (operator)`);

    h.unacked = [];
    ev = await runOnce(h, [{ event_id: T1, origin: "thread" }]);
    expect(modelCalls(ev)).toBe(2);
    expect(labels(h, "nudge_fired")).toHaveLength(1);

    h.unacked = [M3];
    ev = await runOnce(h, [
      { event_id: T2, origin: "thread" },
      { event_id: M3, origin: "thread" },
    ]);
    expect(modelCalls(ev)).toBe(3);
    expect(labels(h, "nudge_fired")).toHaveLength(2);

    ev = await runOnce(h, []);
    expect(modelCalls(ev)).toBe(1);
    expect(labels(h, "nudge_fired")).toHaveLength(2);
    expect(sessionText(h.pc, "coordinator")).not.toContain("spare");
  });
});

describe("S13: coordinator compaction cancel (D14)", () => {
  const sha = (p: string) => (existsSync(p) ? createHash("sha256").update(readFileSync(p)).digest("hex") : "missing");

  it(
    "threshold and overflow are cancelled with compaction_blocked; the overflow stop is a rotation trigger",
    {
      timeout: 60_000,
    },
    async () => {
      const h = await start(
        "coordinator",
        {
          model: { contextWindow: 4000, maxTokens: 500 },
          // pi compacts only when it finds history older than keepRecentTokens, so the turns are large.
          steps: [
            text(`first ${"a".repeat(2000)}`, { usage: { input: 1200, output: 500 } }),
            text(`second ${"b".repeat(2000)}`, { usage: { input: 2000, output: 500 } }),
            text(`near the limit ${"c".repeat(400)}`, { usage: { input: 3500, output: 100 } }),
            error(400, { message: "prompt is too long: 5200 tokens > 4000 maximum" }),
            text("after overflow"),
            text("spare"),
            text("spare"),
          ],
        },
        {
          settings: (s) => {
            s["compaction"] = { enabled: true, reserveTokens: 1000, keepRecentTokens: 200 };
          },
        },
      );
      const childSettings = join(h.pc.agentDir, "settings.json");
      const homeSettings = join(h.pc.project.piAgentDir, "settings.json");
      const before = [sha(childSettings), sha(homeSettings)];
      for (const m of ["one", "two", "three", "four"]) {
        const n = settledCount(h.pc);
        const res = await h.pc.backend.prompt(`${m} ${"p".repeat(3000)}`);
        if (!res.ok) continue;
        const end = realClock.monotonicMs() + 20_000;
        while (settledCount(h.pc) <= n) {
          if (realClock.monotonicMs() > end) throw new Error(`no settle; ${h.pc.backend.stderrTail().slice(-500)}`);
          await new Promise((r) => setTimeout(r, 10));
        }
      }
      const ends = h.pc.events.flatMap((x) => (x.e.type === "message_end" ? [x.e] : []));
      const blocked = h.frames.filter((f) => f.m === "compaction_blocked").map((f) => f.p["reason"]);
      expect(blocked).toContain("threshold");
      expect(blocked).toContain("overflow");
      expect(sessionText(h.pc, "coordinator")).not.toContain('"type":"compaction"');
      expect([sha(childSettings), sha(homeSettings)]).toEqual(before);
      expect(ends.filter((e) => isOverflowStop(e))).toHaveLength(1);
      expect(rotationFor({ kind: "compaction_blocked", reason: "overflow" })).toBe("now");
      expect(rotationFor({ kind: "compaction_blocked", reason: "threshold" })).toBe("at_settle");
    },
  );
});

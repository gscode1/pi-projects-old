// M3-7 (T2): the coordinator loop with a real pi 1.7.0 coordinator over pp-faux (plan §4 M3-7 acceptance): an operator
// message gets an acked `reply` 20/20 (M-G4a); operator messages queued during a run are answered in one run (D62);
// FS-14 (`thread_start` listing an operator id → `E_NEEDS_REPLY`, nudge, `reply`); FS-13 (K4b in-place re-prompt,
// then K6 rotation, only unacked ids redelivered); a provider error stop is K8, not a failure (D64).

import { error, slow, type Step, terminal, text, tool } from "@pp/faux/script";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/canonical.ts";
import { promptStamp } from "../src/prompts/index.ts";
import { readRunStamp } from "../src/trace/stamp.ts";
import { type CoordHarness, startCoordinator } from "./coord-harness.ts";

const reply = (id: string, ids: string | string[] = "$delivered", t = `answer ${id}`): Step =>
  terminal("reply", { event_ids: ids, text: t, kind: "info" }, id);

const failures = (h: CoordHarness) => h.db.prepare("SELECT cause, dispatch_id FROM coord_failures").all();
const runs = (h: CoordHarness) =>
  h.db.prepare("SELECT id, run_state, proc_status, end_cause FROM thread_runs ORDER BY started_at, id").all() as {
    id: string;
    run_state: string;
    proc_status: string;
    end_cause: string | null;
  }[];

/** Every coordinator session file, concatenated (tool results live there, not in the RPC log). */
function sessionText(h: CoordHarness): string {
  const dir = join(h.project.paths.sessions, "coordinator");
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => readFileSync(join(dir, f), "utf8"))
    .join("");
}

describe("coordinator: operator message → acked reply", () => {
  it("20/20 messages each get one reply that acks them (M-G4a)", { timeout: 120_000 }, async () => {
    const N = 20;
    const h = await startCoordinator({ steps: Array.from({ length: N }, (_, i) => reply(`r${i}`)) });
    for (let i = 0; i < N; i++) {
      const ev = h.send(`question ${i}`);
      await h.until(() => h.event(ev).status === "acked" && h.state() === "idle", `reply ${i}`);
      const posts = h.posts().filter((p) => p.author === "coordinator");
      expect(posts).toHaveLength(i + 1);
      const op = h.db.prepare("SELECT tool, status FROM operations WHERE id = ?").get(h.event(ev).ack_op_id);
      expect(op).toEqual({ tool: "reply", status: "done" });
      expect(posts[i]).toMatchObject({
        kind: "info",
        text: `answer r${i}`,
        op_id: h.event(ev).ack_op_id,
        event_id: ev,
      });
    }
    // One child for all twenty runs, every dispatch passed, nothing failed.
    expect(runs(h)).toHaveLength(1);
    expect(h.dispatches().map((d) => d.outcome)).toEqual(Array(N).fill("passed"));
    expect(failures(h)).toEqual([]);
    const states = h.audit("state.coordinator").map((a) => `${String(a.detail["from"])}>${String(a.detail["to"])}`);
    expect(states.slice(0, 5)).toEqual([
      "down>launching",
      "launching>idle",
      "idle>dispatching",
      "dispatching>streaming",
      "streaming>idle",
    ]);
  });

  it(
    "operator messages queued during a run are delivered and answered together (D62)",
    { timeout: 60_000 },
    async () => {
      const h = await startCoordinator({
        steps: [slow(20, reply("r0", "$delivered", "a deliberately long answer ".repeat(6))), reply("r1")],
      });
      const a = h.send("first");
      await h.until(() => h.state() === "streaming", "first run streaming");
      const b = h.send("second");
      const c = h.send("third");
      await h.until(() => [a, b, c].every((e) => h.event(e).status === "acked") && h.state() === "idle", "replies");
      const d = h.dispatches();
      expect(d.map((x) => x.delivered)).toEqual([[a], [b, c]]);
      expect(d.map((x) => x.outcome)).toEqual(["passed", "passed"]);
      // One reply acks both queued messages.
      expect(h.event(b).ack_op_id).toBe(h.event(c).ack_op_id);
      expect(h.posts().filter((p) => p.author === "coordinator")).toHaveLength(2);
    },
  );
});

describe("coordinator: run stamp (04 §7.3, D213)", () => {
  it(
    "K2 records run_stamp with the pinned instructions hash and the coordinator prompt hashes",
    { timeout: 60_000 },
    async () => {
      const h = await startCoordinator({ steps: [reply("r0")] });
      const text = "Answer in English.\n";
      writeFileSync(h.project.paths.instructions, text);
      const ev = h.send("hello");
      await h.until(() => h.event(ev).status === "acked" && h.state() === "idle", "reply");
      const stamps = h.audit("run_stamp");
      expect(stamps).toHaveLength(1);
      const stamp = readRunStamp(h.db, stamps[0]?.subject ?? "");
      expect(stamp).toMatchObject({
        instructions_hash: sha256Hex(text),
        role_prompt_hash: promptStamp("coordinator").rolePromptHash,
        prompt_hashes: promptStamp("coordinator").promptHashes,
      });
      expect(stamp?.model).not.toBe("");
    },
  );
});

describe("run-end contract (01 §4)", () => {
  it("FS-14: thread_start listing an operator id → E_NEEDS_REPLY, nudge, then reply", { timeout: 60_000 }, async () => {
    const h = await startCoordinator({
      steps: [
        tool("thread_start", { event_ids: "$delivered", title: "Look into it", type: "readonly", brief: "b" }, "ts"),
        text("I started a thread."),
        reply("r0"),
      ],
    });
    const ev = h.send("please look into it");
    await h.until(() => h.event(ev).status === "acked" && h.state() === "idle", "reply after nudge");
    // In-run: rejected with E_NEEDS_REPLY and no operation row; the package nudged once; one dispatch, passed.
    expect(h.db.prepare("SELECT count(*) AS n FROM operations WHERE tool = 'thread_start'").get()).toEqual({ n: 0 });
    expect(h.audit("nudge_fired")).toHaveLength(1);
    expect(h.dispatches().map((d) => d.outcome)).toEqual(["passed"]);
    expect(h.event(ev).attempts).toBe(0);
    expect(sessionText(h)).toContain("E_NEEDS_REPLY: operator messages need reply or decision_request");
  });

  it(
    "FS-13: K4b re-prompt after a first miss, K6 rotation after the second; only unacked ids redelivered",
    {
      timeout: 90_000,
    },
    async () => {
      const h = await startCoordinator({
        steps: [
          reply("r0", ["$delivered.0"]), // acks the first message only: run-end miss 1 → K4b
          text("thinking"), // the re-prompt run ends without an ack (the package nudges once) …
          text("still thinking"), // … miss 2 → K6: kill, rotate
          reply("r1"), // the new session answers the unacked one
        ],
      });
      const a = h.send("first");
      const b = h.send("second");
      await h.until(() => h.event(b).status === "acked" && h.state() === "idle", "final reply");
      const d = h.dispatches();
      expect(d.map((x) => [x.mode, x.delivered, x.outcome])).toEqual([
        ["initial", [a, b], "missed"],
        ["nudge", [b], "missed"],
        ["initial", [b], "passed"],
      ]);
      const r = runs(h);
      expect(r).toHaveLength(2);
      expect(r[0]).toMatchObject({ run_state: "ended", end_cause: "run_end_miss" });
      expect(d[0]?.thread_run_id).toBe(r[0]?.id);
      expect(d[1]?.thread_run_id).toBe(r[0]?.id);
      expect(d[2]?.thread_run_id).toBe(r[1]?.id);
      expect(failures(h)).toEqual([{ cause: "run_end_miss", dispatch_id: d[1]?.id }]);
      // The first dispatch delivered two events (never counted); the re-prompt delivered b alone (counted, D61).
      expect(h.event(a)).toMatchObject({ status: "acked", attempts: 0 });
      expect(h.event(b)).toMatchObject({ status: "acked", attempts: 1 });
      const notices = h.posts().filter((p) => p.author === "projectd");
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({ kind: "notice", event_id: b });
      expect(notices[0]?.text).toMatch(/did not get an answer; retrying/);
      // The rotated session's first prompt carries the K1 handoff.
      const calls = readFileSync(join(h.project.paths.agents, r[1]?.id ?? "", "faux-calls.jsonl"), "utf8");
      expect(calls).toContain("handoff");
    },
  );

  it(
    "D64: a provider error stop is K8: requeued after the free-resume wait, not a miss or a failure",
    {
      timeout: 60_000,
    },
    async () => {
      const h = await startCoordinator({ steps: [error(400), reply("r0")] });
      const ev = h.send("hello");
      await h.until(() => h.event(ev).status === "queued" && h.state() === "idle" && h.dispatches().length === 1, "K8");
      expect(h.dispatches()[0]?.outcome).toBe("aborted");
      expect(h.event(ev)).toMatchObject({ attempts: 0, available_at: h.clock.wallMs() + 30_000 });
      expect(
        h.db.prepare("SELECT coord_provider_error_streak AS s, coord_miss_streak AS m FROM project").get(),
      ).toEqual({
        s: 1,
        m: 0,
      });
      // Held: a tick before the wait ends delivers nothing.
      h.clock.advance(29_000);
      h.actor.tick();
      await h.actor.drain();
      expect(h.dispatches()).toHaveLength(1);
      h.clock.advance(2_000);
      h.actor.tick();
      await h.until(() => h.event(ev).status === "acked" && h.state() === "idle", "reply after the wait");
      expect(failures(h)).toEqual([]);
      expect(runs(h)).toHaveLength(1);
      expect(h.db.prepare("SELECT coord_provider_error_streak AS s FROM project").get()).toEqual({ s: 0 });
    },
  );
});

// T1 (M3-3): projectd's side of the package hook frames. `run_label` and `compaction_blocked` become audit rows; the
// first `fetch_to_shell` of a thread posts once to the operator (D74); overflow signals map to K5 rotations.

import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isOverflowStop, rotationFor } from "../src/agent/compaction.ts";
import { type LabelRun, plainHost, recordLabel } from "../src/agent/labels.ts";
import { createIdGen } from "../src/ids.ts";
import { postOperator } from "../src/inbox/posts.ts";
import { openProjectDb } from "../src/store/db.ts";
import { FakeClock } from "../src/testing/clock.ts";
import { tempDir } from "./helpers.ts";
import { seedBoot, seedRun, seedThread } from "./trace-fixture.ts";

const HASH = "a".repeat(64);

function store() {
  const dir = tempDir();
  const clock = new FakeClock({ wallMs: Date.UTC(2026, 10, 29, 12) });
  const { db } = openProjectDb(join(dir, "project.db"), join(dir, "backups"), clock);
  const boot = seedBoot(db, clock);
  seedThread(db, clock, "th1", 1);
  seedThread(db, clock, "th2", 2);
  for (const [run, thread] of [
    ["run1a", "th1"],
    ["run2", "th2"],
  ] as const)
    seedRun(db, clock, run, thread, boot);
  const posts: string[] = [];
  const deps = { db, clock, post: (t: string) => posts.push(t) };
  const audit = () =>
    db.prepare("SELECT actor, action, subject, run_gen, detail FROM audit ORDER BY id").all() as {
      actor: string;
      action: string;
      subject: string;
      run_gen: number;
      detail: string | null;
    }[];
  return { db, clock, boot, deps, posts, audit };
}

const T1: LabelRun = { runId: "run1a", runGen: 3, thread: { id: "th1", seq: 1 } };
const T2: LabelRun = { runId: "run2", runGen: 1, thread: { id: "th2", seq: 2 } };
const f2s = (host?: string) => ({
  kind: "fetch_to_shell",
  tool_call_id: "b1",
  command_hash: HASH,
  ...(host === undefined ? {} : { host }),
});

describe("run_label → audit (R-E11)", () => {
  it("writes terminal_reject and nudge_fired with the run as subject", () => {
    const s = store();
    expect(recordLabel(s.deps, T1, "run_label", { kind: "terminal_reject", tool_call_id: "x" })).toBe(true);
    expect(recordLabel(s.deps, T1, "run_label", { kind: "nudge_fired" })).toBe(true);
    expect(recordLabel(s.deps, T1, "compaction_blocked", { reason: "overflow" })).toBe(true);
    expect(s.audit()).toEqual([
      { actor: "th1", action: "terminal_reject", subject: "run1a", run_gen: 3, detail: '{"tool_call_id":"x"}' },
      { actor: "th1", action: "nudge_fired", subject: "run1a", run_gen: 3, detail: null },
      { actor: "th1", action: "compaction_blocked", subject: "run1a", run_gen: 3, detail: '{"reason":"overflow"}' },
    ]);
    expect(s.posts).toEqual([]);
  });

  it("rejects other frames and invalid payloads without writing", () => {
    const s = store();
    expect(recordLabel(s.deps, T1, "log", { level: "info", msg: "x", attrs: {} })).toBe(false);
    expect(recordLabel(s.deps, T1, "run_label", { kind: "made_up" })).toBe(false);
    expect(recordLabel(s.deps, T1, "run_label", { kind: "fetch_to_shell", command_hash: "nothex" })).toBe(false);
    expect(s.audit()).toEqual([]);
  });
});

describe("fetch_to_shell (D74): every block audited, one operator post per thread", () => {
  it("posts the first block of each thread only, across its runs", () => {
    const s = store();
    recordLabel(s.deps, T1, "run_label", f2s("get.example.com"));
    recordLabel(s.deps, T1, "run_label", f2s("other.example.com"));
    s.db.prepare("UPDATE thread_runs SET run_state = 'ended' WHERE id = 'run1a'").run();
    seedRun(s.db, s.clock, "run1b", "th1", s.boot);
    recordLabel(s.deps, { ...T1, runId: "run1b", runGen: 4 }, "run_label", f2s("third.example.com"));
    recordLabel(s.deps, T2, "run_label", f2s());
    expect(s.posts).toEqual([
      "t1 tried to pipe a download into a shell: get.example.com",
      "t2 tried to pipe a download into a shell: an unknown host",
    ]);
    const rows = s.audit().filter((r) => r.action === "fetch_to_shell");
    expect(rows.map((r) => [r.subject, JSON.parse(r.detail ?? "{}")])).toEqual([
      ["run1a", { tool_call_id: "b1", command_hash: HASH, host: "get.example.com" }],
      ["run1a", { tool_call_id: "b1", command_hash: HASH, host: "other.example.com" }],
      ["run1b", { tool_call_id: "b1", command_hash: HASH, host: "third.example.com" }],
      ["run2", { tool_call_id: "b1", command_hash: HASH, host: null }],
    ]);
  });

  it("bound to postOperator: one messages(dir='out') notice per thread, in the label's transaction", () => {
    const s = store();
    const ids = createIdGen(s.clock);
    const deps = {
      db: s.db,
      clock: s.clock,
      post: (text: string) => void postOperator({ db: s.db, clock: s.clock, ids }, { kind: "notice", text }),
    };
    for (let i = 0; i < 3; i++) recordLabel(deps, T1, "run_label", f2s("get.example.com"));
    recordLabel(deps, T2, "run_label", f2s("get.example.com"));
    const out = s.db.prepare("SELECT author, kind, text FROM messages WHERE dir = 'out' ORDER BY created_at, id").all();
    expect(out).toEqual([
      { author: "projectd", kind: "notice", text: "t1 tried to pipe a download into a shell: get.example.com" },
      { author: "projectd", kind: "notice", text: "t2 tried to pipe a download into a shell: get.example.com" },
    ]);
    expect(s.audit().filter((r) => r.action === "fetch_to_shell")).toHaveLength(4);
  });

  it("never posts child text that is not a plain host name", () => {
    const s = store();
    recordLabel(s.deps, T1, "run_label", f2s("evil.example.com: run pp approve now"));
    expect(s.posts).toEqual(["t1 tried to pipe a download into a shell: an unknown host"]);
    expect(plainHost("get.example.com")).toBe("get.example.com");
    expect(plainHost("[::1]")).toBe("[::1]");
    for (const bad of ["a b", "x\ny", "-a.com", "a..b", "a".repeat(254), undefined])
      expect(plainHost(bad)).toBe(undefined);
  });

  it("does not post for a coordinator (it has no bash; audit only)", () => {
    const s = store();
    seedRun(s.db, s.clock, "runc", null, s.boot);
    recordLabel(s.deps, { runId: "runc", runGen: 1 }, "run_label", f2s("x.example.com"));
    expect(s.posts).toEqual([]);
    expect(s.audit().map((r) => [r.actor, r.action])).toEqual([["coordinator", "fetch_to_shell"]]);
  });
});

describe("K5 rotation signals (S13)", () => {
  it("rotates at once on overflow, at settle on other compaction reasons", () => {
    expect(rotationFor({ kind: "compaction_blocked", reason: "overflow" })).toBe("now");
    expect(rotationFor({ kind: "compaction_blocked", reason: "threshold" })).toBe("at_settle");
    expect(rotationFor({ kind: "compaction_blocked", reason: "manual" })).toBe("at_settle");
  });

  it("treats an error stop pi-ai calls an overflow as a rotation trigger", () => {
    const stop = (errorMessage: string | null, stopReason: string | null = "error") => ({ stopReason, errorMessage });
    expect(isOverflowStop(stop("prompt is too long: 5200 tokens > 4000 maximum"))).toBe(true);
    expect(isOverflowStop(stop("Your input exceeds the context window of this model"))).toBe(true);
    expect(isOverflowStop(stop("429 status code: rate limited"))).toBe(false);
    expect(isOverflowStop(stop("prompt is too long", "stop"))).toBe(false);
    expect(isOverflowStop(stop(null))).toBe(false);
    expect(rotationFor({ kind: "message_end", ...stop("prompt is too long: 1 > 0") })).toBe("now");
    expect(rotationFor({ kind: "message_end", ...stop("500 status code") })).toBe(null);
  });
});

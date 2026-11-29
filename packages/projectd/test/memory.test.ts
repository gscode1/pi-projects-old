// M4-11 (T1): the memory and proposal handlers (03 §6.2-§6.4, 04 §1.2): source validation with projectd-set
// `source_kind`, reserved prefixes (`E_RESERVED`), caps, revisions (`E_STALE_REVISION`), expiry, the D37 secret
// filter (a git sha passes), and the proposal lifecycle with `memory.proposal_ttl`.

import { describe, expect, it } from "vitest";
import type { ChildRequest, RequestOutcome } from "../src/agent/channel.ts";
import { loadMemory } from "../src/coord/context.ts";
import { CoordinatorTools, type ToolRun } from "../src/coord/tools.ts";
import { commitDispatch } from "../src/inbox/dispatch.ts";
import { acceptOperatorMessage, enqueueEvent } from "../src/inbox/events.ts";
import { MEMORY_MAX_ROWS, secretShape } from "../src/memory/rules.ts";
import { expireProposals, writeMemory } from "../src/memory/store.ts";
import { memoryCoordinatorHandlers } from "../src/memory/coordinator.ts";
import { memoryThreadHandlers } from "../src/memory/thread.ts";
import type { MemoryThreadDeps } from "../src/memory/tools.ts";
import { Operations } from "../src/ops/operations.ts";
import { renderMemory } from "../src/prompts/render.ts";
import { THREAD_TOOL_HANDLERS, type ThreadToolDeps, ThreadTools } from "../src/thread/tools.ts";
import { inboxStore } from "./inbox-fixture.ts";

const DAY = 86_400_000;
const GIT_SHA = "9d82458f1c0e4b2a7d3e6f5a8b9c0d1e2f3a4b5c";

function setup() {
  const s = inboxStore();
  const ops = new Operations({ txns: s.txns, clock: s.clock, ids: s.ids });
  const t1 = s.thread(1);
  const op = s.db
    .transaction(() => acceptOperatorMessage(s.ctx, { channel: "cli", externalId: "m1", text: "we use pnpm" }))
    .immediate();
  const c = s.txns.tx("dispatch", () =>
    commitDispatch(s.ctx, { owner: "coordinator", threadRunId: s.coordRun, mode: "initial", eventIds: [op.eventId] }),
  );
  const run: ToolRun = { dispatchId: c.dispatchId, runGen: c.runGen, scope: c.scopeEventId, terminalAccepted: false };
  const tools = new CoordinatorTools({
    db: s.db,
    txns: s.txns,
    clock: s.clock,
    ids: s.ids,
    ops,
    push: () => false,
    onOutbound: () => undefined,
    run: () => run,
    handlers: new Map(memoryCoordinatorHandlers({ db: s.db, txns: s.txns, clock: s.clock, ids: s.ids, ops })),
  });
  let n = 0;
  const call = (m: string, args: unknown) => {
    const p: ChildRequest["p"] = { tool_call_id: `c${++n}`, args };
    return tools.handle({ id: n, m, p }) as RequestOutcome;
  };

  // A thread run with its own dispatch: the scope of its `propose_fact` operations.
  const brief = enqueueEvent(s.ctx, { kind: "brief", target: "t1", payload: { text: "look" } });
  const td = s.txns.tx("dispatch", () =>
    commitDispatch(s.ctx, { owner: "t1", threadRunId: t1.runId, mode: "initial", eventIds: [brief] }),
  );
  let threadRun: { scope: string; dispatchId: string; runGen: number } | undefined = {
    scope: td.scopeEventId,
    dispatchId: td.dispatchId,
    runGen: td.runGen,
  };
  const memory: MemoryThreadDeps = {
    db: s.db,
    txns: s.txns,
    clock: s.clock,
    ids: s.ids,
    ops,
    run: (tid) => (tid === "t1" ? threadRun : undefined),
  };
  const deps = { memory } as unknown as ThreadToolDeps;
  const proposeHandler = new Map(memoryThreadHandlers).get("propose_fact");
  const propose = (args: Record<string, unknown>) => {
    try {
      const r = proposeHandler?.(deps, args, { threadId: "t1", threadType: "code", toolCallId: "x" });
      return { ok: true as const, r: r as Record<string, unknown> };
    } catch (e) {
      return { ok: false as const, code: (e as { code?: string }).code };
    }
  };
  const threadTools = new ThreadTools(deps);
  const threadCall = (threadType: "readonly" | "code", m: string, args: unknown) =>
    threadTools.handle({ threadId: "t1", threadType }, { id: 1, m, p: { tool_call_id: "tc", args } });
  const endThreadRun = () => (threadRun = undefined);

  /** A card row in `status`, with `answer` (02 `decisions`). */
  function card(status: "open" | "resolved", answer: number | null): string {
    const id = s.ids();
    const opId = s.ids();
    s.db
      .prepare(
        `INSERT INTO operations (id, scope, actor, tool, class, identity_digest, args_digest, args, status, created_at)
         VALUES (?, 'sys:test:card', 'coordinator', 'decision_request', 'db', ?, 'x', '{}', 'done', 0)`,
      )
      .run(opId, id);
    s.db
      .prepare(
        `INSERT INTO decisions (id, question, options, recommended, reason, origin, status, resolved_by, answer,
           op_id, created_at)
         VALUES (?, 'q?', '["a","b"]', 0, 'r', 'coordinator', ?, ?, ?, ?, 0)`,
      )
      .run(id, status, status === "resolved" ? "operator" : null, answer, opId);
    return id;
  }

  return { s, op, call, propose, card, threadCall, endThreadRun };
}

type Out = ReturnType<ReturnType<typeof setup>["call"]>;
const err = (r: Out) => (r.ok ? undefined : r.e.code);
const res = (r: Out) => (r.ok ? (r.r as Record<string, unknown>) : { error: r.e });

describe("secret-shape filter (D37 as amended, D114)", () => {
  it.each([
    ["sk-proj-abcdef0123456789"],
    ["token ghp_abcdefghijklmnop0123"],
    ["github_pat_11ABCDEFG0123456789"],
    ["slack xoxb-1234567890-abcdef"],
    ["AKIAIOSFODNN7EXAMPLE"],
    ["-----BEGIN OPENSSH PRIVATE KEY-----"],
    ["aGVsbG8gd29ybGQgdGhpcyBpcyBhIHNlY3JldCB2YWx1ZQ=="],
  ])("rejects %s", (v) => {
    expect(secretShape(v)).toBeDefined();
  });

  it.each([
    [`release is at ${GIT_SHA}`],
    ["sha256 " + "ab".repeat(32)],
    ["task-runner uses sk-learn and a risk-free plan"],
    ["ids like 01JAAAAAAAAAAAAAAAAAAAAAAA"],
    ["use `gh auth` for GitHub credentials"],
  ])("passes %s", (v) => {
    expect(secretShape(v)).toBeUndefined();
  });
});

describe("memory_set / memory_get / memory_delete (coordinator)", () => {
  it("writes with a valid source; source_kind comes from the cited id, provenance renders from the store", () => {
    const t = setup();
    const r = t.call("memory_set", {
      key: "build/tool",
      value: "pnpm",
      source_id: t.op.messageId,
      expected_revision: 0,
    });
    expect(res(r)).toEqual({ key: "build/tool", revision: 1, replayed: false });
    expect(t.s.db.prepare("SELECT source_kind, source_id, thread_proposed FROM memory").get()).toEqual({
      source_kind: "operator_message",
      source_id: t.op.messageId,
      thread_proposed: 0,
    });
    // A model cannot name the kind itself: the schema is strict.
    expect(
      err(
        t.call("memory_set", {
          key: "x",
          value: "v",
          source_id: t.op.messageId,
          expected_revision: 0,
          source_kind: "operator_cli",
        }),
      ),
    ).toBe("E_SCHEMA");
    const got = res(t.call("memory_get", { prefix: "build/" }));
    expect(got["rows"]).toEqual([
      { key: "build/tool", value: "pnpm", provenance: expect.stringMatching(/^\[operator \d{4}-/), revision: 1 },
    ]);
    expect(t.s.db.prepare("SELECT old_value, new_value, revision, source_kind FROM memory_history").all()).toEqual([
      { old_value: null, new_value: "pnpm", revision: 1, source_kind: "operator_message" },
    ]);
    const audit = t.s.db.prepare("SELECT detail FROM audit WHERE action = 'memory_set'").get() as { detail: string };
    expect(audit.detail).not.toContain("pnpm");
    // renderMemory (M3-9) shows the same row with the same tag.
    expect(renderMemory(loadMemory(t.s.db), t.s.clock.wallMs())).toMatch(/^\[operator .+Z\] build\/tool: pnpm$/);
  });

  it("rejects an unknown id, an attached-thread line, an unanswered card; accepts a resolved card", () => {
    const t = setup();
    const set = (source_id: string, key = "k") =>
      t.call("memory_set", { key, value: "v", source_id, expected_revision: 0 });
    expect(err(set("01JAAAAAAAAAAAAAAAAAAAAAAA"))).toBe("E_INVALID_SOURCE");
    // An operator line typed into `pp attach` is an operator_attached event, never a memory source (03 §6.2).
    const msg = t.s.ids();
    t.s.db
      .prepare(
        `INSERT INTO messages (id, dir, channel, author, kind, text, created_at)
         VALUES (?, 'in', 'attach', 'operator', 'chat', 'save this', 0)`,
      )
      .run(msg);
    const ev = enqueueEvent(t.s.ctx, {
      kind: "operator_attached",
      target: "t1",
      payload: { text: "x" },
      messageId: msg,
    });
    t.s.db.prepare("UPDATE messages SET event_id = ? WHERE id = ?").run(ev, msg);
    expect(err(set(msg))).toBe("E_INVALID_SOURCE");
    expect(err(set(t.card("open", null)))).toBe("E_INVALID_SOURCE");
    const resolved = t.card("resolved", 1);
    expect(res(set(resolved))).toMatchObject({ revision: 1 });
    expect(res(t.call("memory_get", { keys: ["k"] }))["rows"]).toEqual([
      { key: "k", value: "v", provenance: `[decision ${resolved}]`, revision: 1 },
    ]);
    // A failed call leaves no operation row behind, so it can be made again.
    expect(t.s.db.prepare("SELECT count(*) AS n FROM operations WHERE tool = 'memory_set'").get()).toEqual({ n: 1 });
  });

  it("reserved prefixes are E_RESERVED for tools and writable by the operator CLI path (D3)", () => {
    const t = setup();
    for (const key of ["policy/push", "approval/x", "cred/gh", "env/path"]) {
      const r = t.call("memory_set", { key, value: "v", source_id: t.op.messageId, expected_revision: 0 });
      expect(r).toMatchObject({
        ok: false,
        e: { code: "E_RESERVED", message: expect.stringContaining("pp memory set") },
      });
    }
    expect(err(t.call("memory_delete", { key: "env/x", expected_revision: 1, source_id: t.op.messageId }))).toBe(
      "E_RESERVED",
    );
    expect(t.propose({ key: "cred/gh", value: "use gh auth", evidence: "README" })).toEqual({
      ok: false,
      code: "E_RESERVED",
    });
    // The seam `pp memory set` (M7) uses: source operator_cli, reserved keys allowed.
    const w = t.s.txns.tx("tool_call", (db) =>
      writeMemory(db, t.s.clock, {
        key: "cred/gh",
        value: "use gh auth",
        expectedRevision: 0,
        source: { kind: "operator_cli", id: "cli" },
        opId: null,
        actor: "operator",
      }),
    );
    expect(w).toEqual({ key: "cred/gh", revision: 1 });
    expect(res(t.call("memory_get", { keys: ["cred/gh"] }))["rows"]).toMatchObject([{ provenance: "[operator cli]" }]);
  });

  it("expected_revision: 0 = new, stale → E_STALE_REVISION with the current revision; repeats replay or conflict", () => {
    const t = setup();
    const set = (value: string, expected_revision: number) =>
      t.call("memory_set", { key: "k", value, source_id: t.op.messageId, expected_revision });
    expect(err(set("a", 1))).toBe("E_STALE_REVISION");
    expect(res(set("a", 0))).toEqual({ key: "k", revision: 1, replayed: false });
    expect(res(set("a", 0))).toEqual({ key: "k", revision: 1, replayed: true });
    expect(err(set("b", 0))).toBe("E_CONFLICT");
    const stale = t.call("memory_set", { key: "k", value: "b", source_id: t.op.messageId, expected_revision: 5 });
    expect(stale).toMatchObject({ ok: false, e: { code: "E_STALE_REVISION", details: { key: "k", revision: 1 } } });
    expect(res(set("b", 1))).toEqual({ key: "k", revision: 2, replayed: false });
    expect(t.s.db.prepare("SELECT value, revision FROM memory").get()).toEqual({ value: "b", revision: 2 });
  });

  it("caps: 50 rows (expired rows do not count), 300 characters, secret values, expires_at in the past", () => {
    const t = setup();
    const set = (key: string, value: string, extra: Record<string, unknown> = {}) =>
      t.call("memory_set", { key, value, source_id: t.op.messageId, expected_revision: 0, ...extra });
    const soon = t.s.clock.wallMs() + 60_000;
    for (let i = 0; i < MEMORY_MAX_ROWS; i++) {
      expect(res(set(`k${i}`, "v", i === 0 ? { expires_at: soon } : {}))).toMatchObject({ revision: 1 });
    }
    expect(err(set("one-more", "v"))).toBe("E_CAP");
    t.s.clock.advance(60_000);
    // k0 expired: memory_get and the prompt leave it out, and the next write purges it.
    expect((res(t.call("memory_get", { keys: ["k0"] }))["rows"] as unknown[]).length).toBe(0);
    expect(renderMemory(loadMemory(t.s.db), t.s.clock.wallMs())).not.toContain("k0:");
    expect(res(set("one-more", "v"))).toMatchObject({ revision: 1 });
    expect(t.s.db.prepare("SELECT count(*) AS n FROM memory").get()).toEqual({ n: MEMORY_MAX_ROWS });
    expect(t.s.db.prepare("SELECT new_value FROM memory_history WHERE key = 'k0' ORDER BY id DESC").get()).toEqual({
      new_value: null,
    });
    // Over 300 characters is the schema's on the tool; 300 code points that are 600 UTF-16 units are the handler's.
    expect(err(set("k1", "x".repeat(301), { expected_revision: 1 }))).toBe("E_SCHEMA");
    expect(() =>
      t.s.txns.tx("tool_call", (db) =>
        writeMemory(db, t.s.clock, {
          key: "wide",
          value: "😀".repeat(301),
          expectedRevision: 0,
          source: { kind: "operator_cli", id: "cli" },
          opId: null,
          actor: "operator",
        }),
      ),
    ).toThrow(expect.objectContaining({ code: "E_CAP" }));
    expect(err(set("k1", "key sk-abcdefghijklmnop", { expected_revision: 1 }))).toBe("E_SECRET");
    expect(res(set("k1", `deployed ${GIT_SHA}`, { expected_revision: 1 }))).toMatchObject({ revision: 2 });
    expect(err(set("k2", "v", { expected_revision: 1, expires_at: t.s.clock.wallMs() }))).toBe("E_SCHEMA");
  });

  it("memory_delete: E_NOT_FOUND, E_STALE_REVISION, a proposal is no source for a delete, then deleted", () => {
    const t = setup();
    const del = (expected_revision: number, source_id = t.op.messageId) =>
      t.call("memory_delete", { key: "k", expected_revision, source_id });
    expect(err(del(1))).toBe("E_NOT_FOUND");
    t.call("memory_set", { key: "k", value: "v", source_id: t.op.messageId, expected_revision: 0 });
    expect(err(del(2))).toBe("E_STALE_REVISION");
    const p = t.propose({ key: "k", value: "w", evidence: "seen" });
    expect(err(del(1, String(p.ok && p.r["proposal_id"])))).toBe("E_INVALID_SOURCE");
    expect(res(del(1))).toEqual({ key: "k", deleted: true, replayed: false });
    expect(t.s.db.prepare("SELECT count(*) AS n FROM memory").get()).toEqual({ n: 0 });
    expect(t.s.db.prepare("SELECT action FROM audit WHERE subject = 'k' ORDER BY id").all()).toEqual([
      { action: "memory_set" },
      { action: "memory_delete" },
    ]);
  });
});

describe("propose_fact and the proposal lifecycle (03 §6.4)", () => {
  it("a thread proposal is an open row plus a coordinator hint; memory_set citing it commits and accepts it", () => {
    const t = setup();
    const p = t.propose({ key: "test/cmd", value: "pnpm test:t1", evidence: "package.json scripts" });
    expect(p.ok).toBe(true);
    const id = String(p.ok && p.r["proposal_id"]);
    expect(t.s.db.prepare("SELECT thread_id, key, status, reason FROM proposals").get()).toEqual({
      thread_id: "t1",
      key: "test/cmd",
      status: "open",
      reason: "package.json scripts",
    });
    const hint = t.s.db
      .prepare("SELECT target, origin, trust, thread_id, status, payload FROM events WHERE kind = 'hint'")
      .get() as { target: string; origin: string; trust: string; thread_id: string; status: string; payload: string };
    expect(hint).toMatchObject({ target: "coordinator", origin: "thread", trust: "data", thread_id: "t1" });
    expect(JSON.parse(hint.payload)).toMatchObject({ proposal_id: id, key: "test/cmd", value: "pnpm test:t1" });
    // Committing under another key is not this proposal.
    expect(err(t.call("memory_set", { key: "other", value: "x", source_id: id, expected_revision: 0 }))).toBe(
      "E_INVALID_SOURCE",
    );
    const r = t.call("memory_set", { key: "test/cmd", value: "pnpm test:t1", source_id: id, expected_revision: 0 });
    expect(res(r)).toMatchObject({ revision: 1 });
    expect(t.s.db.prepare("SELECT status FROM proposals").get()).toEqual({ status: "accepted" });
    expect(t.s.db.prepare("SELECT source_kind, thread_proposed FROM memory").get()).toEqual({
      source_kind: "proposal",
      thread_proposed: 1,
    });
    expect(renderMemory(loadMemory(t.s.db), t.s.clock.wallMs())).toBe("[thread-proposed t1] test/cmd: pnpm test:t1");
    // An accepted proposal cannot be cited again.
    expect(err(t.call("memory_set", { key: "test/cmd", value: "y", source_id: id, expected_revision: 1 }))).toBe(
      "E_INVALID_SOURCE",
    );
  });

  it("expires after memory.proposal_ttl (7 d): it can no longer be committed", () => {
    const t = setup();
    const p = t.propose({ key: "a", value: "b", evidence: "c" });
    const id = String(p.ok && p.r["proposal_id"]);
    t.s.clock.advance(7 * DAY - 1);
    expect(t.s.txns.tx("tool_call", (db) => expireProposals(db, t.s.clock, 7 * DAY))).toBe(0);
    t.s.clock.advance(1);
    // Validation checks the age itself, before any sweep ran.
    expect(t.call("memory_set", { key: "a", value: "b", source_id: id, expected_revision: 0 })).toMatchObject({
      ok: false,
      e: { code: "E_INVALID_SOURCE", message: expect.stringContaining("expired") },
    });
    expect(t.s.db.prepare("SELECT status FROM proposals").get()).toEqual({ status: "open" });
    expect(t.s.txns.tx("tool_call", (db) => expireProposals(db, t.s.clock, 7 * DAY))).toBe(1);
    expect(t.s.db.prepare("SELECT status FROM proposals").get()).toEqual({ status: "expired" });
  });

  it("rejects secrets in value or evidence, oversize values, and more than 50 open proposals; repeats replay", () => {
    const t = setup();
    expect(t.propose({ key: "a", value: "ghp_abcdefghijklmnop0123", evidence: "e" })).toEqual({
      ok: false,
      code: "E_SECRET",
    });
    expect(t.propose({ key: "a", value: "v", evidence: "-----BEGIN RSA PRIVATE KEY-----" })).toEqual({
      ok: false,
      code: "E_SECRET",
    });
    expect(t.propose({ key: "a", value: "😀".repeat(301), evidence: "e" })).toEqual({ ok: false, code: "E_CAP" });
    expect(t.propose({ key: "a", value: GIT_SHA, evidence: "git rev-parse HEAD" }).ok).toBe(true);
    const again = t.propose({ key: "a", value: GIT_SHA, evidence: "git rev-parse HEAD" });
    expect(again).toMatchObject({ ok: true, r: { replayed: true } });
    for (let i = 1; i < 50; i++) expect(t.propose({ key: `k${i}`, value: "v", evidence: "e" }).ok).toBe(true);
    expect(t.propose({ key: "k50", value: "v", evidence: "e" })).toEqual({ ok: false, code: "E_CAP" });
    expect(t.s.db.prepare("SELECT count(*) AS n FROM events WHERE kind = 'hint'").get()).toEqual({ n: 50 });
  });

  it("is registered for threads: readonly and code threads read memory and propose; no run → E_STALE_RUN", async () => {
    const t = setup();
    expect(THREAD_TOOL_HANDLERS.has("memory_get") && THREAD_TOOL_HANDLERS.has("propose_fact")).toBe(true);
    t.call("memory_set", { key: "k", value: "v", source_id: t.op.messageId, expected_revision: 0 });
    expect(await t.threadCall("readonly", "memory_get", { keys: ["k"] })).toMatchObject({
      ok: true,
      r: { rows: [{ key: "k", value: "v", revision: 1 }] },
    });
    expect(
      await t.threadCall("readonly", "memory_set", { key: "k", value: "w", source_id: "x", expected_revision: 1 }),
    ).toMatchObject({ ok: false, e: { code: "E_NOT_ALLOWED" } });
    expect(await t.threadCall("code", "propose_fact", { key: "a", value: "b", evidence: "c" })).toMatchObject({
      ok: true,
      r: { proposal_id: expect.any(String), replayed: false },
    });
    t.endThreadRun();
    expect(await t.threadCall("code", "propose_fact", { key: "a", value: "z", evidence: "c" })).toMatchObject({
      ok: false,
      e: { code: "E_STALE_RUN" },
    });
  });

  it("is a thread tool: the coordinator gets E_NOT_ALLOWED", () => {
    const t = setup();
    expect(err(t.call("propose_fact", { key: "a", value: "b", evidence: "c" }))).toBe("E_NOT_ALLOWED");
  });
});

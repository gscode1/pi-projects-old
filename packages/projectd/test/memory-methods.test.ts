// M7-1 (T1): the operator-socket `memory.get/set/delete` methods (04 §3, D198). Reserved prefixes are accepted here and
// only here (the role tools keep `E_RESERVED`, memory.test.ts); the M4-11 write rules hold; set and delete are
// ancestry-gated, so a thread's bash gets `E_ANCESTRY` and nothing is written.

import { PpError } from "@pp/protocol";
import { describe, expect, it } from "vitest";
import { addMemoryMethods } from "../src/opverbs/memory.ts";
import type { OperatorVerbEnv } from "../src/opverbs/env.ts";
import { coreMethods } from "../src/opsock/index.ts";
import type { ProcEntry, ProcessTable } from "../src/os/proc.ts";
import { Txns } from "../src/store/txn.ts";
import { opsockFixture } from "./opsock-harness.ts";

const GIT_SHA = "9d82458f1c0e4b2a7d3e6f5a8b9c0d1e2f3a4b5c";

async function fixture(opts: { procs?: ProcessTable } = {}) {
  const live: { env?: OperatorVerbEnv } = {};
  const f = await opsockFixture({
    methods: addMemoryMethods(coreMethods(), () => live.env),
    ...(opts.procs === undefined ? {} : { procs: opts.procs }),
  });
  // The memory methods use only the store, the clock and the id generator of the env.
  live.env = { db: f.db, txns: new Txns(f.db), clock: f.clock, ids: f.ids } as unknown as OperatorVerbEnv;
  return f;
}

const failure = async (p: Promise<unknown>): Promise<PpError> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof PpError) return e;
    throw e;
  }
  throw new Error("expected a PpError");
};

describe("memory.* on the operator socket", () => {
  it("accepts reserved prefixes with source operator_cli, and get returns them with provenance", async () => {
    const f = await fixture();
    const c = await f.connect();
    for (const key of ["policy/deploy", "approval/merge", "cred/gh", "env/node"]) {
      expect(await c.call("memory.set", { key, value: "use gh auth", expected_revision: 0 })).toEqual({
        key,
        revision: 1,
      });
    }
    const { rows } = await c.call("memory.get", { keys: ["policy/deploy"] });
    expect(rows).toEqual([{ key: "policy/deploy", value: "use gh auth", provenance: "[operator cli]", revision: 1 }]);
    expect((await c.call("memory.get", {})).rows.map((r) => r.key)).toEqual([
      "approval/merge",
      "cred/gh",
      "env/node",
      "policy/deploy",
    ]);
    expect(f.db.prepare("SELECT source_kind, thread_proposed FROM memory WHERE key = 'cred/gh'").get()).toEqual({
      source_kind: "operator_cli",
      thread_proposed: 0,
    });
    // The source is a command row of the store; the audit carries ids and the revision, never the value.
    const src = f.db.prepare("SELECT source_id FROM memory WHERE key = 'cred/gh'").get() as { source_id: string };
    expect(f.db.prepare("SELECT kind, text FROM messages WHERE id = ?").get(src.source_id)).toEqual({
      kind: "command",
      text: "pp memory set cred/gh",
    });
    const audit = f.db.prepare("SELECT actor, detail FROM audit WHERE action = 'memory_set'").all() as {
      actor: string;
      detail: string;
    }[];
    expect(audit).toHaveLength(4);
    expect(audit.every((a) => a.actor === "operator" && !a.detail.includes("use gh auth"))).toBe(true);
  });

  it("keeps the write rules: E_SECRET, a git sha passes, E_STALE_REVISION, E_CAP", async () => {
    const f = await fixture();
    const c = await f.connect();
    const set = (key: string, value: string, rev = 0) => c.call("memory.set", { key, value, expected_revision: rev });
    expect((await failure(set("cred/x", "ghp_abcdefghijklmnop1234"))).code).toBe("E_SECRET");
    expect(await set("build/sha", GIT_SHA)).toEqual({ key: "build/sha", revision: 1 });
    expect((await failure(set("build/sha", "other", 0))).code).toBe("E_STALE_REVISION");
    expect(await set("build/sha", "other", 1)).toEqual({ key: "build/sha", revision: 2 });
    expect((await failure(set("build/long", "x".repeat(301)))).code).toBe("E_CAP");
    expect((await failure(c.request("memory.set", { key: "Bad Key", value: "v", expected_revision: 0 }))).code).toBe(
      "E_SCHEMA",
    );
    for (let i = 0; i < 49; i++) await set(`pad/k${i}`, "v");
    expect((await failure(set("pad/over", "v"))).code).toBe("E_CAP");
    expect(f.db.prepare("SELECT count(*) AS n FROM memory").get()).toEqual({ n: 50 });
  });

  it("deletes at the current revision, with history and audit", async () => {
    const f = await fixture();
    const c = await f.connect();
    await c.call("memory.set", { key: "policy/x", value: "v", expected_revision: 0 });
    expect((await failure(c.call("memory.delete", { key: "policy/x", expected_revision: 2 }))).code).toBe(
      "E_STALE_REVISION",
    );
    expect(await c.call("memory.delete", { key: "policy/x", expected_revision: 1 })).toEqual({
      key: "policy/x",
      deleted: true,
    });
    expect((await failure(c.call("memory.delete", { key: "policy/x", expected_revision: 1 }))).code).toBe(
      "E_NOT_FOUND",
    );
    expect(f.db.prepare("SELECT new_value, source_kind FROM memory_history ORDER BY id").all()).toEqual([
      { new_value: "v", source_kind: "operator_cli" },
      { new_value: null, source_kind: "operator_cli" },
    ]);
    expect(f.db.prepare("SELECT count(*) AS n FROM audit WHERE action = 'memory_delete'").get()).toEqual({ n: 1 });
  });

  it("honours expires_at, and rejects one not in the future with E_SCHEMA", async () => {
    const f = await fixture();
    const c = await f.connect();
    const now = f.clock.wallMs();
    expect(
      (await failure(c.call("memory.set", { key: "a/b", value: "v", expected_revision: 0, expires_at: now }))).code,
    ).toBe("E_SCHEMA");
    await c.call("memory.set", { key: "a/b", value: "v", expected_revision: 0, expires_at: now + 1000 });
    expect((await c.call("memory.get", { keys: ["a/b"] })).rows[0]?.expires_at).toBe(now + 1000);
  });

  it("is refused to a process inside an agent child (E_ANCESTRY) for set and delete, and writes nothing", async () => {
    const rows: Partial<ProcEntry>[] = [
      { pid: 5000, ppid: 4000, pgid: 5000 },
      { pid: 4000, ppid: 1, pgid: 4000 },
      { pid: process.pid, ppid: 1, pgid: process.pid },
    ];
    const map = new Map(
      rows.map((r) => [
        r.pid ?? 0,
        { ppid: 1, pgid: r.pid ?? 0, sid: undefined, startMs: 0, zombie: false, uid: 0, pid: 0, ...r },
      ]),
    );
    const procs: ProcessTable = {
      startResolutionMs: 10,
      get: (pid) => map.get(pid),
      list: () => [...map.values()],
      kill: () => "esrch",
    };
    const f = await fixture({ procs });
    f.live.current = { pids: new Set([4000]), pgids: new Set([4000]), shellPgids: new Set() };
    const operator = await f.connect();
    await operator.call("memory.set", { key: "policy/p", value: "v", expected_revision: 0 });
    const inside = await f.connect({ pid: 5000 });
    const set = inside.call("memory.set", { key: "policy/q", value: "v", expected_revision: 0 });
    expect((await failure(set)).code).toBe("E_ANCESTRY");
    expect((await failure(inside.call("memory.delete", { key: "policy/p", expected_revision: 1 }))).code).toBe(
      "E_ANCESTRY",
    );
    expect(f.db.prepare("SELECT key FROM memory").all()).toEqual([{ key: "policy/p" }]);
    expect(f.db.prepare("SELECT count(*) AS n FROM messages WHERE kind = 'command'").get()).toEqual({ n: 1 });
    // Reading is not gated (a thread has memory_get anyway).
    expect((await inside.call("memory.get", {})).rows).toHaveLength(1);
  });
});

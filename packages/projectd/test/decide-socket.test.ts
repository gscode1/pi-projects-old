// M6-5 (T1): `decision.answer` over a real operator socket with the shared `decide` client helper (the one under
// `pp decide` and `/pp-decide`): id prefix and label resolution, `--text` re-brief of a projectd card, the loser of a
// race told when, and a process under a child refused (D90).

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { decide, namesCard, resolveCard, resolveOption, soleCard } from "@pp/cli/client";
import { PpError } from "@pp/protocol";
import { describe, expect, it, onTestFinished } from "vitest";
import { createProjectdCard } from "../src/cards/create.ts";
import type { CardEnv } from "../src/cards/env.ts";
import { addCardMethods } from "../src/cards/methods.ts";
import { coreMethods, OperatorSocket } from "../src/opsock/index.ts";
import { Operations } from "../src/ops/operations.ts";
import { systemProcessTable } from "../src/os/proc.ts";
import { NO_CHILDREN } from "./opsock-harness.ts";
import { OperatorClient } from "@pp/cli/client";
import { legacyCoordinatorCard } from "./card-fixture.ts";
import { inboxStore } from "./inbox-fixture.ts";

async function rig() {
  const s = inboxStore();
  const ops = new Operations({ txns: s.txns, clock: s.clock, ids: s.ids });
  const env: CardEnv = { db: s.db, txns: s.txns, clock: s.clock, ids: s.ids, ops };
  const runDir = join(s.dir, "run");
  mkdirSync(runDir, { mode: 0o700 });
  const socketPath = join(runDir, "p1", "op.sock");
  const sock = await OperatorSocket.open({
    socketPath,
    ownedDirs: [join(runDir, "p1")],
    deps: { db: s.db, clock: s.clock, ids: s.ids, projectId: "p1" },
    methods: addCardMethods(coreMethods(), () => env),
    server: { root: "/work/p1", pkgVersion: "0.0.0", piVersion: "1.7.0", build: "test" },
    procs: systemProcessTable,
    liveChildren: () => NO_CHILDREN,
  });
  onTestFinished(() => sock.close());
  const client = await OperatorClient.connect({ socketPath, client: "pp/test" });
  onTestFinished(() => client.close());
  const card = (question = "ship it?"): string => legacyCoordinatorCard(s, env, { question });
  return { s, env, client, card };
}

const code = async (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (e: unknown) => (e instanceof PpError ? e.code : String(e)),
  );

describe("resolving what the operator typed", () => {
  const cards = [
    { decision_id: "01JAAAAAAAAAAAAAAAAAAAAAAA", options: ["sqlite", "postgres", "Postgres replica"] },
    { decision_id: "01JABBBBBBBBBBBBBBBBBBBBBB", options: ["yes", "no"] },
  ];

  it("the sole card, or a refusal listing the open ones", () => {
    const view = cards as unknown as Parameters<typeof soleCard>[0];
    expect(() => soleCard([])).toThrow(expect.objectContaining({ code: "E_NOT_FOUND" }));
    expect(soleCard(view.slice(0, 1)).decision_id).toBe("01JAAAAAAAAAAAAAAAAAAAAAAA");
    expect(() => soleCard(view)).toThrow(/2 open cards/);
  });

  it("a card by full id or unique prefix, any case", () => {
    const view = cards as unknown as Parameters<typeof resolveCard>[0];
    expect(resolveCard(view, "01jaa").decision_id).toBe("01JAAAAAAAAAAAAAAAAAAAAAAA");
    expect(resolveCard(view, "01JABBBBBBBBBBBBBBBBBBBBBB").decision_id).toBe("01JABBBBBBBBBBBBBBBBBBBBBB");
    expect(() => resolveCard(view, "01JA")).toThrow(expect.objectContaining({ code: "E_NOT_FOUND" }));
    expect(() => resolveCard(view, "zzz")).toThrow(expect.objectContaining({ code: "E_NOT_FOUND" }));
  });

  it("an option by index, exact label or unique label prefix", () => {
    const c = cards[0] ?? { decision_id: "", options: [] };
    expect(resolveOption(c, "1")).toBe(1);
    expect(resolveOption(c, "SQLITE")).toBe(0);
    expect(resolveOption(c, "postgres")).toBe(1);
    expect(resolveOption(c, "sql")).toBe(0);
    expect(() => resolveOption(c, "post")).toThrow(expect.objectContaining({ code: "E_SCHEMA" }));
    expect(() => resolveOption(c, "3")).toThrow(expect.objectContaining({ code: "E_SCHEMA" }));
    expect(() => resolveOption(c, "mysql")).toThrow(expect.objectContaining({ code: "E_SCHEMA" }));
  });
});

describe("decide over the operator socket", () => {
  it("answers by id prefix and label; the second answer loses and is told when", async () => {
    const x = await rig();
    const id = x.card();
    const won = await decide(x.client, id.slice(0, 12), "postgres");
    expect(won).toMatchObject({ status: "resolved", decision_id: id, option: 1, note: "answered: postgres" });
    const lost = await decide(x.client, id, "0");
    expect(lost.status).toBe("already_resolved");
    expect(lost.note).toMatch(/^already answered at .*: postgres$/);
    expect(x.s.db.prepare("SELECT answer FROM decisions WHERE id = ?").get(id)).toEqual({ answer: 1 });
  });

  it("a pre-D287 card without a thread: the answer is one event for the coordinator, nothing else wakes", async () => {
    const x = await rig();
    const id = x.card();
    await decide(x.client, id, "0", "and keep it simple");
    const evs = x.s.db.prepare("SELECT target, kind, payload FROM events WHERE kind = 'decision_answer'").all() as {
      target: string;
      kind: string;
      payload: string;
    }[];
    expect(evs).toHaveLength(1);
    expect(evs[0]?.target).toBe("coordinator");
    expect(JSON.parse(evs[0]?.payload ?? "{}")).toMatchObject({
      decision_id: id,
      label: "sqlite",
      text: "and keep it simple",
    });
  });

  it("--text re-briefs a projectd card: refused without text, then the text reaches the thread", async () => {
    const x = await rig();
    const t = x.s.thread(1);
    x.s.db
      .prepare("UPDATE threads SET state = 'waiting_operator', state_cause = 'no_progress' WHERE id = ?")
      .run(t.threadId);
    const id = x.s.txns.tx("decision", (db) =>
      createProjectdCard(x.env, db, { threadId: t.threadId, cause: "no_progress", since: 1 }),
    ).decisionId;
    expect(await code(decide(x.client, id, "re-brief"))).toBe("E_SCHEMA");
    expect(x.s.db.prepare("SELECT status FROM decisions WHERE id = ?").get(id)).toEqual({ status: "open" });
    const r = await decide(x.client, id, "re-brief", "focus on the parser only");
    expect(r.status).toBe("resolved");
    const ev = x.s.db.prepare("SELECT payload FROM events WHERE kind = 'decision_answer'").get() as { payload: string };
    expect(JSON.parse(ev.payload)).toMatchObject({ option: 1, text: "focus on the parser only" });
    expect(x.s.db.prepare("SELECT state FROM threads WHERE id = ?").get(t.threadId)).toEqual({ state: "ready" });
  });

  it("D288: a thread names its sole open card; the card post says so; a loser by thread is told when", async () => {
    const x = await rig();
    const t = x.s.thread(1);
    x.s.db
      .prepare("UPDATE threads SET state = 'waiting_operator', state_cause = 'deadline' WHERE id = ?")
      .run(t.threadId);
    const id = x.s.txns.tx("decision", (db) =>
      createProjectdCard(x.env, db, { threadId: t.threadId, cause: "deadline", since: 1 }),
    ).decisionId;
    const post = x.s.db.prepare("SELECT text FROM messages WHERE kind = 'card' AND decision_id = ?").get(id) as {
      text: string;
    };
    expect(post.text).toContain(`Answer: /pp-decide ${t.threadId} <option>  (or pp decide ${t.threadId} <option>)`);
    expect(await namesCard(x.client, t.threadId)).toBe(true);
    expect(await namesCard(x.client, "0")).toBe(false);
    expect(await namesCard(x.client, id.slice(0, 8))).toBe(true);
    expect(await namesCard(x.client, "extend")).toBe(false);
    expect(await decide(x.client, t.threadId, "extend")).toMatchObject({ status: "resolved", decision_id: id });
    const lost = await decide(x.client, t.threadId, "0");
    expect(lost.status).toBe("already_resolved");
  });

  it("D288: with no card named the sole open card is answered; none or several are refused with the list", async () => {
    const x = await rig();
    expect(await code(decide(x.client, undefined, "0"))).toBe("E_NOT_FOUND");
    const a = x.card("first?");
    expect(await decide(x.client, undefined, "postgres")).toMatchObject({ status: "resolved", decision_id: a });
    x.card("second?");
    x.card("third?");
    await expect(decide(x.client, undefined, "0")).rejects.toThrow(/2 open cards; name one/);
  });

  it("D288: a thread with several open cards needs the id", async () => {
    const x = await rig();
    const t = x.s.thread(1);
    x.s.db
      .prepare("UPDATE threads SET state = 'waiting_operator', state_cause = 'deadline' WHERE id = ?")
      .run(t.threadId);
    const mk = (cause: string, since: number) =>
      x.s.txns.tx("decision", (db) => createProjectdCard(x.env, db, { threadId: t.threadId, cause, since })).decisionId;
    const a = mk("deadline", 1);
    mk("thread_cost", 2);
    await expect(decide(x.client, t.threadId, "0")).rejects.toThrow(new RegExp(`has 2 open cards; name one by id`));
    expect(await decide(x.client, a, "0")).toMatchObject({ status: "resolved", decision_id: a });
    expect(await decide(x.client, t.threadId, "0")).toMatchObject({ status: "resolved" });
  });

  it("an unknown card is E_NOT_FOUND", async () => {
    const x = await rig();
    expect(await code(decide(x.client, "01JAAAAAAAAAAAAAAAAAAAAAAA", "0"))).toBe("E_NOT_FOUND");
  });
});

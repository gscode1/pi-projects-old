// M6-4 (T1): `attach.open` and `attach.input` on a real operator socket (04 §3, D12, D186-D188). The stream is the
// sanitized text of the hub; a terminal thread is refused with its state; input is an advisory `operator_attached`
// event that wakes a waiting thread.

import type { Payload } from "@pp/protocol";
import { PpError } from "@pp/protocol";
import { describe, expect, it } from "vitest";
import { AttachHub, QUEUE_BYTES } from "../src/attach/hub.ts";
import { addAttachMethods } from "../src/attach/methods.ts";
import { coreMethods } from "../src/opsock/index.ts";
import type { ProcEntry, ProcessTable } from "../src/os/proc.ts";
import { opsockFixture } from "./opsock-harness.ts";

async function fixture(opts: { procs?: ProcessTable } = {}) {
  const hub = new AttachHub();
  let kicks = 0;
  const f = await opsockFixture({
    methods: addAttachMethods(coreMethods(), { hub, kick: () => kicks++ }),
    ...(opts.procs === undefined ? {} : { procs: opts.procs }),
  });
  const addThread = (seq: number, state: string, cause: string | null = null): string => {
    const now = f.clock.wallMs();
    f.db
      .prepare(
        `INSERT INTO threads (id, seq, title, type, brief, state, state_cause, state_since, deadline_ms, created_at)
         VALUES (?, ?, 'a thread', 'code', 'brief', ?, ?, ?, 3600000, ?)`,
      )
      .run(`t${seq}`, seq, state, cause, now, now);
    return `t${seq}`;
  };
  const setState = (id: string, state: string): void => {
    f.db.prepare("UPDATE threads SET state = ? WHERE id = ?").run(state, id);
  };
  return { f, hub, addThread, setState, kicks: () => kicks };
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

const until = async (cond: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 400 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  if (!cond()) throw new Error(`timed out: ${what}`);
};

describe("attach.open", () => {
  it.each(["done", "failed", "cancelled", "closed"])("refuses a %s thread with its state", async (state) => {
    const { f, addThread } = await fixture();
    const id = addThread(1, state, state === "failed" ? "crash" : null);
    const c = await f.connect();
    const e = await failure(c.call("attach.open", { thread_id: id }));
    expect(e.code).toBe("E_STATE");
    expect(e.message).toContain(`${id} is ${state}`);
    expect(e.details).toMatchObject({ state });
  });

  it("answers E_NOT_FOUND for an unknown thread and E_SCHEMA for a bad id", async () => {
    const { f } = await fixture();
    const c = await f.connect();
    expect((await failure(c.call("attach.open", { thread_id: "t9" }))).code).toBe("E_NOT_FOUND");
    expect((await failure(c.request("attach.open", { thread_id: "x" }))).code).toBe("E_SCHEMA");
  });

  it("streams the state, then the thread's text with every escape sequence removed", async () => {
    const { f, hub, addThread } = await fixture();
    const id = addThread(1, "running");
    const c = await f.connect();
    const evts: [string, Payload][] = [];
    const done = c.request("attach.open", { thread_id: id }, { onEvent: (m, p) => evts.push([m, p]) });
    await until(() => evts.length > 0, "attach.state");
    expect(evts[0]).toEqual(["attach.state", expect.objectContaining({ thread_id: id, state: "running" })]);

    hub.publish(id, "plain \x1b[31mred\x1b[0m ");
    hub.publish(id, "\x1b]0;title\x07text ‮evil\x9b2J\x00 end\n");
    const text = (): string =>
      evts
        .filter(([m]) => m === "attach.output")
        .map(([, p]) => String(p["text"]))
        .join("");
    await until(() => text().includes("end\n"), "output");
    expect(text()).toBe("plain red text evil end\n");

    // The thread ends: the stream ends with the state and no further text is lost.
    hub.publish(id, "last words\n");
    setState(f, id, "done");
    hub.poke(id);
    expect(await done).toEqual({ state: "done" });
    expect(text()).toBe("plain red text evil end\nlast words\n");
  });

  it("a late attacher gets the recent clean text first", async () => {
    const { f, hub, addThread } = await fixture();
    const id = addThread(1, "running");
    hub.publish(id, "before \x1b[1mbold\x1b[0m\n");
    const c = await f.connect();
    const got: string[] = [];
    void c
      .request(
        "attach.open",
        { thread_id: id },
        { onEvent: (m, p) => m === "attach.output" && got.push(String(p["text"])) },
      )
      .catch(() => undefined);
    await until(() => got.length > 0, "replay");
    expect(got.join("")).toBe("before bold\n");
  });

  it("an escape sequence split across two chunks is still removed", async () => {
    const { f, hub, addThread } = await fixture();
    const id = addThread(1, "running");
    const c = await f.connect();
    let text = "";
    void c
      .request(
        "attach.open",
        { thread_id: id },
        { onEvent: (m, p) => m === "attach.output" && (text += String(p["text"])) },
      )
      .catch(() => undefined);
    await until(() => hub.subscribers(id) === 1, "subscribed");
    hub.publish(id, "a\x1b]0;ti");
    hub.publish(id, "tle\x07b\x1b[3");
    hub.publish(id, "1mc\n");
    await until(() => text.endsWith("\n"), "output");
    expect(text).toBe("abc\n");
  });

  it("detaching (closing the connection) removes the subscriber", async () => {
    const { f, hub, addThread } = await fixture();
    const id = addThread(1, "running");
    const c = await f.connect();
    void c.request("attach.open", { thread_id: id }).catch(() => undefined);
    await until(() => hub.subscribers(id) === 1, "subscribed");
    c.close();
    await until(() => hub.subscribers(id) === 0, "unsubscribed");
  });

  it("a reader that cannot keep up loses the oldest text and is told", async () => {
    const { hub } = await fixture();
    const sub = hub.subscribe("t1");
    hub.publish("t1", "x".repeat(QUEUE_BYTES + 100));
    hub.publish("t1", "tail");
    const got = sub.take();
    expect(got).toMatch(/^\[\d+ characters dropped/);
    expect(got.endsWith("tail")).toBe(true);
  });
});

describe("attach.input (D12)", () => {
  const event = (f: Awaited<ReturnType<typeof fixture>>["f"], id: string) =>
    f.db
      .prepare("SELECT kind, origin, trust, priority, status, target, thread_id, payload FROM events WHERE id = ?")
      .get(id);

  it("relays a line as an advisory operator_attached event for the thread", async () => {
    const { f, addThread, kicks } = await fixture();
    const id = addThread(1, "running");
    const c = await f.connect();
    const r = await c.call("attach.input", { thread_id: id, text: "try the other approach" });
    expect(r.thread_state).toBe("running");
    expect(event(f, r.event_id)).toEqual({
      kind: "operator_attached",
      origin: "operator_attached",
      trust: "advisory",
      priority: 1,
      status: "queued",
      target: "t1",
      thread_id: "t1",
      payload: JSON.stringify({ text: "try the other approach" }),
    });
    expect(kicks()).toBe(0);
    // It does not answer a card, post to the operator or touch the message store.
    expect(f.db.prepare("SELECT count(*) AS n FROM messages").get()).toEqual({ n: 0 });
  });

  it.each(["waiting_timer", "waiting_coordinator"])("wakes a %s thread (T21)", async (state) => {
    const { f, addThread, kicks } = await fixture();
    const id = addThread(1, state);
    const c = await f.connect();
    const r = await c.call("attach.input", { thread_id: id, text: "wake up" });
    expect(r.thread_state).toBe("ready");
    expect(f.db.prepare("SELECT state FROM threads WHERE id = ?").get(id)).toEqual({ state: "ready" });
    expect(kicks()).toBe(1);
  });

  it("holds the line for a waiting_operator thread", async () => {
    const { f, addThread } = await fixture();
    const id = addThread(1, "waiting_operator");
    const c = await f.connect();
    const r = await c.call("attach.input", { thread_id: id, text: "fyi" });
    expect(r.thread_state).toBe("waiting_operator");
    expect(event(f, r.event_id)).toMatchObject({ status: "queued" });
  });

  it("refuses a terminal thread with its state and queues nothing", async () => {
    const { f, addThread } = await fixture();
    const id = addThread(1, "done");
    const c = await f.connect();
    const e = await failure(c.call("attach.input", { thread_id: id, text: "too late" }));
    expect(e.code).toBe("E_STATE");
    expect(e.details).toMatchObject({ state: "done" });
    expect(f.db.prepare("SELECT count(*) AS n FROM events").get()).toEqual({ n: 0 });
  });

  it("is refused to a process inside an agent child (ancestry), but attach.open is not", async () => {
    const procs: ProcessTable = (() => {
      const rows: Partial<ProcEntry>[] = [
        { pid: 5000, ppid: 4000, pgid: 5000 },
        { pid: 4000, ppid: 1, pgid: 4000 },
      ];
      const map = new Map(
        rows.map((r) => [
          r.pid ?? 0,
          { ppid: 1, pgid: r.pid ?? 0, sid: undefined, startMs: 0, zombie: false, uid: 0, pid: 0, ...r },
        ]),
      );
      return { startResolutionMs: 10, get: (pid) => map.get(pid), list: () => [...map.values()], kill: () => "esrch" };
    })();
    const { f, addThread } = await fixture({ procs });
    f.live.current = { pids: new Set([4000]), pgids: new Set([4000]), shellPgids: new Set() };
    const id = addThread(1, "running");
    const inside = await f.connect({ pid: 5000 });
    expect((await failure(inside.call("attach.input", { thread_id: id, text: "x" }))).code).toBe("E_ANCESTRY");
    expect(f.db.prepare("SELECT count(*) AS n FROM events").get()).toEqual({ n: 0 });
  });

  it("rejects empty and oversized text", async () => {
    const { f, addThread } = await fixture();
    const id = addThread(1, "running");
    const c = await f.connect();
    expect((await failure(c.request("attach.input", { thread_id: id, text: "" }))).code).toBe("E_SCHEMA");
    expect((await failure(c.request("attach.input", { thread_id: id, text: "x".repeat(8001) }))).code).toBe("E_SCHEMA");
  });
});

function setState(f: Awaited<ReturnType<typeof fixture>>["f"], id: string, state: string): void {
  f.db.prepare("UPDATE threads SET state = ? WHERE id = ?").run(state, id);
}

// M3-8 (T1): the operator socket (04 §3, 03 §3.3) and `pp/client` in one process: the 0700 dir and 0600 socket,
// the handshake, the dispatch table's errors, `message.send` with its dedupe, the ancestry gate, and the gap-free
// cursor pull (D26).

import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { cursorFilePath, OperatorClient, pullFromCursor, readCursor } from "@pp/cli/client";
import { encodeFrame, FrameDecoder, type Frame, PpError, StatusParams } from "@pp/protocol";
import { describe, expect, it } from "vitest";
import {
  coreMethods,
  defineMethod,
  ensureSocketDirs,
  OpSockSetupError,
  OperatorSocket,
  ownedDirsFor,
} from "../src/opsock/index.ts";
import type { ProcEntry, ProcessTable } from "../src/os/proc.ts";
import { systemProcessTable } from "../src/os/proc.ts";
import { postOperator } from "../src/inbox/posts.ts";
import { FakeClock } from "../src/testing/clock.ts";
import { tempDir } from "./helpers.ts";
import { NO_CHILDREN, opsockFixture } from "./opsock-harness.ts";

const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "ok";
  } catch (e) {
    if (e instanceof PpError) return e.code;
    throw e;
  }
};

/** Raw frames, for what `pp/client` never sends. */
async function rawExchange(socketPath: string, frames: Frame[], expect: number): Promise<Frame[]> {
  const s = connect(socketPath);
  const dec = new FrameDecoder();
  const got: Frame[] = [];
  await new Promise<void>((resolve, reject) => {
    s.once("connect", () => {
      for (const f of frames) s.write(encodeFrame(f));
    });
    s.on("data", (b: Buffer) => {
      got.push(...dec.push(b));
      if (got.length >= expect) resolve();
    });
    s.once("close", () => resolve());
    s.once("error", reject);
  });
  s.destroy();
  return got;
}

describe("operator socket setup (03 §3.3)", () => {
  it("listens in a 0700 dir with a 0600 socket owned by this uid", async () => {
    const f = await opsockFixture();
    const sock = lstatSync(f.socketPath);
    const dir = lstatSync(join(f.socketPath, ".."));
    expect(sock.isSocket()).toBe(true);
    expect(sock.mode & 0o777).toBe(0o600);
    expect(dir.mode & 0o777).toBe(0o700);
    expect(sock.uid).toBe(process.getuid?.());
    expect(dir.uid).toBe(process.getuid?.());
  });

  it("refuses a dir that is a symlink, has another mode, or a path held by a non-socket", async () => {
    const root = tempDir("pp-ops-");
    const real = join(root, "real");
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(real, join(root, "link"));
    expect(() => ensureSocketDirs([join(root, "link")])).toThrow(/symlink/);
    mkdirSync(join(root, "open"), { mode: 0o755 });
    expect(() => ensureSocketDirs([join(root, "open")])).toThrow(/mode 755/);

    const dir = join(root, "p1");
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, "op.sock"), "not a socket");
    const opts = {
      socketPath: join(dir, "op.sock"),
      ownedDirs: [dir],
      deps: { db: undefined as never, clock: new FakeClock(), ids: () => "", projectId: "p1" },
      methods: coreMethods(),
      server: { root: "", pkgVersion: "0", piVersion: "0", build: "test" as const },
      procs: systemProcessTable,
      liveChildren: () => NO_CHILDREN,
    };
    await expect(OperatorSocket.open(opts)).rejects.toBeInstanceOf(OpSockSetupError);
  });

  it("replaces a stale socket left by a crashed projectd, and removes its own on close", async () => {
    const dir = join(tempDir("pp-ops-"), "p1");
    mkdirSync(dir, { mode: 0o700 });
    const socketPath = join(dir, "op.sock");
    // A listener killed with SIGKILL leaves its socket file behind.
    const crashed = spawnSync(
      process.execPath,
      [
        "-e",
        "require('net').createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))",
        socketPath,
      ],
      { timeout: 8000 },
    );
    expect(crashed.signal).toBe("SIGKILL");
    expect(lstatSync(socketPath).isSocket()).toBe(true);
    const sock = await OperatorSocket.open({
      socketPath,
      ownedDirs: [dir],
      deps: { db: undefined as never, clock: new FakeClock(), ids: () => "", projectId: "p1" },
      methods: coreMethods(),
      server: { root: "", pkgVersion: "0", piVersion: "0", build: "test" },
      procs: systemProcessTable,
      liveChildren: () => NO_CHILDREN,
    });
    const c = await OperatorClient.connect({ socketPath });
    expect(c.hello.project_id).toBe("p1");
    c.close();
    await sock.close();
    expect(() => lstatSync(socketPath)).toThrow(/ENOENT/);
  });

  it("refuses a socket another live process still serves", async () => {
    const a = await opsockFixture();
    await expect(
      OperatorSocket.open({
        socketPath: a.socketPath,
        ownedDirs: [join(a.socketPath, "..")],
        deps: { db: a.db, clock: a.clock, ids: a.ids, projectId: "p1" },
        methods: coreMethods(),
        server: { root: "", pkgVersion: "0", piVersion: "0", build: "test" },
        procs: systemProcessTable,
        liveChildren: () => NO_CHILDREN,
      }),
    ).rejects.toThrow(/served by another process/);
    expect((await a.connect()).hello.project_id).toBe("p1");
  });

  it("owns the default path's parent dir too, but only the socket dir of an explicit --socket", () => {
    expect(ownedDirsFor("/run/user/1/pi-projects/p1/op.sock", true)).toEqual([
      "/run/user/1/pi-projects",
      "/run/user/1/pi-projects/p1",
    ]);
    expect(ownedDirsFor("/x/y/op.sock", false)).toEqual(["/x/y"]);
  });
});

describe("handshake and dispatch (04 §3)", () => {
  it("hello returns the server facts and the method list", async () => {
    const f = await opsockFixture();
    const c = await f.connect();
    expect(c.hello).toMatchObject({
      proto: "1.0",
      project_id: "p1",
      root: "/work/p1",
      pkg_version: "0.0.0",
      pi_version: "1.7.0",
      build: "test",
      caps: ["message.send", "replies.pull", "status"],
    });
    expect(typeof c.hello.server_time).toBe("number");
  });

  it("refuses a request before hello, a second hello, a bad major, an unknown method and bad params", async () => {
    const f = await opsockFixture();
    const [first] = await rawExchange(f.socketPath, [{ v: 1, id: 1, t: "req", m: "status", p: {} }], 1);
    expect(first).toMatchObject({ t: "res", ok: false, e: { code: "E_PROTO" } });

    const [major] = await rawExchange(
      f.socketPath,
      [{ v: 1, id: 1, t: "req", m: "hello", p: { proto: "2.0", client: "x", pid: process.pid } }],
      1,
    );
    expect(major).toMatchObject({ ok: false, e: { code: "E_PROTO" } });

    const hello = {
      v: 1 as const,
      id: 1,
      t: "req" as const,
      m: "hello",
      p: { proto: "1.0", client: "x", pid: process.pid },
    };
    const got = await rawExchange(f.socketPath, [hello, { ...hello, id: 2 }], 2);
    expect(got.map((r) => (r.t === "res" ? r.ok : null))).toEqual([true, false]);

    const c = await f.connect();
    expect(await code(c.request("no.such.method"))).toBe("E_UNKNOWN_METHOD");
    expect(await code(c.request("message.send", { text: "", client_msg_id: "a" }))).toBe("E_SCHEMA");
    expect(await code(c.request("replies.pull", { cursor: "nope" }))).toBe("E_SCHEMA");
    expect(await code(c.request("replies.pull", { limit: 201 }))).toBe("E_SCHEMA");
  });

  it("a pid that does not exist on this host is refused at hello (D41 deferred)", async () => {
    const f = await opsockFixture();
    // Above every default pid_max (Linux 4194304, macOS 99999).
    expect(await code(f.connect({ pid: 2 ** 30 }))).toBe("E_ANCESTRY");
  });

  it("pipelined requests each get their own answer; later milestones extend the table", async () => {
    const methods = coreMethods();
    methods.set(
      "test.echo",
      defineMethod({
        gate: "none",
        params: StatusParams,
        handle: (ctx) => {
          ctx.emit("test.tick", { n: 1 });
          return { echoed: true };
        },
      }),
    );
    const f = await opsockFixture({ methods });
    const c = await f.connect();
    expect(c.hello.caps).toContain("test.echo");
    const events: unknown[] = [];
    const [a, b, s] = await Promise.all([
      c.request("test.echo", {}, { onEvent: (m, p) => events.push({ m, p }) }),
      c.call("replies.pull", { wait_ms: 0 }),
      c.call("status", {}),
    ]);
    expect(a).toEqual({ echoed: true });
    expect(events).toEqual([{ m: "test.tick", p: { n: 1, req: expect.any(Number) } }]);
    expect(b).toEqual({ items: [], cursor: null, unseen: 0 });
    expect(s).toMatchObject({ project_id: "p1", coordinator: "down", threads: {}, unseen: 0 });
  });

  it("an unreachable socket is E_UNAVAILABLE", async () => {
    const dir = tempDir("pp-ops-");
    expect(await code(OperatorClient.connect({ socketPath: join(dir, "none.sock") }))).toBe("E_UNAVAILABLE");
  });
});

describe("message.send (02 §1.1)", () => {
  it("stores the message and its operator_message event in one transaction, deduplicated on client_msg_id", async () => {
    const f = await opsockFixture();
    const c = await f.connect();
    const a = await c.call("message.send", { text: "hello coordinator", client_msg_id: "m-1" });
    expect(a.duplicate).toBe(false);
    const again = await c.call("message.send", { text: "hello coordinator", client_msg_id: "m-1" });
    expect(again).toEqual({ ...a, duplicate: true });
    const msg = f.db.prepare("SELECT * FROM messages WHERE id = ?").get(a.message_id);
    expect(msg).toMatchObject({
      dir: "in",
      channel: "cli",
      external_id: "m-1",
      author: "operator",
      text: "hello coordinator",
      event_id: a.event_id,
    });
    const ev = f.db.prepare("SELECT * FROM events WHERE id = ?").get(a.event_id);
    expect(ev).toMatchObject({
      target: "coordinator",
      origin: "operator",
      kind: "operator_message",
      priority: 0,
      trust: "authority",
      status: "queued",
      message_id: a.message_id,
    });
    expect(f.db.prepare("SELECT count(*) AS n FROM events").get()).toEqual({ n: 1 });
  });
});

describe("ancestry gate (03 §3.3)", () => {
  /** A table where pid 5000 → 4000 (a live child) → 1, and 6000 → 1 is unrelated. */
  const fakeProcs = (rows: Partial<ProcEntry>[]): ProcessTable => {
    const map = new Map(
      rows.map((r) => [
        r.pid ?? 0,
        { ppid: 1, pgid: r.pid ?? 0, sid: undefined, startMs: 0, zombie: false, uid: 0, pid: 0, ...r },
      ]),
    );
    return { startResolutionMs: 10, get: (pid) => map.get(pid), list: () => [...map.values()], kill: () => "esrch" };
  };

  it("a client inside a live child gets status only; replies.pull and message.send are gated", async () => {
    const procs = fakeProcs([
      { pid: 5000, ppid: 4000, pgid: 5000 },
      { pid: 4000, ppid: 1, pgid: 4000 },
      { pid: 6000, ppid: 1, pgid: 6000 },
    ]);
    const f = await opsockFixture({ procs });
    f.live.current = { pids: new Set([4000]), pgids: new Set([4000]), shellPgids: new Set() };

    const inside = await f.connect({ pid: 5000 });
    expect(await code(inside.call("status", {}))).toBe("ok");
    expect(await code(inside.call("replies.pull", { mark_seen: true }))).toBe("E_ANCESTRY");
    expect(await code(inside.call("message.send", { text: "x", client_msg_id: "c1" }))).toBe("E_ANCESTRY");
    expect(f.db.prepare("SELECT count(*) AS n FROM messages").get()).toEqual({ n: 0 });

    const outside = await f.connect({ pid: 6000 });
    expect(await code(outside.call("message.send", { text: "x", client_msg_id: "c1" }))).toBe("ok");
  });
});

describe("replies.pull (D26)", () => {
  it("is gap-free and duplicate-free while posts commit between pulls", async () => {
    const f = await opsockFixture({ clock: new FakeClock({ wallMs: 1_800_000_000_000 }) });
    const c = await f.connect();
    const written: string[] = [];
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let round = 0; round < 40; round++) {
      // 0-4 posts per round, and a wall clock that sometimes steps back (ids stay monotonic).
      for (let i = 0; i < round % 5; i++) written.push(f.post(`r${round}p${i}`));
      if (round % 7 === 3) (f.clock as FakeClock).advanceWall(-5_000);
      else (f.clock as FakeClock).advance(10);
      const res = await c.call("replies.pull", cursor === undefined ? { limit: 3 } : { cursor, limit: 3 });
      seen.push(...res.items.map((m) => m.message_id));
      if (res.cursor !== null) cursor = res.cursor;
    }
    for (;;) {
      const res = await c.call("replies.pull", cursor === undefined ? { limit: 3 } : { cursor, limit: 3 });
      if (res.items.length === 0) break;
      seen.push(...res.items.map((m) => m.message_id));
      cursor = res.cursor ?? cursor;
    }
    expect(written.length).toBeGreaterThan(50);
    expect(seen).toEqual(written);
  });

  it("without a cursor starts at the oldest unseen post; mark_seen and unseen count", async () => {
    const f = await opsockFixture();
    const c = await f.connect();
    const ids = ["a", "b", "c", "d"].map((t) => f.post(t));
    const first = await c.call("replies.pull", { limit: 2, mark_seen: true });
    expect(first.items.map((m) => m.text)).toEqual(["a", "b"]);
    expect(first.items.every((m) => typeof m.seen_at === "number")).toBe(true);
    expect(first.unseen).toBe(2);
    expect(first.cursor).toBe(`m:${ids[1]}`);
    // A client that lost its cursor resumes at "c", the oldest unseen.
    const lost = await c.call("replies.pull", {});
    expect(lost.items.map((m) => m.text)).toEqual(["c", "d"]);
    expect(lost.unseen).toBe(2);
    await c.call("replies.pull", { mark_seen: true });
    // Nothing unseen: an empty page, and the newest post's cursor so the next pull sees only newer posts.
    const none = await c.call("replies.pull", {});
    expect(none).toEqual({ items: [], cursor: `m:${ids[3]}`, unseen: 0 });
    expect(await c.call("status", {})).toMatchObject({ unseen: 0 });
  });

  it("shows acks and the operator messages they answer", async () => {
    const f = await opsockFixture();
    const c = await f.connect();
    const sent = await c.call("message.send", { text: "q", client_msg_id: "q1" });
    const opId = f.ids();
    f.db
      .prepare(
        `INSERT INTO operations (id, scope, actor, tool, class, identity_digest, args_digest, args, status, created_at)
       VALUES (?, ?, 'coordinator', 'reply', 'db', 'i', 'a', '{}', 'done', 0)`,
      )
      .run(opId, sent.event_id);
    f.db.prepare("UPDATE events SET status = 'acked', ack_op_id = ? WHERE id = ?").run(opId, sent.event_id);
    const replyId = f.ids();
    f.db
      .prepare(
        `INSERT INTO messages (id, dir, channel, author, kind, text, op_id, created_at)
       VALUES (?, 'out', 'cli', 'coordinator', 'chat', 'answer', ?, 0)`,
      )
      .run(replyId, opId);
    const res = await c.call("replies.pull", {});
    expect(res.items).toEqual([
      {
        message_id: replyId,
        dir: "out",
        author: "coordinator",
        kind: "chat",
        text: "answer",
        created_at: 0,
        acks: [sent.event_id],
        in_reply_to_message_ids: [sent.message_id],
      },
    ]);
  });

  it("a long poll returns on the next post, at its deadline, or when the server stops", async () => {
    const f = await opsockFixture();
    const c = await f.connect();
    const empty = await c.call("replies.pull", {});
    const waiting = c.call("replies.pull", { ...(empty.cursor ? { cursor: empty.cursor } : {}), wait_ms: 25_000 });
    // The pull is parked server-side; a status on the same connection still answers (pipelining).
    await c.call("status", {});
    const id = f.post("late");
    expect((await waiting).items.map((m) => m.message_id)).toEqual([id]);

    const cursor = `m:${id}`;
    expect(await c.call("replies.pull", { cursor, wait_ms: 1 })).toEqual({ items: [], cursor, unseen: 1 });

    const parked = c.call("replies.pull", { cursor, wait_ms: 25_000 });
    await c.call("status", {});
    await f.sock.close();
    expect(await code(parked)).toBe("E_UNAVAILABLE");
  });

  it("a projectd post (postOperator with onOutbound) wakes a waiting long poll at once", async () => {
    const f = await opsockFixture();
    const c = await f.connect();
    const waiting = c.call("replies.pull", { wait_ms: 25_000 });
    await c.call("status", {});
    const ctx = { db: f.db, clock: f.clock, ids: f.ids, onOutbound: () => f.sock.notifyOutbound() };
    const id = f.db.transaction(() => postOperator(ctx, { kind: "notice", text: "t1 failed" })).immediate();
    // No tick runs in this test: only the hook can wake the poll before its 25 s deadline.
    expect((await waiting).items.map((m) => m.message_id)).toEqual([id]);
  });

  it("pullFromCursor stores the cursor only after the items were handled", async () => {
    const f = await opsockFixture();
    const c = await f.connect();
    const env = { XDG_STATE_HOME: join(f.dir, "state") };
    const file = cursorFilePath("p1", env);
    f.post("one");
    f.post("two");
    await expect(
      pullFromCursor(c, file, { limit: 1 }, () => {
        throw new Error("handler crashed");
      }),
    ).rejects.toThrow("handler crashed");
    expect(readCursor(file)).toBeUndefined();
    const got: string[] = [];
    for (let i = 0; i < 3; i++)
      await pullFromCursor(c, file, { limit: 1 }, (items) => void got.push(...items.map((m) => m.text)));
    expect(got).toEqual(["one", "two"]);
    expect(readFileSync(file, "utf8")).toMatch(/^m:[0-9A-Z]{26}\n$/);
    expect(lstatSync(join(file, "..")).mode & 0o777).toBe(0o700);
  });
});

// M9-1 (T1): the ntfy send-only channel and the outbox retries (02 §1.3, 03 §5, D237-D240). A local HTTP fixture stands
// in for the ntfy server and the fake clock drives every deadline, so nothing here depends on real time.

import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { onTestFinished, describe, expect, it } from "vitest";
import { postOperator } from "../src/inbox/posts.ts";
import { backoffMs, DEAD_AFTER_MS, isContentFree, type NtfyTarget, sendDueOutbox } from "../src/outbox/index.ts";
import { readStatus } from "../src/opsock/status.ts";
import { tempDir } from "./helpers.ts";
import { inboxStore } from "./inbox-fixture.ts";

const SECRET_TEXT = "the production password is hunter2 for thread t7";
const TOKEN = "tk_super_secret_token";
const MIN = 60_000;

interface Seen {
  url: string;
  method: string;
  headers: IncomingHttpHeaders;
  body: string;
}

async function ntfyFixture(respond: () => number = () => 200) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      seen.push({ url: req.url ?? "", method: req.method ?? "", headers: req.headers, body });
      res.statusCode = respond();
      res.end("x");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  onTestFinished(() => void server.close());
  return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

interface Row {
  status: string;
  attempts: number;
  next_attempt_at: number;
  last_error: string | null;
  created_at: number;
}

function setup(url: string, opts: { token?: boolean; enabled?: boolean } = {}) {
  const s = inboxStore();
  let tokenFile = "";
  if (opts.token === true) {
    tokenFile = join(tempDir(), "token");
    writeFileSync(tokenFile, `${TOKEN}\n`);
  }
  const target: NtfyTarget = { enabled: opts.enabled ?? true, url, topic: "t0pic-0123", tokenFile };
  const queue = (text = SECRET_TEXT) =>
    s.txns.tx("reply", (db) => postOperator({ db, clock: s.clock, ids: s.ids, push: true }, { kind: "notice", text }));
  const send = () => sendDueOutbox({ db: s.db, txns: s.txns, clock: s.clock, target: () => target });
  const row = () => s.db.prepare("SELECT * FROM outbox").get() as Row;
  return { s, queue, send, row, target };
}

describe("ntfy payload (03 §5)", () => {
  it("carries only a count: no message text, no ids, no secrets; the topic is the only path", async () => {
    const f = await ntfyFixture();
    const { queue, send, row } = setup(f.url, { token: true });
    queue();
    queue("another private message");
    await send();
    expect(f.seen).toHaveLength(2);
    for (const r of f.seen) {
      expect(r.method).toBe("POST");
      expect(r.url).toBe("/t0pic-0123");
      expect(r.body).toMatch(/^\d+ items need you$/u);
      const wire = JSON.stringify({ url: r.url, body: r.body, title: r.headers["title"] });
      for (const leak of [SECRET_TEXT, "hunter2", "another private", "t7", TOKEN]) expect(wire).not.toContain(leak);
      // The token authenticates; it is a header and never a body, a URL or a stored error.
      expect(r.headers["authorization"]).toBe(`Bearer ${TOKEN}`);
    }
    expect(f.seen.map((r) => r.body)).toEqual(["1 items need you", "2 items need you"]);
    expect(row().status).toBe("sent");
    expect(row().last_error).toBeNull();
  });

  it("sends no Authorization header without a token file", async () => {
    const f = await ntfyFixture();
    const { queue, send } = setup(f.url);
    queue();
    await send();
    expect(f.seen[0]?.headers["authorization"]).toBeUndefined();
  });

  it("a body that is not content-free is cancelled and never leaves the machine", async () => {
    const f = await ntfyFixture();
    const { s, queue, send, row } = setup(f.url);
    queue();
    s.db.prepare("UPDATE outbox SET body = ?").run(SECRET_TEXT);
    await send();
    expect(f.seen).toHaveLength(0);
    expect(row()).toMatchObject({ status: "cancelled", last_error: "body is not content-free" });
    expect(isContentFree("3 items need you")).toBe(true);
    expect(isContentFree("3 items need you: t1")).toBe(false);
  });

  it("an error stored for the row names a class, never the URL, topic or token", async () => {
    const f = await ntfyFixture(() => 503);
    const { queue, send, row } = setup(f.url, { token: true });
    queue();
    await send();
    expect(row().last_error).toBe("http 503");
    const dead = setup("http://127.0.0.1:1", { token: true });
    dead.queue();
    await dead.send();
    expect(dead.row().last_error).toBe("network error");
  });
});

describe("retry schedule and dead (02 §1.3)", () => {
  it("backs off 30 s, 2, 10, 30 min, then hourly; nothing is sent before it is due", async () => {
    const f = await ntfyFixture(() => 500);
    const { s, queue, send, row } = setup(f.url);
    queue();
    const t0 = s.clock.wallMs();
    const steps = [30 * 1000, 2 * MIN, 10 * MIN, 30 * MIN, 60 * MIN, 60 * MIN, 60 * MIN];
    expect(steps.map((_, i) => backoffMs(i + 1))).toEqual(steps);

    let at = t0;
    for (const [i, wait] of steps.entries()) {
      await send();
      expect(f.seen).toHaveLength(i + 1);
      expect(row()).toMatchObject({ status: "pending", attempts: i + 1, next_attempt_at: at + wait });
      // One ms early: not due, no request.
      s.clock.advance(wait - 1);
      await send();
      expect(f.seen).toHaveLength(i + 1);
      s.clock.advance(1);
      at += wait;
    }
  });

  it("is dead 24 h after it was queued, with an audit row, one last send attempt at most, and a status flag", async () => {
    const f = await ntfyFixture(() => 500);
    const { s, queue, send, row } = setup(f.url);
    queue();
    const t0 = s.clock.wallMs();
    // Drive the clock from due time to due time, as the tick would.
    for (let guard = 0; guard < 100 && row().status === "pending"; guard++) {
      s.clock.advance(Math.max(0, row().next_attempt_at - s.clock.wallMs()));
      await send();
    }
    expect(row().status).toBe("dead");
    expect(s.clock.wallMs() - t0).toBeGreaterThanOrEqual(DEAD_AFTER_MS);
    // 30 s, 2 m, 10 m, 30 m then hourly: the failure at or past 24 h killed it, not an earlier one.
    expect(s.clock.wallMs() - t0).toBeLessThan(DEAD_AFTER_MS + 60 * MIN);
    const attempts = row().attempts;
    expect(f.seen).toHaveLength(attempts);

    const audit = s.db.prepare("SELECT action, subject, detail FROM audit WHERE action = 'outbox_dead'").all() as {
      action: string;
      subject: string;
      detail: string;
    }[];
    expect(audit).toHaveLength(1);
    expect(JSON.parse(audit[0]?.detail ?? "{}")).toMatchObject({ channel: "ntfy", attempts });

    // Dead rows are never sent again.
    s.clock.advance(48 * 60 * MIN);
    await send();
    expect(f.seen).toHaveLength(attempts);
    const status = readStatus({ db: s.db, clock: s.clock, projectId: "p" });
    expect(status.push_failing).toBe(true);
  });

  it("a row that failed, then waited past 24 h (projectd down), is dead without another send", async () => {
    const f = await ntfyFixture(() => 500);
    const { s, queue, send, row } = setup(f.url);
    queue();
    await send();
    s.clock.advance(DEAD_AFTER_MS + MIN);
    await send();
    expect(row().status).toBe("dead");
    expect(f.seen).toHaveLength(1);
  });

  it("a later success ends the retries", async () => {
    let code = 500;
    const f = await ntfyFixture(() => code);
    const { s, queue, send, row } = setup(f.url);
    queue();
    await send();
    code = 200;
    s.clock.advance(30_000);
    await send();
    expect(row()).toMatchObject({ status: "sent", attempts: 2, last_error: null });
    expect(row().next_attempt_at).toBeLessThanOrEqual(s.clock.wallMs());
    s.clock.advance(DEAD_AFTER_MS);
    await send();
    expect(f.seen).toHaveLength(2);
  });

  it("attempts + 1 is committed before the HTTP call (the row is `sending` while it runs)", async () => {
    let during: Row | undefined;
    const { s, queue } = setup("http://127.0.0.1:1");
    queue();
    const fetchFn: typeof fetch = async () => {
      during = s.db.prepare("SELECT * FROM outbox").get() as Row;
      throw new Error("boom");
    };
    await sendDueOutbox({
      db: s.db,
      txns: s.txns,
      clock: s.clock,
      target: () => ({ enabled: true, url: "http://x", topic: "t", tokenFile: "" }),
      fetchFn,
    });
    expect(during).toMatchObject({ status: "sending", attempts: 1 });
  });

  it("turning the channel off cancels the waiting rows with one audit row", async () => {
    const f = await ntfyFixture();
    const { s, queue, send, row, target } = setup(f.url);
    queue();
    target.enabled = false;
    await send();
    expect(f.seen).toHaveLength(0);
    expect(row().status).toBe("cancelled");
    await send();
    expect(s.db.prepare("SELECT count(*) AS n FROM audit WHERE action = 'outbox_cancelled'").get()).toEqual({ n: 1 });
  });
});

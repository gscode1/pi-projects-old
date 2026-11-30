// The provider layer (proxy.ts, D232), T1: a local upstream, no pi.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { type ChaosProxy, type ProxyDecision, startChaosProxy } from "../src/proxy.ts";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
});

async function upstream() {
  const seen: { method: string; url: string; auth: string | undefined; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (d: string) => (body += d));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization, body });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: one\n\n");
      setTimeout(() => res.end("data: two\n\n"), 20);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(
    () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  );
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen };
}

async function proxy(upstreamBaseUrl: string, script: (ProxyDecision | undefined)[]): Promise<ChaosProxy> {
  let n = 0;
  const p = await startChaosProxy({ upstreamBaseUrl, decide: () => script[n++] });
  closers.push(() => p.close());
  return p;
}

describe("startChaosProxy", () => {
  it("forwards a request untouched, credentials and path included, and streams the answer back", async () => {
    const up = await upstream();
    const p = await proxy(up.url, [undefined]);
    expect(p.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    const res = await fetch(`${p.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer k", "content-type": "application/json" },
      body: '{"q":1}',
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("data: one\n\ndata: two\n\n");
    expect(up.seen).toEqual([{ method: "POST", url: "/v1/chat/completions", auth: "Bearer k", body: '{"q":1}' }]);
  });

  it("answers an injected error without touching the upstream", async () => {
    const up = await upstream();
    const p = await proxy(up.url, [{ action: "error", status: 529 }, undefined]);
    const bad = await fetch(`${p.baseUrl}/x`, { method: "POST", body: "{}" });
    expect(bad.status).toBe(529);
    expect(await bad.json()).toMatchObject({ error: { type: "chaos" } });
    expect(up.seen).toEqual([]);
    expect((await fetch(`${p.baseUrl}/x`, { method: "POST", body: "{}" })).status).toBe(200);
    expect(up.seen).toHaveLength(1);
  });

  it("a hang sends no byte until the client gives up", async () => {
    const up = await upstream();
    const p = await proxy(up.url, [{ action: "hang" }]);
    const abort = new AbortController();
    const pending = fetch(`${p.baseUrl}/x`, { method: "POST", body: "{}", signal: abort.signal });
    const outcome = await Promise.race([
      pending.then(() => "answered"),
      new Promise<string>((r) => setTimeout(() => r("silent"), 300)),
    ]);
    expect(outcome).toBe("silent");
    abort.abort();
    await expect(pending).rejects.toThrow();
    expect(up.seen).toEqual([]);
  });

  it("a dead upstream is a 502, not a crash", async () => {
    const p = await proxy("http://127.0.0.1:9/v1", [undefined]);
    expect((await fetch(`${p.baseUrl}/x`, { method: "POST", body: "{}" })).status).toBe(502);
  });
});

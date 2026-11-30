// Test-only module, never in a release bundle.
//
// The provider layer of pp-chaos (D232): a local HTTP proxy in front of the real provider's endpoint. pi's provider
// registration can redirect only a base URL and keeps the provider's own models, authentication and API
// implementation ("a proxy or gateway that preserves the upstream protocol"), so the real provider is exercised
// unchanged and the fault is injected on the wire: a request that gets no byte (`hang`) or an HTTP error status.
// Every other request is forwarded as it came, headers (the credentials pi added) included, and the response is
// streamed back as it arrives.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ pp-chaos/proxy");

export type ProxyDecision = { action: "hang" } | { action: "error"; status: number };

export interface ChaosProxy {
  /** The upstream base URL with this proxy's origin: what the provider's `baseUrl` becomes. */
  baseUrl: string;
  close(): Promise<void>;
}

/** Hop-by-hop and body-framing headers, which the forwarding hop recomputes. */
const DROP_REQUEST = new Set(["host", "connection", "content-length", "transfer-encoding", "keep-alive"]);
const DROP_RESPONSE = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive"]);

function body(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    req.on("data", (d: Buffer) => parts.push(d));
    req.on("end", () => resolve(Buffer.concat(parts)));
    req.on("error", reject);
  });
}

async function forward(upstream: URL, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const target = new URL(req.url ?? "/", upstream.origin);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (DROP_REQUEST.has(k) || v === undefined) continue;
    headers.set(k, Array.isArray(v) ? v.join(", ") : v);
  }
  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) abort.abort();
  });
  const method = req.method ?? "GET";
  const payload = method === "GET" || method === "HEAD" ? undefined : await body(req);
  const up = await fetch(target, {
    method,
    headers,
    ...(payload === undefined ? {} : { body: new Uint8Array(payload) }),
    signal: abort.signal,
  });
  const out: Record<string, string> = {};
  up.headers.forEach((v, k) => {
    if (!DROP_RESPONSE.has(k)) out[k] = v;
  });
  res.writeHead(up.status, out);
  if (up.body === null) return void res.end();
  Readable.fromWeb(up.body as WebReadableStream<Uint8Array>)
    .on("error", () => res.destroy())
    .pipe(res);
}

/**
 * Starts the proxy on 127.0.0.1 (ephemeral port). `decide` is called once per request, in arrival order, and says
 * whether to inject a fault; `undefined` forwards the request to `upstreamBaseUrl`.
 */
export async function startChaosProxy(o: {
  upstreamBaseUrl: string;
  decide: () => ProxyDecision | undefined;
  onFault?: (d: ProxyDecision) => void;
}): Promise<ChaosProxy> {
  const upstream = new URL(o.upstreamBaseUrl);
  const server: Server = createServer((req, res) => {
    const d = o.decide();
    if (d !== undefined) o.onFault?.(d);
    if (d?.action === "hang") {
      // No byte until the client gives up; the open socket is the fault.
      req.resume();
      return;
    }
    if (d?.action === "error") {
      req.resume();
      res.writeHead(d.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `pp-chaos injected ${d.status}`, type: "chaos" } }));
      return;
    }
    forward(upstream, req, res).catch((e: unknown) => {
      if (res.headersSent) return void res.destroy();
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `pp-chaos proxy: ${e instanceof Error ? e.message : String(e)}` } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}${upstream.pathname.replace(/\/+$/, "")}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

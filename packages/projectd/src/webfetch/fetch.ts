// `web_fetch` (03 §2.3, D58, D109-D111): projectd fetches, the package tool only forwards. GET over http(s) with no
// cookies, credentials or proxy; every hop's address is checked against the address policy at connect time (a custom
// `lookup`, so a DNS answer cannot differ between the check and the connection); redirects are followed by hand up to
// `web_fetch.max_redirects`; one deadline (`web_fetch.timeout`) covers DNS, every hop and the body; the download is
// bounded and the returned text is capped at `max_bytes` and fenced as untrusted data.

import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import type { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { escapeFenceBody, FENCE_LABELS, PpError, type ToolArgs, type ToolResult } from "@pp/protocol";
import { type AddressPolicy, publicAddressesOnly } from "./address.ts";
import { capUtf8, charsetOf, cleanText, decodeBody, htmlToText, textKind } from "./text.ts";

/** The live `web_fetch.*` keys (04 §6), read per call. */
export interface WebFetchLimits {
  maxBytes: number;
  timeoutMs: number;
  maxRedirects: number;
}

export interface WebFetchDeps {
  limits: () => WebFetchLimits;
  /** Which resolved addresses may be connected to. Production passes nothing: public unicast only (D110). */
  policy?: AddressPolicy;
}

/**
 * The download bound, as a multiple of `web_fetch.max_bytes`: HTML is mostly markup, so the raw body may be larger
 * than the text it yields, but never unbounded (D109).
 */
export const RAW_FACTOR = 8;

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const USER_AGENT = "pi-projects-web_fetch/1";

type Reason = "address" | "network" | "status" | "timeout" | "redirects" | "content_type" | "scheme" | "encoding";

function fetchError(reason: Reason, message: string, extra: Record<string, unknown> = {}): PpError {
  return new PpError("E_FETCH", message, { reason, ...extra });
}

class RefusedAddress extends Error {
  constructor(
    readonly host: string,
    readonly address: string,
  ) {
    super(`${host} resolves to ${address}, which is not a public address`);
  }
}

/** Checks a URL before any connection: http(s) only, no userinfo. `E_SCHEMA` for the argument, `E_FETCH` for a hop. */
function checkUrl(u: URL, hop: boolean): void {
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    if (hop) throw fetchError("scheme", `redirect to a ${u.protocol} URL refused; http and https only`);
    throw new PpError("E_SCHEMA", `web_fetch fetches http and https URLs only, not ${u.protocol}`);
  }
  if (u.username !== "" || u.password !== "") {
    if (hop) throw fetchError("scheme", "redirect to a URL with credentials refused");
    throw new PpError("E_SCHEMA", "web_fetch sends no credentials; remove the user:password@ part");
  }
}

function guardedLookup(policy: AddressPolicy): LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { all: true, family: options.family ?? 0 }, (err, addresses: LookupAddress[]) => {
      if (err) return callback(err, "", 0);
      // Any refused answer refuses the host: a mixed public/private record set is a rebinding shape.
      const bad = addresses.find((a) => !policy(a.address));
      if (bad !== undefined) return callback(new RefusedAddress(hostname, bad.address), "", 0);
      const first = addresses[0];
      if (first === undefined) return callback(new Error(`${hostname} has no addresses`), "", 0);
      if (options.all === true) return callback(null, addresses);
      return callback(null, first.address, first.family);
    });
  };
}

type Hop =
  | { kind: "redirect"; status: number; location: string }
  | { kind: "body"; status: number; contentType: string; bytes: Buffer; cut: boolean };

function decoder(res: IncomingMessage): Readable {
  const enc = (res.headers["content-encoding"] ?? "identity").trim().toLowerCase();
  if (enc === "" || enc === "identity") return res;
  if (enc === "gzip" || enc === "x-gzip") return res.pipe(createGunzip());
  if (enc === "deflate") return res.pipe(createInflate());
  if (enc === "br") return res.pipe(createBrotliDecompress());
  throw fetchError("encoding", `unsupported content encoding ${enc}`);
}

/** Reads at most `rawCap` decoded bytes, then stops the transfer. */
function readCapped(body: Readable, rawCap: number): Promise<{ bytes: Buffer; cut: boolean }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    const finish = (cut: boolean) => {
      if (done) return;
      done = true;
      resolve({ bytes: Buffer.concat(chunks, Math.min(total, rawCap)), cut });
    };
    body.on("data", (chunk: Buffer) => {
      if (done) return;
      const room = rawCap - total;
      if (chunk.byteLength >= room) {
        chunks.push(chunk.subarray(0, room));
        total += room;
        finish(true);
        body.destroy();
        return;
      }
      chunks.push(chunk);
      total += chunk.byteLength;
    });
    body.on("end", () => finish(false));
    body.on("error", (err) => {
      if (!done) {
        done = true;
        reject(err);
      }
    });
  });
}

function getOnce(url: URL, policy: AddressPolicy, signal: AbortSignal, rawCap: number): Promise<Hop> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  // An IP literal never reaches `lookup`, so it is checked here.
  if (isIP(host) !== 0 && !policy(host)) {
    return Promise.reject(new RefusedAddress(url.hostname, host));
  }
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise<Hop>((resolve, reject) => {
    const req = request(
      {
        protocol: url.protocol,
        host,
        port: url.port === "" ? undefined : Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: {
          "user-agent": USER_AGENT,
          accept: "text/html, text/plain;q=0.9, application/json;q=0.8, */*;q=0.1",
          "accept-encoding": "identity",
        },
        // A fresh agent per hop: no pooled socket, no state carried between fetches.
        agent: false,
        lookup: guardedLookup(policy),
        signal,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const location = res.headers.location;
        if (REDIRECTS.has(status) && location !== undefined) {
          res.destroy();
          return resolve({ kind: "redirect", status, location });
        }
        if (status < 200 || status > 299) {
          res.destroy();
          return reject(fetchError("status", `HTTP ${status} from ${url.host}`, { status }));
        }
        const contentType = res.headers["content-type"] ?? "";
        if (textKind(contentType) === undefined) {
          res.destroy();
          const what = contentType === "" ? "no content type" : `content type ${contentType}`;
          return reject(fetchError("content_type", `${what} refused; web_fetch returns text and HTML only`));
        }
        let body: Readable;
        try {
          body = decoder(res);
        } catch (err) {
          res.destroy();
          return reject(err);
        }
        res.on("error", reject);
        readCapped(body, rawCap).then(
          ({ bytes, cut }) => resolve({ kind: "body", status, contentType, bytes, cut }),
          (err: unknown) => reject(err),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function attr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** `<fetched-content url="…">`, the label, the escaped text, the closing tag (03 §2.3). */
export function fetchedContentFence(url: string, text: string): string {
  const body = escapeFenceBody("fetched-content", text === "" ? "(empty response)" : text);
  return `<fetched-content url="${attr(url)}">\n${FENCE_LABELS["fetched-content"]}\n\n${body}\n</fetched-content>`;
}

/** Runs one `web_fetch` call. Throws `PpError` (`E_SCHEMA`, `E_FETCH`) on refusal or failure. */
export async function webFetch(deps: WebFetchDeps, args: ToolArgs<"web_fetch">): Promise<ToolResult<"web_fetch">> {
  const limits = deps.limits();
  const policy = deps.policy ?? publicAddressesOnly;
  const cap = Math.min(args.max_bytes ?? limits.maxBytes, limits.maxBytes);
  const rawCap = limits.maxBytes * RAW_FACTOR;
  let url: URL;
  try {
    url = new URL(args.url);
  } catch {
    throw new PpError("E_SCHEMA", "web_fetch needs an absolute http(s) URL");
  }
  checkUrl(url, false);
  url.hash = "";

  const deadline = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    deadline.abort();
  }, limits.timeoutMs);
  try {
    for (let redirects = 0; ; redirects++) {
      let hop: Hop;
      try {
        hop = await getOnce(url, policy, deadline.signal, rawCap);
      } catch (err) {
        throw mapError(err, url, timedOut, limits.timeoutMs);
      }
      if (hop.kind === "redirect") {
        if (redirects >= limits.maxRedirects) {
          throw fetchError("redirects", `more than ${limits.maxRedirects} redirects`, { status: hop.status });
        }
        let next: URL;
        try {
          next = new URL(hop.location, url);
        } catch {
          throw fetchError("network", `HTTP ${hop.status} with an invalid Location header`, { status: hop.status });
        }
        checkUrl(next, true);
        next.hash = "";
        url = next;
        continue;
      }
      const decoded = decodeBody(hop.bytes, charsetOf(hop.contentType));
      const text = cleanText(textKind(hop.contentType) === "html" ? htmlToText(decoded, url.href) : decoded);
      const capped = capUtf8(text, cap);
      return {
        url: args.url,
        final_url: url.href,
        status: hop.status,
        content_type: hop.contentType,
        content: fetchedContentFence(url.href, capped.text),
        truncated: capped.cut || hop.cut,
        replayed: false,
      };
    }
  } finally {
    clearTimeout(timer);
  }
}

function mapError(err: unknown, url: URL, timedOut: boolean, timeoutMs: number): PpError {
  if (err instanceof PpError) return err;
  if (timedOut) return fetchError("timeout", `no complete response from ${url.host} within ${timeoutMs} ms`);
  if (err instanceof RefusedAddress) {
    return fetchError("address", `${err.message}; web_fetch reaches public addresses only`, { host: err.host });
  }
  const msg = err instanceof Error ? err.message : String(err);
  return fetchError("network", `fetching ${url.host} failed: ${msg}`);
}

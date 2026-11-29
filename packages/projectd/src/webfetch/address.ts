// The `web_fetch` address policy (03 §2.3, D58, D110): projectd connects only to public unicast addresses. Every
// address a host name resolves to is checked before the connection is made, and so is every IP literal, so a redirect
// or a DNS answer cannot steer a fetch into the operator's machine or network.

import { isIP } from "node:net";

/** `true` when `web_fetch` may connect to `address`. */
export type AddressPolicy = (address: string) => boolean;

/** IPv4 ranges that are not public unicast (RFC 6890 and friends), as `[base, prefix length]`. */
const V4_REFUSED: readonly (readonly [number, number])[] = [
  [0x00000000, 8], // "this network"
  [0x0a000000, 8], // private
  [0x64400000, 10], // shared address space (CGNAT)
  [0x7f000000, 8], // loopback
  [0xa9fe0000, 16], // link-local (cloud metadata lives here)
  [0xac100000, 12], // private
  [0xc0000000, 24], // IETF protocol assignments
  [0xc0000200, 24], // TEST-NET-1
  [0xc0a80000, 16], // private
  [0xc6120000, 15], // benchmarking
  [0xc6336400, 24], // TEST-NET-2
  [0xcb007100, 24], // TEST-NET-3
  [0xe0000000, 4], // multicast
  [0xf0000000, 4], // reserved and limited broadcast
];

function v4Number(address: string): number | undefined {
  const parts = address.split(".");
  if (parts.length !== 4) return undefined;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return undefined;
    const octet = Number(p);
    if (octet > 255) return undefined;
    n = n * 256 + octet;
  }
  return n;
}

function v4Public(n: number): boolean {
  for (const [base, len] of V4_REFUSED) {
    const mask = len === 0 ? 0 : (0xffff_ffff << (32 - len)) >>> 0;
    if ((n & mask) >>> 0 === base) return false;
  }
  return true;
}

/** The eight 16-bit groups of an IPv6 address (an embedded dotted quad allowed), or undefined if it does not parse. */
function v6Groups(address: string): number[] | undefined {
  let s = address;
  const lastColon = s.lastIndexOf(":");
  if (s.includes(".", lastColon)) {
    const v4 = v4Number(s.slice(lastColon + 1));
    if (v4 === undefined) return undefined;
    s = `${s.slice(0, lastColon + 1)}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return undefined;
  const parse = (h: string): number[] | undefined => {
    if (h === "") return [];
    const out: number[] = [];
    for (const g of h.split(":")) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return undefined;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const head = parse(halves[0] ?? "");
  const rest = halves.length === 2 ? parse(halves[1] ?? "") : [];
  if (head === undefined || rest === undefined) return undefined;
  const given = head.length + rest.length;
  if (halves.length === 1 && given !== 8) return undefined;
  if (halves.length === 2 && given > 7) return undefined;
  return [...head, ...new Array<number>(8 - given).fill(0), ...rest];
}

function v6Public(g: readonly number[]): boolean {
  const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0, h = 0, i = 0] = g;
  const embedded = (hi: number, lo: number) => v4Public(((hi << 16) >>> 0) + lo);
  if (g.every((x) => x === 0)) return false; // unspecified
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0 && h === 0 && i === 1) return false; // loopback
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0) {
    if (f === 0xffff) return embedded(h, i); // IPv4-mapped
    if (f === 0) return false; // IPv4-compatible (deprecated) and other ::/96 forms
  }
  if (a === 0x64 && b === 0xff9b && c === 0 && d === 0 && e === 0 && f === 0) return embedded(h, i); // NAT64
  if (a === 0x2002) return embedded(b, c); // 6to4
  if ((a & 0xfe00) === 0xfc00) return false; // unique local
  if ((a & 0xffc0) === 0xfe80) return false; // link-local
  if ((a & 0xffc0) === 0xfec0) return false; // site-local (deprecated)
  if ((a & 0xff00) === 0xff00) return false; // multicast
  if (a === 0x2001 && b === 0x0db8) return false; // documentation
  if (a === 0x0100 && b === 0 && c === 0 && d === 0) return false; // discard-only
  return true;
}

/** The default policy: public unicast only. Anything that does not parse as an IP address is refused. */
export const publicAddressesOnly: AddressPolicy = (address) => {
  const bare = address.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const family = isIP(bare);
  if (family === 4) {
    const n = v4Number(bare);
    return n !== undefined && v4Public(n);
  }
  if (family === 6) {
    const g = v6Groups(bare);
    return g !== undefined && v6Public(g);
  }
  return false;
};

// Canonical JSON and SHA-256, shared by the trace stamps (limits hash, 04 §7.3) and operation identity (02 §2):
// object keys sorted at every depth, so equal values always serialise, and hash, the same. Values are kept exactly;
// operation identity normalises strings first (ops/canonical.ts).

import { createHash } from "node:crypto";

/** JSON with object keys sorted at every depth; `undefined` members are dropped, non-JSON values throw. */
export function canonicalJson(v: unknown): string {
  if (v === null) return "null";
  switch (typeof v) {
    case "boolean":
    case "string":
      return JSON.stringify(v);
    case "number":
      if (!Number.isFinite(v)) throw new TypeError(`not canonical JSON: ${v}`);
      return JSON.stringify(v);
    case "object": {
      if (Array.isArray(v)) return `[${v.map((x: unknown) => canonicalJson(x === undefined ? null : x)).join(",")}]`;
      const proto: unknown = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) throw new TypeError("not canonical JSON: non-plain object");
      const o = v as Record<string, unknown>;
      const keys = Object.keys(o)
        .filter((k) => o[k] !== undefined)
        .sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
    }
    default:
      throw new TypeError(`not canonical JSON: ${typeof v}`);
  }
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

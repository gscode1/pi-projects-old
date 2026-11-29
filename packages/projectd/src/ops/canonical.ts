// Canonical JSON for operation identity (02 §2): sorted keys, NFC strings, trimmed text. Two calls that differ only
// in key order, Unicode composition or surrounding whitespace get the same digest, so a model that re-types the same
// call cannot slip past the identity check.

import { createHash } from "node:crypto";

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** Normalises a JSON-like value; `undefined` object members are dropped, anything else non-JSON throws. */
export function canonicalize(value: unknown): Json {
  if (value === null) return null;
  switch (typeof value) {
    case "boolean":
      return value;
    case "number":
      if (!Number.isFinite(value)) throw new TypeError(`not canonical JSON: ${value}`);
      return value;
    case "string":
      return value.normalize("NFC").trim();
    case "object": {
      if (Array.isArray(value)) return value.map((v) => canonicalize(v === undefined ? null : v));
      const proto: unknown = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) throw new TypeError("not canonical JSON: non-plain object");
      const out: { [k: string]: Json } = {};
      for (const k of Object.keys(value).sort()) {
        const v: unknown = (value as Record<string, unknown>)[k];
        if (v !== undefined) out[k.normalize("NFC")] = canonicalize(v);
      }
      return out;
    }
    default:
      throw new TypeError(`not canonical JSON: ${typeof value}`);
  }
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** SHA-256 of the canonical JSON: `identity_digest` and `args_digest` (02 §2). */
export function digestOf(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

/** Short args text for `E_CONFLICT` details and resume listings; never the full payload. */
export function summarize(value: unknown, max = 200): string {
  const s = canonicalJson(value);
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

// Shared building blocks of the role-tool and view schemas (04 §1.3). Argument objects are strict
// (`additionalProperties: false`): projectd re-validates `args` with the same schema (04 §1.1). Result and view
// objects accept unknown fields, because minor protocol versions are additive (04 §2).

import Type, { type TLiteral, type TProperties, type TSchema, type TUnion } from "typebox";

/** `Str(n)` of 04 §1.3. */
export const Str = (max: number) => Type.String({ minLength: 1, maxLength: max });
export const Int = (minimum: number, maximum?: number) =>
  Type.Integer(maximum === undefined ? { minimum } : { minimum, maximum });
/** UTC epoch ms (04 §0). */
export const EpochMs = Type.Integer({ minimum: 0 });
export const Count = Type.Integer({ minimum: 0 });
export const Usd = Type.Number({ minimum: 0 });

type Literals<T extends readonly string[]> = { -readonly [K in keyof T]: TLiteral<T[K]> } extends infer R extends
  TSchema[]
  ? R
  : never;

/** A string enum as `anyOf` of `const`s (what `Type.Union` of literals emits), typed as the union of its values. */
export function Enum<const T extends readonly string[]>(values: T): TUnion<Literals<T>> {
  return Type.Union(values.map((v) => Type.Literal(v))) as unknown as TUnion<Literals<T>>;
}

/** Tool arguments: strict, so an unknown field is `E_SCHEMA` rather than silently dropped. */
export const Args = <P extends TProperties>(props: P) => Type.Object(props, { additionalProperties: false });

export const ULID_PATTERN = "^[0-9A-HJKMNP-TV-Z]{26}$";
export const Ulid = Type.String({ pattern: ULID_PATTERN });
/** Acked event ids (04 §1.3 `Ids`). */
export const Ids = Type.Array(Ulid, { minItems: 1, maxItems: 50 });
export const TID_PATTERN = "^t[0-9]+$";
export const Tid = Type.String({ pattern: TID_PATTERN });
/** "3-6 words" is guidance; the length is code. */
export const Title = Type.String({ minLength: 3, maxLength: 60 });
export const KEY_PATTERN = "^[a-z0-9][a-z0-9_./-]{0,63}$";
export const KeyPat = Type.String({ pattern: KEY_PATTERN });
/**
 * `RelPath` (04 §1.3): relative, no `.` or `..` segment, no empty segment, no leading or trailing `/`, ≤ 200 chars.
 * The pattern avoids look-around so every provider's JSON-Schema dialect accepts it. NFC and the `realpath` check
 * under `files/<thread-id>/` are projectd's (`E_PATH`); `isRelPath` is the shared code check.
 */
const SEG = "(?:[^/.][^/]*|\\.[^/.][^/]*|\\.\\.[^/]+)";
export const REL_PATH_PATTERN = `^${SEG}(?:/${SEG})*$`;
export const RelPath = Type.String({ minLength: 1, maxLength: 200, pattern: REL_PATH_PATTERN });
const REL_PATH_RE = new RegExp(REL_PATH_PATTERN);

export function isRelPath(p: string): boolean {
  return p.length >= 1 && p.length <= 200 && REL_PATH_RE.test(p) && p === p.normalize("NFC") && !p.includes("\0");
}

export const SHA256 = Type.String({ pattern: "^[0-9a-f]{64}$" });

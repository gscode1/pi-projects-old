// Operator-socket methods behind `pp memory` (04 §3, §5; D198): the only path to the reserved prefixes (D3). Kept apart
// from `opsock.ts` so lanes that add methods do not touch the same lines; `OpMethods` extends `MemoryMethods` there.

import Type, { type Static } from "typebox";
import { EpochMs, Int, KeyPat } from "./tools/common.ts";

export const OpMemoryGetParams = Type.Object({ keys: Type.Optional(Type.Array(KeyPat, { maxItems: 50 })) });
export type OpMemoryGetParams = Static<typeof OpMemoryGetParams>;
export interface OpMemoryRowView {
  key: string;
  value: string;
  /** The rendered provenance tag (03 §6.2), e.g. `[operator cli]`. */
  provenance: string;
  revision: number;
  expires_at?: number;
}
export interface OpMemoryGetResult {
  rows: OpMemoryRowView[];
}

/** `value` is checked by the shared write path (`E_CAP` over 300 characters, `E_SECRET`), as for the role tools. */
export const OpMemorySetParams = Type.Object({
  key: KeyPat,
  value: Type.String(),
  /** 0 = a new key. */
  expected_revision: Int(0),
  expires_at: Type.Optional(EpochMs),
});
export type OpMemorySetParams = Static<typeof OpMemorySetParams>;
export interface OpMemorySetResult {
  key: string;
  revision: number;
}

export const OpMemoryDeleteParams = Type.Object({ key: KeyPat, expected_revision: Int(1) });
export type OpMemoryDeleteParams = Static<typeof OpMemoryDeleteParams>;
export interface OpMemoryDeleteResult {
  key: string;
  deleted: true;
}

export interface MemoryMethods {
  "memory.get": { params: OpMemoryGetParams; result: OpMemoryGetResult };
  "memory.set": { params: OpMemorySetParams; result: OpMemorySetResult };
  "memory.delete": { params: OpMemoryDeleteParams; result: OpMemoryDeleteResult };
}

// `memory.get`, `memory.set` and `memory.delete` (04 §3, §5; D3, D198): the operator's path to project memory and the
// only one to the reserved prefixes (`policy/ approval/ cred/ env/`). They run the role tools' write path (value cap,
// D37 secret filter, revisions, the 50-row cap, history and audit) with `source_kind=operator_cli`, and add no
// reserved-prefix check: that check sits in the role tools (D112). The ancestry gate keeps a thread's bash out (D90).

import {
  OpMemoryDeleteParams,
  type OpMemoryDeleteResult,
  OpMemoryGetParams,
  type OpMemoryGetResult,
  OpMemorySetParams,
  type OpMemorySetResult,
} from "@pp/protocol";
import { defineMethod, type MethodTable } from "../opsock/methods.ts";
import { deleteMemory, readMemory, writeMemory } from "../memory/store.ts";
import type { Db } from "../store/db.ts";
import { type EnvSource, envOf, type OperatorVerbEnv } from "./env.ts";

/**
 * The command row that records the write, so `memory.source_id` names a row of the store (the value never goes in
 * it: a memory value is data, and the audit and history rows hold the rest).
 */
function commandRow(env: OperatorVerbEnv, db: Db, text: string): string {
  const id = env.ids();
  db.prepare(
    `INSERT INTO messages (id, dir, channel, author, kind, text, created_at) VALUES (?, 'in', 'cli', 'operator', 'command', ?, ?)`,
  ).run(id, text, env.clock.wallMs());
  return id;
}

export function addMemoryMethods(table: MethodTable, source: EnvSource): MethodTable {
  table.set(
    "memory.get",
    defineMethod({
      gate: "none",
      params: OpMemoryGetParams,
      handle: (_ctx, p): OpMemoryGetResult => {
        const env = envOf(source);
        return { rows: readMemory(env.db, env.clock.wallMs(), p.keys === undefined ? {} : { keys: p.keys }) };
      },
    }),
  );

  table.set(
    "memory.set",
    defineMethod({
      gate: "ancestry",
      params: OpMemorySetParams,
      handle: (_ctx, p): OpMemorySetResult => {
        const env = envOf(source);
        return env.txns.tx("tool_call", (db) => {
          const id = commandRow(env, db, `pp memory set ${p.key}`);
          return writeMemory(db, env.clock, {
            key: p.key,
            value: p.value,
            expectedRevision: p.expected_revision,
            expiresAt: p.expires_at,
            source: { kind: "operator_cli", id },
            opId: null,
            actor: "operator",
          });
        });
      },
    }),
  );

  table.set(
    "memory.delete",
    defineMethod({
      gate: "ancestry",
      params: OpMemoryDeleteParams,
      handle: (_ctx, p): OpMemoryDeleteResult => {
        const env = envOf(source);
        return env.txns.tx("tool_call", (db) => {
          const id = commandRow(env, db, `pp memory delete ${p.key}`);
          return deleteMemory(db, env.clock, {
            key: p.key,
            expectedRevision: p.expected_revision,
            source: { kind: "operator_cli", id },
            opId: null,
            actor: "operator",
          });
        });
      },
    }),
  );
  return table;
}

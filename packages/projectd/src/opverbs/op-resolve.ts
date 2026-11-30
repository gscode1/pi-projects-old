// `op.resolve` (04 §3, 02 §1.5): the operator settles an `uncertain` operation. The command is recorded as a
// `messages(kind='command')` row so `operations.resolved_by` can name it (`operator:<message id>`).

import { OpResolveParams, type OpResolveResult, PpError } from "@pp/protocol";
import { defineMethod, type MethodTable } from "../opsock/methods.ts";
import { type EnvSource, envOf } from "./env.ts";

export function addOpResolveMethod(table: MethodTable, source: EnvSource): MethodTable {
  table.set(
    "op.resolve",
    defineMethod({
      gate: "ancestry",
      params: OpResolveParams,
      handle: (_ctx, p): OpResolveResult => {
        const env = envOf(source);
        return env.txns.tx("tool_call", (db) => {
          const row = db.prepare("SELECT status, tool FROM operations WHERE id = ?").get(p.op_id) as
            { status: string; tool: string } | undefined;
          if (row === undefined) throw new PpError("E_NOT_FOUND", `no operation ${p.op_id}`);
          const messageId = env.ids();
          db.prepare(
            `INSERT INTO messages (id, dir, channel, author, kind, text, op_id, created_at)
             VALUES (?, 'in', 'cli', 'operator', 'command', ?, ?, ?)`,
          ).run(
            messageId,
            `pp op resolve ${p.op_id} --${p.outcome === "done" ? "done" : "not-done"}`,
            p.op_id,
            env.clock.wallMs(),
          );
          env.ops.resolveUncertain(db, p.op_id, p.outcome, messageId);
          return { op_id: p.op_id, status: p.outcome === "done" ? ("done" as const) : ("failed" as const) };
        });
      },
    }),
  );
  return table;
}

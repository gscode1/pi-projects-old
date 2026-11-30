// The memory role tools (04 §1.2-§1.3, 03 §6.2-§6.4): `memory_get` (every role) and `memory_set`/`memory_delete`
// (coordinator only, non-reserved keys). A thread proposes a fact in its `report`; the coordinator commits it citing
// that report (D290). Authorization by role, the strict schema and
// run fencing are the dispatcher's; these handlers own the memory rules, each write in one "DB tool call"
// transaction with its operation row (02 §7.1 "DB tool call", TxnOp `tool_call`). The coordinator registers them in
// its `handlers` map (memory/coordinator.ts), threads in `THREAD_TOOL_HANDLERS` (thread/tools.ts; D105, D113).

import { PpError, type ToolArgs, type ToolName } from "@pp/protocol";
import type { Clock } from "../clock/index.ts";
import type { IdGen } from "../ids.ts";
import type { Operations } from "../ops/operations.ts";
import type { Db } from "../store/db.ts";
import type { Txns } from "../store/txn.ts";
import { isReserved, reservedError } from "./rules.ts";
import { deleteMemory, purgeExpired, readMemory, resolveSource, writeMemory } from "./store.ts";

export interface MemoryEnv {
  db: Db;
  txns: Txns;
  clock: Clock;
  ids: IdGen;
  ops: Operations;
}

/** Who calls, in which operation scope (02 §2): the dispatcher's run. */
export interface MemoryCaller {
  /** `coordinator` or the thread id `t<n>`. */
  actor: string;
  scope: string;
  dispatchId: string;
  runGen: number;
}

type Args = Readonly<Record<string, unknown>>;

const opCall = (c: MemoryCaller, tool: ToolName, args: Args) => ({
  scope: c.scope,
  tool,
  args,
  actor: c.actor,
  dispatchId: c.dispatchId,
  runGen: c.runGen,
});

export function memoryGet(env: MemoryEnv, args: ToolArgs<"memory_get">): unknown {
  return {
    rows: readMemory(env.db, env.clock.wallMs(), {
      ...(args.keys === undefined ? {} : { keys: args.keys }),
      ...(args.prefix === undefined ? {} : { prefix: args.prefix }),
    }),
    replayed: false,
  };
}

export function memorySet(env: MemoryEnv, c: MemoryCaller, args: ToolArgs<"memory_set">): unknown {
  if (isReserved(args.key)) throw reservedError(args.key, "memory_set");
  return env.txns.tx("tool_call", (db) => {
    // Lazy expiry: every memory transaction first ends what `expires_at` already ended.
    purgeExpired(db, env.clock);
    const out = env.ops.runDb(db, opCall(c, "memory_set", args), (opId) => {
      const source = resolveSource(db, args.source_id);
      return writeMemory(db, env.clock, {
        key: args.key,
        value: args.value,
        expectedRevision: args.expected_revision,
        expiresAt: args.expires_at,
        source,
        opId,
        actor: c.actor,
        runGen: c.runGen,
      });
    });
    return { ...out.result, replayed: out.replayed };
  });
}

export function memoryDelete(env: MemoryEnv, c: MemoryCaller, args: ToolArgs<"memory_delete">): unknown {
  if (isReserved(args.key)) throw reservedError(args.key, "memory_delete");
  return env.txns.tx("tool_call", (db) => {
    purgeExpired(db, env.clock);
    const out = env.ops.runDb(db, opCall(c, "memory_delete", args), (opId) => {
      const source = resolveSource(db, args.source_id);
      // A thread's report proposes a fact, not a deletion (D112, D290).
      if (source.kind === "proposal") {
        throw new PpError("E_INVALID_SOURCE", "a delete cites an operator message or a resolved card", {
          source_id: source.id,
        });
      }
      return deleteMemory(db, env.clock, {
        key: args.key,
        expectedRevision: args.expected_revision,
        source,
        opId,
        actor: c.actor,
        runGen: c.runGen,
      });
    });
    return { ...out.result, replayed: out.replayed };
  });
}

/** What a thread's memory tools need: the env and the thread's current run (scope and fence), from the thread actor. */
export interface MemoryThreadDeps extends MemoryEnv {
  /** The dispatch the thread's child is in, or undefined between runs (`E_STALE_RUN`). */
  run: (threadId: string) => Omit<MemoryCaller, "actor"> | undefined;
}

export function threadCaller(deps: MemoryThreadDeps, threadId: string): MemoryCaller {
  const run = deps.run(threadId);
  if (run === undefined) throw new PpError("E_STALE_RUN", `${threadId} has no run in progress`);
  return { actor: threadId, ...run };
}

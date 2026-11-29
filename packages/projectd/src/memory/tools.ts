// The memory role tools (04 §1.2-§1.3, 03 §6.2-§6.4): `memory_get` (every role), `memory_set`/`memory_delete`
// (coordinator only, non-reserved keys) and `propose_fact` (threads). Authorization by role, the strict schema and
// run fencing are the dispatcher's; these handlers own the memory rules, each write in one "DB tool call"
// transaction with its operation row (02 §7.1 "DB tool call", TxnOp `tool_call`). The coordinator registers them in
// its `handlers` map (memory/coordinator.ts), threads in `THREAD_TOOL_HANDLERS` (thread/tools.ts; D105, D113).

import { parseDuration, PpError, type ToolArgs, type ToolName } from "@pp/protocol";
import type { Clock } from "../clock/index.ts";
import type { EffectiveConfig } from "../config/load.ts";
import type { IdGen } from "../ids.ts";
import { addHint, type DigestLimits } from "../inbox/digest.ts";
import type { Operations } from "../ops/operations.ts";
import type { Db } from "../store/db.ts";
import type { Txns } from "../store/txn.ts";
import { checkSecret, checkValue, isReserved, MAX_OPEN_PROPOSALS, reservedError } from "./rules.ts";
import {
  deleteMemory,
  expireProposals,
  proposalKey,
  purgeExpired,
  readMemory,
  resolveSource,
  writeMemory,
} from "./store.ts";

export interface MemoryEnv {
  db: Db;
  txns: Txns;
  clock: Clock;
  ids: IdGen;
  ops: Operations;
  /** `memory.proposal_ttl` (live); the protocol default when no config is given (tests). */
  config?: EffectiveConfig | undefined;
}

/** Who calls, in which operation scope (02 §2): the dispatcher's run. */
export interface MemoryCaller {
  /** `coordinator` or the thread id `t<n>`. */
  actor: string;
  scope: string;
  dispatchId: string;
  runGen: number;
}

export function proposalTtlMs(config: EffectiveConfig | undefined): number {
  return config?.durationMs("memory.proposal_ttl") ?? parseDuration("7d");
}

type Args = Readonly<Record<string, unknown>>;

/** `digest.window` / `digest.max_hints` (live), with the 04 §6 defaults when no config is given. */
function digestLimits(config: EffectiveConfig | undefined): DigestLimits {
  return config === undefined
    ? { windowMs: parseDuration("5m"), maxHints: 10 }
    : { windowMs: config.durationMs("digest.window"), maxHints: config.number("digest.max_hints") };
}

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

/** Lazy expiry: every memory transaction first ends what the TTL already ended. */
function sweep(env: MemoryEnv, db: Db): number {
  const ttl = proposalTtlMs(env.config);
  expireProposals(db, env.clock, ttl);
  purgeExpired(db, env.clock);
  return ttl;
}

export function memorySet(env: MemoryEnv, c: MemoryCaller, args: ToolArgs<"memory_set">): unknown {
  if (isReserved(args.key)) throw reservedError(args.key, "memory_set");
  return env.txns.tx("tool_call", (db) => {
    const ttl = sweep(env, db);
    const out = env.ops.runDb(db, opCall(c, "memory_set", args), (opId) => {
      const source = resolveSource(db, args.source_id, env.clock.wallMs(), ttl);
      if (source.kind === "proposal" && proposalKey(db, source.id) !== args.key) {
        throw new PpError("E_INVALID_SOURCE", `proposal ${source.id} proposed another key`, {
          source_id: source.id,
        });
      }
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
    const ttl = sweep(env, db);
    const out = env.ops.runDb(db, opCall(c, "memory_delete", args), (opId) => {
      const source = resolveSource(db, args.source_id, env.clock.wallMs(), ttl);
      // A proposal proposes a fact, not a deletion (D112).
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

/**
 * `propose_fact` (03 §6.4): an `open` proposal and a coordinator hint (a digest member, `trust=data`) in one
 * transaction. Commit stays the coordinator's (`memory_set` citing the proposal id).
 */
export function proposeFact(env: MemoryEnv, c: MemoryCaller, args: ToolArgs<"propose_fact">): unknown {
  if (c.actor === "coordinator") throw new PpError("E_NOT_ALLOWED", "propose_fact is a thread tool");
  if (isReserved(args.key)) throw reservedError(args.key, "propose_fact");
  checkValue(args.value);
  // The evidence reaches the coordinator's prompt in the hint, so it gets the same filter.
  checkSecret(args.evidence, "evidence");
  return env.txns.tx("tool_call", (db) => {
    sweep(env, db);
    const out = env.ops.runDb(db, opCall(c, "propose_fact", args), (opId) => {
      const open = (db.prepare("SELECT count(*) AS n FROM proposals WHERE status = 'open'").get() as { n: number }).n;
      if (open >= MAX_OPEN_PROPOSALS) {
        throw new PpError("E_CAP", `${MAX_OPEN_PROPOSALS} proposals are already open`, { max: MAX_OPEN_PROPOSALS });
      }
      const id = env.ids();
      const now = env.clock.wallMs();
      db.prepare(
        `INSERT INTO proposals (id, thread_id, key, value, reason, status, op_id, created_at)
         VALUES (?, ?, ?, ?, ?, 'open', ?, ?)`,
      ).run(id, c.actor, args.key, args.value, args.evidence, opId, now);
      // A proposal is no flush trigger: it waits for the window or the hint count (01 §5.3).
      addHint(
        { db, clock: env.clock, ids: env.ids },
        {
          origin: "thread",
          threadId: c.actor,
          text:
            `${c.actor} proposes memory ${args.key} = ${JSON.stringify(args.value)} (proposal ${id}; evidence: ` +
            `${JSON.stringify(args.evidence)}). Commit it with memory_set(source_id="${id}") only if you can ` +
            "verify it; otherwise ignore it.",
          data: { proposal_id: id, key: args.key, value: args.value, evidence: args.evidence },
        },
        digestLimits(env.config),
      );
      return { proposal_id: id };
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

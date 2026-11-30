// projectd's half of the coordinator's role tools (04 §1, 03 §2.3-§2.4): every `req` on the coordinator's agent stream
// is authorized by the stream's bound role, re-validated with the protocol schema (strict; terminal tools also on the
// raw args, D81), fenced to the current dispatch (`E_STALE_RUN`) and run as an operation (02 §2). The two visible
// actions, `reply` and `no_reply_needed`, end the run and ack every event it delivered in their own transaction
// (01 §4, D303); every other tool is a handler of the module that owns it, and one without a handler answers
// `E_UNAVAILABLE` (D77).

import {
  CONFIG_KEYS,
  errorBody,
  type ErrorBody,
  isToolName,
  parseDuration,
  PpError,
  ROLE_TOOLS,
  type ToolArgs,
  ToolReqParams,
  type ToolName,
  TOOLS,
} from "@pp/protocol";
import { Value } from "typebox/value";
import type { ChildRequest, RequestOutcome } from "../agent/channel.ts";
import type { Clock } from "../clock/index.ts";
import type { IdGen } from "../ids.ts";
import { restartAskedWaits } from "../cards/expiry.ts";
import { ackAllDelivered, operatorUnacked } from "../inbox/acks.ts";
import { postOperator } from "../inbox/posts.ts";
import { recordFooter } from "../requests/record.ts";
import { applyReply, assertSettled } from "../requests/store.ts";
import type { Operations } from "../ops/operations.ts";
import type { Db } from "../store/db.ts";
import { StoreWriteError, type Txns } from "../store/txn.ts";

/** The dispatch a tool call belongs to; set by the actor from T-dispatch until the run settles. */
export interface ToolRun {
  dispatchId: string;
  runGen: number;
  /** `dispatches.scope_event_id`: the operation scope (02 §2). */
  scope: string;
  /** A terminal tool was accepted: later non-terminal calls are stale (01 §4 rule 2). */
  terminalAccepted: boolean;
}

/**
 * A role-tool handler registered by the module that owns the tool (D105): it runs after authorization, the schema
 * checks and run fencing. Most are synchronous (one transaction); one that must read outside a transaction first
 * (`thread_start`'s `inspect`, D68) returns a promise and re-checks the run inside its transaction (D116).
 */
export type CoordinatorToolHandler = (args: Readonly<Record<string, unknown>>, run: ToolRun) => unknown;

export interface CoordinatorToolsDeps {
  db: Db;
  txns: Txns;
  clock: Clock;
  ids: IdGen;
  ops: Operations;
  /** `channels.ntfy.enabled`, read per call (a live key). */
  push: () => boolean;
  /** `OperatorSocket.notifyOutbound`: wakes `replies.pull` long polls. */
  onOutbound: () => void;
  /** `waits.coordinator_expiry` (live), read per `reply(kind=question)`; the protocol default when omitted (D287). */
  waitExpiryMs?: () => number;
  /** The run the coordinator's stream is in, or undefined between runs. */
  run: () => ToolRun | undefined;
  /** M4 handlers, one entry per tool from its module; a tool without one answers `E_UNAVAILABLE` (D95). */
  handlers?: ReadonlyMap<ToolName, CoordinatorToolHandler>;
}

const DEFAULT_WAIT_EXPIRY_MS = parseDuration(String(CONFIG_KEYS["waits.coordinator_expiry"]?.default));

const fail = (code: Parameters<typeof errorBody>[0], message: string, details?: Record<string, unknown>) =>
  ({ ok: false, e: errorBody(code, message, details) }) satisfies RequestOutcome;

function schemaError(name: string, schema: (typeof TOOLS)[ToolName]["args"], value: unknown, what: string): ErrorBody {
  const first = Value.Errors(schema, value)[0];
  const where = first === undefined ? "" : ` at ${first.instancePath || "/"}: ${first.message}`;
  return errorBody("E_SCHEMA", `${name} ${what} do not match the schema${where}`);
}

function toolFailure(err: unknown): RequestOutcome {
  if (err instanceof PpError) return { ok: false, e: err.toBody() };
  if (err instanceof StoreWriteError) return fail("E_STORE", err.message);
  throw err;
}

export class CoordinatorTools {
  private readonly d: CoordinatorToolsDeps;

  constructor(d: CoordinatorToolsDeps) {
    this.d = d;
  }

  /**
   * The `AgentChannel` request handler of a coordinator child. Each call is one transaction; it is synchronous unless
   * the tool's handler returns a promise (D116).
   */
  handle(req: ChildRequest): RequestOutcome | Promise<RequestOutcome> {
    if (!isToolName(req.m)) return fail("E_UNKNOWN_METHOD", `unknown method ${req.m}`);
    const name = req.m;
    if (!(ROLE_TOOLS.coordinator as readonly string[]).includes(name)) {
      return fail("E_NOT_ALLOWED", `${name} is not a coordinator tool (03 §2.3)`);
    }
    if (!Value.Check(ToolReqParams, req.p)) return fail("E_SCHEMA", "a tool request needs {tool_call_id, args}");
    const run = this.d.run();
    if (run === undefined) return fail("E_STALE_RUN", "no coordinator run is in progress");
    const spec = TOOLS[name];
    if (run.terminalAccepted && !spec.terminal) {
      return fail("E_STALE_RUN", "this run already ended with a visible action");
    }
    const args = req.p.args;
    if (!Value.Check(spec.args, args)) return { ok: false, e: schemaError(name, spec.args, args, "arguments") };
    // 03 §2.4: a terminal tool is accepted only if the arguments the model actually sent pass the strict schema.
    if (spec.terminal && (req.p.raw_args === undefined || !Value.Check(spec.args, req.p.raw_args))) {
      return { ok: false, e: schemaError(name, spec.args, req.p.raw_args, "raw arguments") };
    }
    const accepted = (r: unknown): RequestOutcome => {
      if (spec.terminal) run.terminalAccepted = true;
      return { ok: true, r };
    };
    let r: unknown;
    try {
      r = this.call(name, args as Readonly<Record<string, unknown>>, run);
    } catch (err) {
      return toolFailure(err);
    }
    return r instanceof Promise ? r.then(accepted, toolFailure) : accepted(r);
  }

  /** Every coordinator tool this build answers beyond `E_UNAVAILABLE`: `reply`, `no_reply_needed` and each handler (D77). */
  registered(): ToolName[] {
    return ["reply", "no_reply_needed", ...(this.d.handlers?.keys() ?? [])];
  }

  private call(name: ToolName, args: Readonly<Record<string, unknown>>, run: ToolRun): unknown {
    switch (name) {
      case "reply":
        return this.reply(args as ToolArgs<"reply">, run);
      case "no_reply_needed":
        return this.noReplyNeeded(args as ToolArgs<"no_reply_needed">, run);
      default:
        break;
    }
    const handler = this.d.handlers?.get(name);
    if (handler !== undefined) return handler(args, run);
    throw new PpError("E_UNAVAILABLE", `${name} is not available in this build yet; it arrives with threads (M4)`);
  }

  /** 02 §7.1 `reply`: op + `messages(out)` + push `outbox` + acks + `done`, one transaction. */
  private reply(args: ToolArgs<"reply">, run: ToolRun): unknown {
    const { txns, clock, ids, ops } = this.d;
    return txns.tx("reply", (db) => {
      const ctx = { db, clock, ids, push: this.d.push(), onOutbound: this.d.onOutbound };
      // The message answers the run's first operator message, if it delivered one (`messages.event_id`).
      const answers = operatorUnacked(db, run.dispatchId)[0];
      const out = ops.runDb(db, this.opCall("reply", args, run), (opId) => {
        const messageId = postOperator(ctx, {
          author: "coordinator",
          kind: args.kind,
          text: args.kind === "outcome" ? args.text + recordFooter(db, args.refs?.thread_ids ?? []) : args.text,
          opId,
          ...(answers === undefined ? {} : { eventId: answers }),
        });
        ackAllDelivered(ctx, run.dispatchId, opId);
        if (args.kind === "question") {
          restartAskedWaits(db, {
            threadIds: args.refs?.thread_ids ?? [],
            messageId,
            now: clock.wallMs(),
            expiryMs: this.d.waitExpiryMs?.() ?? DEFAULT_WAIT_EXPIRY_MS,
          });
        }
        // D273: marks the request's items and settles it, or refuses (E_UNSETTLED) so nothing above commits.
        applyReply(db, clock, {
          kind: args.kind,
          messageId,
          dispatchId: run.dispatchId,
          threadIds: args.refs?.thread_ids ?? [],
          marks: args.outcomes ?? [],
        });
        return { message_id: messageId };
      });
      // An identical repeat (02 §2): the message exists once; events delivered again in this run are acked by it.
      if (out.replayed) ackAllDelivered(ctx, run.dispatchId, out.opId);
      return { ...out.result, replayed: out.replayed };
    });
  }

  /** Ends the run with no message (D303): acks everything delivered, unless an operator message is unanswered. */
  private noReplyNeeded(args: ToolArgs<"no_reply_needed">, run: ToolRun): unknown {
    const { txns, clock, ids, ops } = this.d;
    return txns.tx("reply", (db) => {
      const ctx = { db, clock, ids };
      const waiting = operatorUnacked(db, run.dispatchId);
      if (waiting.length > 0) {
        throw new PpError(
          "E_NEEDS_REPLY",
          `this run delivered operator message(s) ${waiting.join(", ")}; answer with reply`,
          { event_ids: waiting },
        );
      }
      const out = ops.runDb(
        db,
        this.opCall("no_reply_needed", args as Readonly<Record<string, unknown>>, run),
        (opId) => {
          ackAllDelivered(ctx, run.dispatchId, opId);
          assertSettled(db);
          return {};
        },
      );
      if (out.replayed) ackAllDelivered(ctx, run.dispatchId, out.opId);
      return { ...out.result, replayed: out.replayed };
    });
  }

  private opCall(tool: ToolName, args: Readonly<Record<string, unknown>>, run: ToolRun) {
    return { scope: run.scope, tool, args, actor: "coordinator", dispatchId: run.dispatchId, runGen: run.runGen };
  }
}

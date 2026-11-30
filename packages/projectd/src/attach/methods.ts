// `attach.open` and `attach.input` (04 §3, D12, D186-D188). `attach.open` is a streaming method: it sends the thread's
// state, then its sanitized live text as `evt attach.output{text}` frames, and answers when the client detaches (the
// connection closes), or when the thread reaches a terminal state. `attach.input` relays a typed line as an
// `operator_attached` event (advisory, D12) to the thread's inbox.

import {
  AttachInputParams,
  type AttachInputResult,
  AttachOpenParams,
  type AttachOpenResult,
  PpError,
} from "@pp/protocol";
import { enqueueEvent } from "../inbox/events.ts";
import { defineMethod, type MethodContext, type MethodDeps, type MethodTable } from "../opsock/methods.ts";
import { TERMINAL_STATES } from "../thread/machine.ts";
import { getThread, transitionThread } from "../thread/state.ts";
import type { AttachHub } from "./hub.ts";

export interface AttachEnv {
  hub: AttachHub;
  /** A thread woke by attach input is admitted at once instead of at the next tick. */
  kick?: () => void;
}

/** One `evt` is far below the 1 MiB frame limit even with every character a 4-byte escape in JSON. */
const EVT_CHARS = 16 * 1024;

const terminalError = (id: string, state: string, cause: string | null): PpError =>
  new PpError(
    "E_STATE",
    `${id} is ${state}${cause === null ? "" : ` (${cause})`}: a finished thread cannot be attached`,
    {
      state,
      ...(cause === null ? {} : { state_cause: cause }),
    },
  );

/** Refuses a thread that does not exist or has ended (04 §5: "refuses terminal threads with the state"). */
function liveThread(deps: MethodDeps, threadId: string) {
  const t = getThread(deps.db, threadId);
  if (t === undefined) throw new PpError("E_NOT_FOUND", `no thread ${threadId}`);
  if (TERMINAL_STATES.includes(t.state)) throw terminalError(t.id, t.state, t.state_cause);
  return t;
}

async function open(ctx: MethodContext, env: AttachEnv, threadId: string): Promise<AttachOpenResult> {
  const t = liveThread(ctx.deps, threadId);
  ctx.emit("attach.state", { thread_id: t.id, state: t.state });
  const sub = env.hub.subscribe(t.id);
  // One tick wait at a time: a stream with many small deltas must not queue a waiter per wake-up.
  let tick = ctx.outbound();
  const aborted = new Promise<void>((r) => ctx.signal.addEventListener("abort", () => r(), { once: true }));
  try {
    for (;;) {
      const text = sub.take();
      for (let i = 0; i < text.length; i += EVT_CHARS)
        ctx.emit("attach.output", { text: text.slice(i, i + EVT_CHARS) });
      const now = getThread(ctx.deps.db, t.id);
      if (now === undefined || TERMINAL_STATES.includes(now.state)) {
        // The last text (a final report line) was taken above; one more look in case it arrived with the state.
        const rest = sub.take();
        if (rest !== "") ctx.emit("attach.output", { text: rest });
        env.hub.forget(t.id);
        return { state: now?.state ?? "closed" };
      }
      if (ctx.signal.aborted) return { state: now.state };
      // Text or a poke wakes it; a tick re-reads the state (a thread cancelled without a live child gives no poke).
      let ticked = false;
      await Promise.race([
        sub.ready(),
        aborted,
        tick.then(() => {
          ticked = true;
        }),
      ]);
      if (ticked) tick = ctx.outbound();
    }
  } finally {
    sub.close();
  }
}

function input(deps: MethodDeps, env: AttachEnv, p: AttachInputParams): AttachInputResult {
  const { db, clock, ids } = deps;
  const r = db
    .transaction(() => {
      const t = liveThread(deps, p.thread_id);
      const eventId = enqueueEvent(
        { db, clock, ids },
        { kind: "operator_attached", target: `t${t.seq}`, payload: { text: p.text } },
      );
      // T21: a waiting thread wakes. `waiting_operator` holds the event until its card is answered (01 §1.5); the other
      // states take it at the next dispatch (T21b).
      let state = t.state;
      if (t.state === "waiting_timer" || t.state === "waiting_coordinator") {
        transitionThread(db, clock, { threadId: t.id, row: "T21", to: "ready" });
        state = "ready";
      }
      return { event_id: eventId, thread_state: state };
    })
    .immediate();
  if (r.thread_state === "ready") env.kick?.();
  return r;
}

export function addAttachMethods(table: MethodTable, env: AttachEnv): MethodTable {
  table.set(
    "attach.open",
    defineMethod({ gate: "none", params: AttachOpenParams, handle: (ctx, p) => open(ctx, env, p.thread_id) }),
  );
  table.set(
    "attach.input",
    defineMethod({ gate: "ancestry", params: AttachInputParams, handle: (ctx, p) => input(ctx.deps, env, p) }),
  );
  return table;
}

// The methods M3 serves (plan M3 deliverables: `status`, `message.send`, `replies.pull`). Gates as 04 §3.

import { MessageSendParams, RepliesPullParams, StatusParams } from "@pp/protocol";
import { sendOperatorMessage } from "./message-send.ts";
import { defineMethod, type MethodTable } from "./methods.ts";
import { pullReplies } from "./replies.ts";
import { readStatus } from "./status.ts";

export function coreMethods(): MethodTable {
  return new Map([
    ["status", defineMethod({ gate: "none", params: StatusParams, handle: (ctx) => readStatus(ctx.deps) })],
    [
      "message.send",
      defineMethod({
        gate: "ancestry",
        params: MessageSendParams,
        handle: (ctx, p) => sendOperatorMessage(ctx.deps, p),
      }),
    ],
    [
      "replies.pull",
      defineMethod({ gate: "none", params: RepliesPullParams, handle: (ctx, p) => pullReplies(ctx, p) }),
    ],
  ]);
}

// `message.send` (04 §3, 02 §1.1): an operator message from the CLI, stored by the inbox's "operator message in"
// transaction (messages row + `operator_message` event + audit, deduplicated on `(channel='cli', client_msg_id)`).
// The socket response is the channel's acknowledgement and goes out only after that commit.

import type { MessageSendParams, MessageSendResult } from "@pp/protocol";
import { acceptOperatorMessage } from "../inbox/events.ts";
import type { MethodDeps } from "./methods.ts";

export const CLI_CHANNEL = "cli";

export function sendOperatorMessage(deps: MethodDeps, p: MessageSendParams): MessageSendResult {
  const { db, clock, ids } = deps;
  const r = db
    .transaction(() =>
      acceptOperatorMessage(
        { db, clock, ids },
        {
          channel: CLI_CHANNEL,
          externalId: p.client_msg_id,
          text: p.text,
          ...(deps.catchUpSilenceMs === undefined ? {} : { catchUpSilenceMs: deps.catchUpSilenceMs() }),
        },
      ),
    )
    .immediate();
  return { message_id: r.messageId, event_id: r.eventId, duplicate: r.duplicate };
}

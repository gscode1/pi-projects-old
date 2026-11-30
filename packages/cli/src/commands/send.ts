// `pp send` (04 §5): one operator message over `message.send`; `--wait` blocks for the reply that acks it.

import { randomUUID } from "node:crypto";
import type { OperatorClient } from "@pp/cli/client";
import type { MessageView, RepliesPullParams } from "@pp/protocol";
import { CliError, EXIT, lastValue, parseDuration, parseFlags, usage } from "../args.ts";
import type { Ctx, Result } from "../context.ts";
import { withClient } from "../session.ts";
import type { Command } from "./command.ts";
import { formatPost, PAGE } from "./inbox.ts";

const MAX_WAIT_MS = 25_000;

/** The first post that answers `eventId` (acks it, or is its degraded/capped/dead template, D61, D63). */
async function waitForReply(client: OperatorClient, eventId: string, ms: number): Promise<MessageView | undefined> {
  const deadline = Date.now() + ms;
  let cursor: string | undefined;
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) return undefined;
    const params: RepliesPullParams = { limit: PAGE, wait_ms: Math.min(left, MAX_WAIT_MS) };
    if (cursor !== undefined) params.cursor = cursor;
    const res = await client.call("replies.pull", params, { timeoutMs: Math.min(left, MAX_WAIT_MS) + 10_000 });
    const hit = res.items.find((m) => m.dir === "out" && (m.acks.includes(eventId) || m.event_id === eventId));
    if (hit !== undefined) return hit;
    if (res.cursor !== null) cursor = res.cursor;
  }
}

async function run(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const p = parseFlags(argv, { value: ["--wait"] });
  const text = p.positionals.join(" ").trim();
  if (text === "") throw usage("pp send needs a message");
  const waitText = lastValue(p, "--wait");
  const waitMs = waitText === undefined ? undefined : parseDuration(waitText);
  return withClient(ctx, async (client) => {
    const sent = await client.call("message.send", { text, client_msg_id: randomUUID() });
    const lines = [`sent ${sent.message_id}`];
    if (waitMs === undefined) return { data: sent, lines };
    // Read without marking seen and without the cursor file, so `pp inbox` still shows the reply.
    const reply = await waitForReply(client, sent.event_id, waitMs);
    if (reply === undefined) {
      throw new CliError(EXIT.timeout, "E_TIMEOUT", `no reply to ${sent.message_id} within ${waitText ?? ""}`);
    }
    return { data: { ...sent, reply }, lines: [...lines, formatPost(reply)] };
  });
}

export const send: Command = {
  name: "send",
  summary: "send one message to the coordinator",
  usage: ["send <text...> [--wait <dur>]"],
  run,
};

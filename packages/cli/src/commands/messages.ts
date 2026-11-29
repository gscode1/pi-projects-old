// `pp send` and `pp inbox` (04 §5): one operator message over `message.send`, and the unseen posts over
// `replies.pull` from this client's cursor (D26). Both start projectd on demand.

import { randomUUID } from "node:crypto";
import { cursorFilePath, type OperatorClient, pullFromCursor, writeCursor } from "@pp/cli/client";
import type { MessageView, RepliesPullParams } from "@pp/protocol";
import { CliError, EXIT, lastValue, parseDuration, parseFlags, usage } from "../args.ts";
import type { Ctx, Result } from "../context.ts";
import { connectOrStart } from "../daemon.ts";
import { resolveProject } from "../project.ts";

const PAGE = 200;
const MAX_WAIT_MS = 25_000;
/** A cursor before every ULID, for `pp inbox --all`. */
const CURSOR_ZERO = `m:${"0".repeat(26)}`;

export function formatPost(m: MessageView): string {
  const d = new Date(m.created_at);
  const two = (n: number): string => String(n).padStart(2, "0");
  const at = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
  const kind = m.kind === "info" ? "" : ` [${m.kind}]`;
  return `${at} ${m.author}${kind}: ${m.text}`;
}

async function withClient<T>(ctx: Ctx, fn: (c: OperatorClient, projectId: string) => Promise<T>): Promise<T> {
  const project = resolveProject(ctx.env, ctx.cwd, ctx.project);
  const client = await connectOrStart(ctx, project);
  try {
    return await fn(client, project.id);
  } finally {
    client.close();
  }
}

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

export async function send(ctx: Ctx, argv: readonly string[]): Promise<Result> {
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

export async function inbox(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const p = parseFlags(argv, { bool: ["--all", "--no-mark"] });
  if (p.positionals.length > 0) throw usage("pp inbox takes no arguments");
  const all = p.bools.has("--all");
  return withClient(ctx, async (client, projectId) => {
    const file = cursorFilePath(projectId, ctx.env);
    const items: MessageView[] = [];
    let page: { items: MessageView[]; unseen: number; cursor: string | null };
    let first = true;
    do {
      const opts = { limit: PAGE, mark_seen: !p.bools.has("--no-mark") };
      if (all && first) {
        // `--all` re-reads from the first post; the cursor file then moves to the newest one as usual.
        page = await client.call("replies.pull", { ...opts, cursor: CURSOR_ZERO });
        if (page.cursor !== null && page.cursor !== CURSOR_ZERO) {
          writeCursor(file, page.cursor);
        }
      } else {
        page = await pullFromCursor(client, file, opts, () => undefined);
      }
      first = false;
      items.push(...page.items);
    } while (page.items.length === PAGE);
    return {
      data: { items, unseen: page.unseen, cursor: page.cursor },
      lines: items.length === 0 ? ["no new posts"] : items.map(formatPost),
    };
  });
}

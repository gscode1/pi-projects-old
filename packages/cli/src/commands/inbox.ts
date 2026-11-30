// `pp inbox` (04 §5): the unseen posts over `replies.pull` from this client's cursor (D26). Starts projectd on demand.

import { cursorFilePath, pullFromCursor, writeCursor } from "@pp/cli/client";
import type { MessageView } from "@pp/protocol";
import { parseFlags, usage } from "../args.ts";
import type { Ctx, Result } from "../context.ts";
import { withClient } from "../session.ts";
import type { Command } from "./command.ts";

export const PAGE = 200;
/** A cursor before every ULID, for `pp inbox --all`. */
const CURSOR_ZERO = `m:${"0".repeat(26)}`;

export function formatPost(m: MessageView): string {
  const d = new Date(m.created_at);
  const two = (n: number): string => String(n).padStart(2, "0");
  const at = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
  const kind = m.kind === "info" ? "" : ` [${m.kind}]`;
  return `${at} ${m.author}${kind}: ${m.text}`;
}

async function run(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const p = parseFlags(argv, { bool: ["--all", "--no-mark"] });
  if (p.positionals.length > 0) throw usage("pp inbox takes no arguments");
  const all = p.bools.has("--all");
  return withClient(ctx, async (client, { id: projectId }) => {
    const file = cursorFilePath(projectId, ctx.env);
    const items: MessageView[] = [];
    let page: { items: MessageView[]; unseen: number; cursor: string | null };
    let replayCursor = CURSOR_ZERO;
    do {
      const opts = { limit: PAGE, mark_seen: !p.bools.has("--no-mark") };
      if (all) {
        // `--all` re-reads from the first post; the cursor file then moves to the newest one as usual.
        page = await client.call("replies.pull", { ...opts, cursor: replayCursor });
        if (page.cursor !== null && page.cursor !== replayCursor) {
          writeCursor(file, page.cursor);
          replayCursor = page.cursor;
        }
      } else {
        page = await pullFromCursor(client, file, opts, () => undefined);
      }
      items.push(...page.items);
    } while (page.items.length === PAGE);
    return {
      data: { items, unseen: page.unseen, cursor: page.cursor },
      lines: items.length === 0 ? ["no new posts"] : items.map(formatPost),
    };
  });
}

export const inbox: Command = {
  name: "inbox",
  summary: "print unseen posts",
  usage: ["inbox [--all] [--no-mark]"],
  run,
};

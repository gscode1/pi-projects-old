// `pp decide` (04 §5, 01 §1.5): no arguments lists the open cards; `<card> <option>` answers one over `decision.answer`.
// Headless by construction (`ssh host pp decide …` has no tty): it never prompts, pages or reads stdin. Losing the
// race against a `decision_close` or another `pp decide` is not an error of the call but is exit 5 with the note.

import type { DecisionView } from "@pp/protocol";
import { decide as answer } from "@pp/cli/client";
import { EXIT, lastValue, parseFlags, usage } from "../args.ts";
import type { Ctx, Result } from "../context.ts";
import { withClient } from "../session.ts";
import type { Command } from "./command.ts";

function cardLines(c: DecisionView): string[] {
  const where = c.thread_id === undefined ? "no thread" : c.thread_id;
  const options = c.options.map((o, i) => `    [${i}] ${o}${i === c.recommended ? "  (recommended)" : ""}`);
  return [`${c.decision_id}  (${where})  ${c.question}`, ...options];
}

async function run(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const p = parseFlags(argv, { value: ["--text"] });
  const text = lastValue(p, "--text");
  const [card, ...rest] = p.positionals;
  if (card === undefined) {
    if (text !== undefined) throw usage("pp decide --text needs a card and an option");
    return withClient(ctx, async (client) => {
      const { decisions } = await client.call("decisions.list", { status: "open" });
      return {
        data: { decisions },
        lines: decisions.length === 0 ? ["no open cards"] : decisions.flatMap(cardLines),
      };
    });
  }
  const option = rest.join(" ").trim();
  if (option === "") throw usage("pp decide <card> <option> [--text <t>]");
  return withClient(ctx, async (client) => {
    const res = await answer(client, card, option, text);
    return { data: res, lines: [res.note], ...(res.status === "resolved" ? {} : { exit: EXIT.rejected }) };
  });
}

export const decide: Command = {
  name: "decide",
  summary: "list open cards, or answer one",
  usage: ["decide [<card> <option>] [--text <t>]"],
  run,
};

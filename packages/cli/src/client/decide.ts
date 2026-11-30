// `decision.answer` for a human-typed reference (04 §3, §5): shared by `pp decide` and the `/pp-decide` command of the
// operator extension (M6-3), so a card id prefix and an option label resolve the same way in both. Only the socket
// call carries authority; this file just turns what the operator typed into `{decision_id, option, text?}`.

import { type DecisionAnswerResult, type DecisionView, PpError } from "@pp/protocol";
import type { OperatorClient } from "./connection.ts";

/** One card by full id or by a unique id prefix (case-insensitive); `E_NOT_FOUND` for none or an ambiguous prefix. */
export function resolveCard(cards: readonly DecisionView[], ref: string): DecisionView {
  const want = ref.trim().toUpperCase();
  if (want === "") throw new PpError("E_SCHEMA", "a card id is needed");
  const exact = cards.find((c) => c.decision_id === want);
  if (exact !== undefined) return exact;
  const hits = cards.filter((c) => c.decision_id.startsWith(want));
  if (hits.length === 1 && hits[0] !== undefined) return hits[0];
  if (hits.length > 1) throw new PpError("E_NOT_FOUND", `card id prefix ${ref} is ambiguous (${hits.length} cards)`);
  throw new PpError("E_NOT_FOUND", `no card ${ref}`);
}

/** An option index, or a label (exact, then a unique prefix; case-insensitive); `E_SCHEMA` otherwise. */
export function resolveOption(card: Pick<DecisionView, "decision_id" | "options">, ref: string): number {
  const options = card.options;
  const listed = options.map((o, i) => `${i} ${o}`).join(", ");
  const text = ref.trim();
  if (/^\d+$/.test(text)) {
    const i = Number(text);
    if (i < options.length) return i;
    throw new PpError("E_SCHEMA", `card ${card.decision_id} has options ${listed}`);
  }
  const lower = text.toLowerCase();
  const exact = options.flatMap((o, i) => (o.toLowerCase() === lower ? [i] : []));
  if (exact.length === 1 && exact[0] !== undefined) return exact[0];
  const prefix = options.flatMap((o, i) => (lower !== "" && o.toLowerCase().startsWith(lower) ? [i] : []));
  if (prefix.length === 1 && prefix[0] !== undefined) return prefix[0];
  throw new PpError(
    "E_SCHEMA",
    `${prefix.length > 1 ? "ambiguous" : "unknown"} option ${JSON.stringify(ref)}; ${listed}`,
  );
}

/** Resolves `cardRef` and `optionRef` against the live cards and answers; the loser of a race gets its note back. */
export async function decide(
  client: OperatorClient,
  cardRef: string,
  optionRef: string,
  text?: string,
): Promise<DecisionAnswerResult & { decision_id: string; option: number }> {
  // Open cards first; a card that is already answered or cancelled still resolves, to tell the operator when.
  const open = (await client.call("decisions.list", { status: "open" })).decisions;
  let card: DecisionView;
  try {
    card = resolveCard(open, cardRef);
  } catch (e) {
    if (!(e instanceof PpError) || e.code !== "E_NOT_FOUND") throw e;
    card = resolveCard((await client.call("decisions.list", {})).decisions, cardRef);
  }
  const option = resolveOption(card, optionRef);
  const res = await client.call("decision.answer", {
    decision_id: card.decision_id,
    option,
    ...(text === undefined ? {} : { text }),
  });
  return { ...res, decision_id: card.decision_id, option };
}

// `decision.answer` for a human-typed reference (04 §3, §5): shared by `pp decide` and the `/pp-decide` command of the
// operator extension (M6-3), so a card reference and an option label resolve the same way in both. Only the socket
// call carries authority; this file just turns what the operator typed into `{decision_id, option, text?}`.
// D288: a card is named by its id, a unique id prefix or its thread (`t3`: that thread's sole open card); with no card
// named, the sole open card is meant. A lone all-digit word is always an option (a ULID prefix is digits too).

import { type DecisionAnswerResult, type DecisionView, PpError } from "@pp/protocol";
import type { OperatorClient } from "./connection.ts";

const THREAD = /^t[1-9][0-9]*$/i;
const DIGITS = /^\d+$/;

function cardList(cards: readonly DecisionView[]): string {
  return cards.map((c) => `  ${c.thread_id ?? "-"}  ${c.decision_id}  ${c.question}`).join("\n");
}

/**
 * One card by thread handle, full id or unique id prefix (case-insensitive); `E_NOT_FOUND` for none or an ambiguous
 * reference. A thread with several cards in `cards` needs the id, unless `latest` picks its newest (`cards` are in
 * creation order, as `decisions.list` returns them).
 */
export function resolveCard(cards: readonly DecisionView[], ref: string, o: { latest?: boolean } = {}): DecisionView {
  const want = ref.trim();
  if (want === "") throw new PpError("E_SCHEMA", "a card id is needed");
  if (THREAD.test(want)) {
    const tid = want.toLowerCase();
    const hits = cards.filter((c) => c.thread_id === tid);
    const pick = hits.length === 1 || o.latest === true ? hits.at(-1) : undefined;
    if (pick !== undefined) return pick;
    if (hits.length > 1) {
      throw new PpError("E_NOT_FOUND", `${tid} has ${hits.length} open cards; name one by id:\n${cardList(hits)}`);
    }
    throw new PpError("E_NOT_FOUND", `no card for ${tid}`);
  }
  const id = want.toUpperCase();
  const exact = cards.find((c) => c.decision_id === id);
  if (exact !== undefined) return exact;
  const hits = cards.filter((c) => c.decision_id.startsWith(id));
  if (hits.length === 1 && hits[0] !== undefined) return hits[0];
  if (hits.length > 1) throw new PpError("E_NOT_FOUND", `card id prefix ${ref} is ambiguous (${hits.length} cards)`);
  throw new PpError("E_NOT_FOUND", `no card ${ref}`);
}

/** The only open card, when no card is named; `E_NOT_FOUND` listing them when there are none or several. */
export function soleCard(open: readonly DecisionView[]): DecisionView {
  const [only] = open;
  if (open.length === 1 && only !== undefined) return only;
  if (open.length === 0) throw new PpError("E_NOT_FOUND", "no open cards");
  throw new PpError("E_NOT_FOUND", `${open.length} open cards; name one (thread or id):\n${cardList(open)}`);
}

/** An option index, or a label (exact, then a unique prefix; case-insensitive); `E_SCHEMA` otherwise. */
export function resolveOption(card: Pick<DecisionView, "decision_id" | "options">, ref: string): number {
  const options = card.options;
  const listed = options.map((o, i) => `${i} ${o}`).join(", ");
  const text = ref.trim();
  if (DIGITS.test(text)) {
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

/**
 * Whether the first word the operator typed names a card rather than starting the option: a thread handle, or an id
 * or id prefix of a known card. Never an all-digit word: that is an option.
 */
export async function namesCard(client: OperatorClient, word: string): Promise<boolean> {
  const w = word.trim();
  if (THREAD.test(w)) return true;
  if (w === "" || DIGITS.test(w)) return false;
  const id = w.toUpperCase();
  const { decisions } = await client.call("decisions.list", {});
  return decisions.some((c) => c.decision_id.startsWith(id));
}

const onThread = (c: DecisionView, ref: string): boolean => c.thread_id === ref.trim().toLowerCase();

/**
 * Resolves the card (`cardRef`, or the sole open card when undefined) and `optionRef` against the live cards and
 * answers; the loser of a race gets its note back.
 */
export async function decide(
  client: OperatorClient,
  cardRef: string | undefined,
  optionRef: string,
  text?: string,
): Promise<DecisionAnswerResult & { decision_id: string; option: number }> {
  // Open cards first; a card that is already answered or cancelled still resolves, to tell the operator when.
  const open = (await client.call("decisions.list", { status: "open" })).decisions;
  let card: DecisionView;
  if (cardRef === undefined) card = soleCard(open);
  else {
    try {
      card = resolveCard(open, cardRef);
    } catch (e) {
      // A thread with several open cards needs the id; anything else may name a card that is closed by now.
      if (!(e instanceof PpError) || e.code !== "E_NOT_FOUND" || open.some((c) => onThread(c, cardRef))) throw e;
      card = resolveCard((await client.call("decisions.list", {})).decisions, cardRef, { latest: true });
    }
  }
  const option = resolveOption(card, optionRef);
  const res = await client.call("decision.answer", {
    decision_id: card.decision_id,
    option,
    ...(text === undefined ? {} : { text }),
  });
  return { ...res, decision_id: card.decision_id, option };
}

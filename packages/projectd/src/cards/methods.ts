// The card methods of the operator socket (04 §3): `decisions.list` (open to any caller) and `decision.answer`
// (ancestry: a process inside a child cannot answer a card, D90). `decision.answer` is `op.decision_answer`.

import {
  type DecisionAnswerResult,
  DecisionAnswerParams,
  DecisionsListParams,
  type DecisionsListResult,
} from "@pp/protocol";
import { defineMethod, type MethodTable } from "../opsock/methods.ts";
import { answerCard } from "./answer.ts";
import type { CardEnv } from "./env.ts";
import { listDecisions } from "./rows.ts";

export function answerDecision(env: CardEnv, p: DecisionAnswerParams): DecisionAnswerResult {
  return env.txns.tx("decision", (db) =>
    answerCard(env, db, { decisionId: p.decision_id, option: p.option, text: p.text, resolvedBy: "operator" }),
  );
}

/** Adds the card methods to the dispatch table. */
export function addCardMethods(table: MethodTable, env: () => CardEnv): MethodTable {
  table.set(
    "decisions.list",
    defineMethod({
      gate: "none",
      params: DecisionsListParams,
      handle: (ctx, p): DecisionsListResult => ({ decisions: listDecisions(ctx.deps.db, p.status) }),
    }),
  );
  table.set(
    "decision.answer",
    defineMethod({ gate: "ancestry", params: DecisionAnswerParams, handle: (_ctx, p) => answerDecision(env(), p) }),
  );
  return table;
}

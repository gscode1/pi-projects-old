// What a card's options do when answered (01 §1.6, D66). A coordinator card's options are plain answers. A projectd
// card's options come from a fixed table per cause, and the action of each option is recorded in the args of the
// operation that created the card (`decisions.op_id`), so answering never re-derives it from text (D119).

export type OptionAction =
  /** The option's label is the answer: a `decision_answer` event (tickets linked to the card are satisfied). */
  | "answer"
  /** As `answer`, but the operator's `text` is the answer (a ticket with no options). */
  | "answer_text"
  /** `ready` with a notice "operator: resume" (`provider_error`: the streak is reset). */
  | "resume"
  /** The operator's `text` goes to the thread as a `decision_answer` event; `ready`. */
  | "rebrief"
  /** T24. */
  | "cancel"
  /** `deadline_ms += limits.deadline_extension_pct` of the type deadline, `extensions + 1`; `ready`. */
  | "extend"
  /** `cap_raises + 1` (effective thread caps × (1 + raises)); `ready`. */
  | "raise"
  /** `provider_error`: T26's resets (`restarts_used`, `free_resumes`, the streak) and `ready`. */
  | "restart"
  /** T25 card: T26. */
  | "restart_yes"
  /** T25 card: the thread stays `failed`. */
  | "restart_no";

/** Options that need the operator's `text` (`decision.answer{text}`, `pp decide --text`). */
export const TEXT_ACTIONS: readonly OptionAction[] = ["answer_text", "rebrief"];

/** The causes a projectd card is made for (01 T13, T18, T25, §1.6). Any other T18 cause gets the `no_report` set. */
export type ProjectdCardCause =
  "ask" | "no_report" | "no_progress" | "wait_escalation" | "deadline" | "provider_error" | "thread_cost" | "restart";

export interface CardOption {
  label: string;
  effect: OptionAction;
}

export interface CardSpec {
  question: string;
  reason: string;
  options: CardOption[];
  recommended: number;
}

const CANCEL: CardOption = { label: "cancel the thread", effect: "cancel" };

/** A ticket the T18 `ask` card is about (01 T18: "the thread's ask options + cancel thread"). */
export interface AskTicket {
  question: string;
  options: readonly string[] | null;
}

/** The 01 §1.6 option table. `name` is `t<n>` for the operator's text. */
export function projectdCardSpec(cause: string, name: string, ticket?: AskTicket): CardSpec {
  switch (cause) {
    case "ask": {
      if (ticket === undefined) return projectdCardSpec("no_report", name);
      const opts = ticket.options ?? [];
      const options: CardOption[] =
        opts.length >= 2
          ? opts.map((label) => ({ label, effect: "answer" as const }))
          : [{ label: "answer (pp decide --text)", effect: "answer_text" }];
      return {
        question: `${name} asks: ${ticket.question}`,
        reason: "the coordinator did not answer the thread's question in time",
        options: [...options, CANCEL],
        recommended: 0,
      };
    }
    case "deadline":
      return {
        question: `${name} reached its deadline. Extend it or cancel the thread?`,
        reason: "the automatic extension is used up",
        options: [{ label: "extend the deadline", effect: "extend" }, CANCEL],
        recommended: 0,
      };
    case "thread_cost":
      return {
        question: `${name} reached its cost cap. Raise the cap or cancel the thread?`,
        reason: "the thread's cost or token cap is reached",
        options: [{ label: "raise the thread cap", effect: "raise" }, CANCEL],
        recommended: 0,
      };
    case "provider_error":
      return {
        question: `${name} stopped on repeated provider errors. Resume, restart or cancel?`,
        reason: "the provider kept failing for this thread",
        options: [{ label: "resume", effect: "resume" }, { label: "restart", effect: "restart" }, CANCEL],
        recommended: 0,
      };
    case "restart":
      return {
        question: `Restart ${name}?`,
        reason: "the coordinator asked to restart a failed thread",
        options: [
          { label: "yes, restart", effect: "restart_yes" },
          { label: "no", effect: "restart_no" },
        ],
        recommended: 0,
      };
    default:
      return {
        question: `${name} has waited for the coordinator (${cause}). Resume, re-brief or cancel?`,
        reason: "the coordinator did not act on the thread in time",
        options: [
          { label: "resume", effect: "resume" },
          { label: "re-brief (pp decide --text)", effect: "rebrief" },
          CANCEL,
        ],
        recommended: 0,
      };
  }
}

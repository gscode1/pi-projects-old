// The scripted operator (06 §4.3, D174): fixed turns plus reactive rules with fixed answers, driven over the same
// operator-socket methods a person's `pp` uses (R-E8), so no simulator variance enters the result. It is a plain
// function over a small port, so the rules are tested without a daemon; `runTrial` supplies the real port.
//
// Turns run in order. A `say` is sent, then the driver waits until projectd has nothing left to do. An `on:` rule
// waits for its event, which is evaluated against what happened since the previous turn:
//   decision_card  an open card the driver has not answered yet; `answer` picks the option
//   reply          a coordinator post that came after the previous turn
//   thread_done    a thread in state `done` that no rule has reacted to yet
//   idle_for       the project is quiet (the settle window, so it matches at once after a `say`)
// A rule whose event never comes before the project settles is logged as not fired; the scenario's `expect` then
// decides, so a missing card is a failed trial and not a hang. Each rule fires at most once.

import type { Turn } from "./scenario.ts";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ evals/operator");

/** Polls between checks, and how many quiet polls in a row count as settled (a digest flush can lag one tick). */
export const POLL_MS = 100;
export const QUIET_POLLS = 5;

/** The part of a card view (04 §1.3) the rules read. */
export interface OpenCard {
  decision_id: string;
  question: string;
  options: readonly string[];
  recommended: number;
}

export interface OperatorPort {
  send(text: string, clientMsgId: string): Promise<void>;
  openCards(): Promise<OpenCard[]>;
  answer(decisionId: string, option: number): Promise<void>;
  /** projectd still has work (events due, open dispatches, live or admissible threads). */
  busy(): boolean;
  /** Coordinator posts so far. */
  coordinatorPosts(): number;
  /** Ids of the threads in state `done`. */
  doneThreads(): string[];
  sleep(ms: number): Promise<void>;
  /** Throws when the trial must stop (projectd exited, aborted, past its wall limit). */
  check(): void;
  /** Prefix of the `client_msg_id`s, so a trial's messages are idempotent per turn. */
  idPrefix: string;
}

/** The option a rule's `answer` names: an index, `recommended` (the default) or an option's text (case-insensitive). */
export function pickOption(card: OpenCard, answer: string | number | undefined): number {
  if (answer === undefined || answer === "recommended") return card.recommended;
  if (typeof answer === "number") {
    if (!Number.isInteger(answer) || answer < 0 || answer >= card.options.length) {
      throw new Error(
        `answer ${answer} is not an option index of card "${card.question}" (0-${card.options.length - 1})`,
      );
    }
    return answer;
  }
  const at = card.options.findIndex((o) => o.toLowerCase() === answer.toLowerCase());
  if (at < 0) throw new Error(`answer "${answer}" is not one of the options of card "${card.question}"`);
  return at;
}

/** Runs the turns; returns one log line per turn. Throws what `port.check` throws or a bad rule answer. */
export async function driveOperator(turns: readonly Turn[], port: OperatorPort): Promise<string[]> {
  const log: string[] = [];
  const answered = new Set<string>();
  const reacted = new Set<string>();
  let postMark = 0;
  let sent = 0;

  const say = async (text: string): Promise<void> => {
    await port.send(text, `${port.idPrefix}-${sent++}`);
    postMark = port.coordinatorPosts();
  };

  /** One poll; true once projectd has been quiet for the settle window. */
  let quiet = 0;
  const poll = async (): Promise<boolean> => {
    port.check();
    await port.sleep(POLL_MS);
    quiet = port.busy() ? 0 : quiet + 1;
    return quiet >= QUIET_POLLS;
  };
  const settle = async (): Promise<void> => {
    quiet = 0;
    while (!(await poll()));
  };

  for (const [i, turn] of turns.entries()) {
    if (!("on" in turn)) {
      await say(turn.say);
      log.push(`turn ${i}: said`);
      await settle();
      continue;
    }
    quiet = 0;
    let card: OpenCard | undefined;
    let thread: string | undefined;
    let fired = false;
    for (;;) {
      if (turn.on === "decision_card") {
        card = (await port.openCards()).find((c) => !answered.has(c.decision_id));
        fired = card !== undefined;
      } else if (turn.on === "reply") {
        fired = port.coordinatorPosts() > postMark;
      } else if (turn.on === "thread_done") {
        thread = port.doneThreads().find((t) => !reacted.has(t));
        fired = thread !== undefined;
      }
      if (fired) break;
      if (await poll()) {
        // idle_for waits for exactly this; any other rule's event did not come.
        fired = turn.on === "idle_for";
        break;
      }
    }
    if (!fired) {
      log.push(`turn ${i}: on ${turn.on} did not fire`);
      continue;
    }
    if (card !== undefined) {
      const option = pickOption(card, turn.answer);
      await port.answer(card.decision_id, option);
      answered.add(card.decision_id);
      log.push(`turn ${i}: answered card "${card.question}" with option ${option} (${card.options[option] ?? "?"})`);
    } else if (thread !== undefined) {
      reacted.add(thread);
      log.push(`turn ${i}: ${thread} done`);
    } else {
      postMark = port.coordinatorPosts();
      log.push(`turn ${i}: on ${turn.on}`);
    }
    if (turn.say !== undefined) {
      await say(turn.say);
      log.push(`turn ${i}: said`);
    }
    await settle();
  }
  return log;
}

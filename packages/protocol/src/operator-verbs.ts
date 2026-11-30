// The operator's `pp` verbs that matter to work in flight (D273). projectd renders them into `<capabilities>`; a CLI
// test checks every name here is in the CLI's command table, so the prompt never names a verb that does not exist.

export interface OperatorVerb {
  /** The first word of the command, as in the CLI's command table. */
  verb: string;
  usage: string;
  purpose: string;
}

export const OPERATOR_VERBS: readonly OperatorVerb[] = [
  { verb: "send", usage: "pp send <text>", purpose: "message the coordinator" },
  { verb: "status", usage: "pp status", purpose: "see the project, open requests and cards" },
  { verb: "decide", usage: "pp decide [<thread or card>] <option>", purpose: "answer a decision card" },
  { verb: "deliver", usage: "pp deliver <thread>", purpose: "push a finished code thread's branch to the remote" },
  { verb: "attach", usage: "pp attach <thread>", purpose: "talk to a running thread" },
  { verb: "thread", usage: "pp thread cancel|close|restart <thread>", purpose: "end or restart a thread" },
];

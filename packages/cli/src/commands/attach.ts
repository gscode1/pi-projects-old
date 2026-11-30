// `pp attach <thread>` (04 §5, D12, D186): the thread's live output as projectd streams it (`attach.open`; sanitized
// there, 03 §5, so this verb prints what it is given and strips nothing), and each line typed on stdin goes to
// `attach.input` as advice for the thread. A terminal thread is refused by projectd with its state (exit 5).
// Ctrl-C detaches (exit 130); end of input (Ctrl-D) detaches on a terminal, and keeps watching when stdin is a pipe or
// /dev/null, which makes `pp attach t3 </dev/null` a read-only view (the Rex window, v1.1).

import { createInterface } from "node:readline";
import type { OperatorClient } from "@pp/cli/client";
import { PpError } from "@pp/protocol";
import { EXIT, parseFlags, usage } from "../args.ts";
import type { Ctx, Result } from "../context.ts";
import { withClient } from "../session.ts";
import type { Command } from "./command.ts";

/** `t3`, `T3` and `3` all name thread t3. */
export function threadIdOf(arg: string): string {
  const m = /^[tT]?([1-9][0-9]*)$/.exec(arg);
  if (m === null) throw usage(`${JSON.stringify(arg)} is not a thread id (t<N>)`);
  return `t${m[1] ?? ""}`;
}

/** Output arrives in arbitrary pieces; whole lines are printed, the tail of an unfinished one waits for its newline. */
class Lines {
  private tail = "";
  constructor(private readonly write: (line: string) => void) {}
  push(text: string): void {
    const parts = (this.tail + text).split("\n");
    this.tail = parts.pop() ?? "";
    for (const l of parts) this.write(l);
  }
  flush(): void {
    if (this.tail !== "") this.write(this.tail);
    this.tail = "";
  }
}

async function attach(ctx: Ctx, client: OperatorClient, threadId: string): Promise<Result> {
  const lines = new Lines((l) => ctx.out(ctx.json ? JSON.stringify({ thread_id: threadId, text: l }) : l));
  let interrupted = false;
  let detached = false;
  const sendLine = (text: string): void => {
    if (text.trim() === "") return;
    client.call("attach.input", { thread_id: threadId, text }).then(
      (r) => {
        if (ctx.json) ctx.out(JSON.stringify({ thread_id: threadId, sent: r.event_id }));
      },
      (e: unknown) => ctx.err(`pp: ${e instanceof Error ? e.message : String(e)}`),
    );
  };
  const stdin = process.stdin;
  const rl = createInterface({ input: stdin, terminal: false });
  const detach = (why: "interrupt" | "eof"): void => {
    if (why === "interrupt") interrupted = true;
    detached = true;
    client.close();
  };
  rl.on("line", sendLine);
  rl.on("close", () => {
    if (stdin.isTTY === true && !interrupted) detach("eof");
  });
  const onSigint = (): void => detach("interrupt");
  process.once("SIGINT", onSigint);
  let state = "";
  try {
    const res = await client.request(
      "attach.open",
      { thread_id: threadId },
      {
        onEvent: (m, p) => {
          if (m === "attach.output" && typeof p["text"] === "string") lines.push(p["text"]);
          else if (m === "attach.state") {
            state = String(p["state"]);
            if (ctx.json) ctx.out(JSON.stringify({ thread_id: threadId, state }));
            else ctx.out(`-- attached to ${threadId} (${state}); type a line to advise it, Ctrl-C to detach --`);
          }
        },
      },
    );
    state = String((res as { state?: unknown } | null)?.state ?? state);
  } catch (e) {
    // Our own detach closes the socket; anything else is the server's answer (E_STATE, E_NOT_FOUND, ...).
    if (!(e instanceof PpError) || e.code !== "E_UNAVAILABLE" || !detached) throw e;
  } finally {
    lines.flush();
    process.off("SIGINT", onSigint);
    rl.close();
  }
  if (interrupted) return { data: { thread_id: threadId, state, detached: true }, lines: [], exit: EXIT.interrupted };
  const ended = state !== "" && ["done", "failed", "cancelled", "closed"].includes(state);
  return {
    data: { thread_id: threadId, state, detached: !ended },
    lines: [ended ? `-- ${threadId} is ${state}; detached --` : `-- detached from ${threadId} --`],
  };
}

async function run(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const p = parseFlags(argv, {});
  const [arg, ...extra] = p.positionals;
  if (arg === undefined || extra.length > 0) throw usage("pp attach takes one thread id");
  const threadId = threadIdOf(arg);
  return withClient(ctx, (client) => attach(ctx, client, threadId));
}

export const attachCmd: Command = {
  name: "attach",
  summary: "watch a thread live; typed lines advise it",
  usage: ["attach <thread>"],
  run,
};

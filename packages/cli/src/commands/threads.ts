// `pp threads` (04 §5, ro): the project's threads, newest first. Default: every thread that is not `closed`. Falls
// back to `project.db` read-only when projectd is not running.

import { threadsListReadOnly } from "@pp/projectd";
import { THREAD_STATES, type ThreadsListResult, type ThreadView } from "@pp/protocol";
import { parseFlags, usage } from "../args.ts";
import type { Ctx, Result } from "../context.ts";
import { ago, table } from "../output.ts";
import { readOnlyView } from "../session.ts";
import type { Command } from "./command.ts";

const LIMIT = 1000;

export const stateText = (t: ThreadView): string =>
  t.state_cause === undefined ? t.state : `${t.state}(${t.state_cause})`;

export function formatThreads(threads: readonly ThreadView[], nowMs: number): string[] {
  if (threads.length === 0) return ["no threads"];
  return table(
    ["ID", "STATE", "TYPE", "COST", "SINCE", "TITLE"],
    threads.map((t) => [
      `t${t.seq}`,
      stateText(t),
      t.type,
      `$${t.cost_usd.toFixed(2)}`,
      ago(t.state_since, nowMs),
      t.title,
    ]),
  );
}

async function run(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const p = parseFlags(argv, { bool: ["--all"], value: ["--state"] });
  if (p.positionals.length > 0) throw usage("pp threads takes no arguments");
  const asked = (p.values.get("--state") ?? []).flatMap((s) => s.split(",")).filter((s) => s !== "");
  for (const s of asked) {
    if (!(THREAD_STATES as readonly string[]).includes(s)) {
      throw usage(`unknown thread state ${JSON.stringify(s)} (${THREAD_STATES.join(", ")})`);
    }
  }
  const states =
    asked.length > 0 ? asked : p.bools.has("--all") ? undefined : THREAD_STATES.filter((s) => s !== "closed");
  const params = { ...(states === undefined ? {} : { states: states as ThreadView["state"][] }), limit: LIMIT };
  const { value } = await readOnlyView<ThreadsListResult>(
    ctx,
    (client) => client.call("threads.list", params),
    (project) => threadsListReadOnly(project.paths.projectDb, params) ?? { threads: [] },
  );
  return { data: value, lines: formatThreads(value.threads, Date.now()) };
}

export const threads: Command = {
  name: "threads",
  summary: "list threads (never starts projectd)",
  usage: ["threads [--state <s>...] [--all]"],
  readOnly: true,
  run,
};

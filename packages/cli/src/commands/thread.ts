// `pp thread show|cancel|close|restart <t>` (04 §5). `show` reads; the others are the operator's T24, T27 and T26
// (D195) and start projectd on demand like every writer.

import type { ThreadGetResult, ThreadLifecycleResult } from "@pp/protocol";
import { parseFlags, usage } from "../args.ts";
import type { Ctx, Result } from "../context.ts";
import { ago } from "../output.ts";
import { withClient } from "../session.ts";
import type { Command } from "./command.ts";
import { threadRef } from "./refs.ts";
import { stateText } from "./threads.ts";

const SUBS = ["show", "cancel", "close", "restart"] as const;
type Sub = (typeof SUBS)[number];

export function formatThread(r: ThreadGetResult, nowMs: number): string[] {
  const t = r.thread;
  const w = r.workspace;
  const lines = [
    `t${t.seq}  ${stateText(t)}  ${t.type}  ${JSON.stringify(t.title)}`,
    `since        ${ago(t.state_since, nowMs)}`,
    `cost         $${t.cost_usd.toFixed(2)}`,
    `active       ${Math.round(t.active_ms / 60_000)} min of ${Math.round(t.deadline_ms / 60_000)} min (extensions ${t.extensions}, cap raises ${t.cap_raises})`,
    `restarts     ${t.restarts_used}`,
    `workspace    ${w.kind} ${w.status}${w.branch === undefined ? "" : ` ${w.branch}`}`,
  ];
  if (w.head_sha !== undefined) lines.push(`head         ${w.head_sha}`);
  if (w.snapshot_sha !== undefined) lines.push(`snapshot     ${w.snapshot_sha}`);
  if (w.pushed_sha !== undefined) lines.push(`pushed       ${w.pushed_sha}`);
  if (w.snapshot_skipped !== undefined) {
    lines.push(`warning      snapshot skipped: ${w.snapshot_skipped.files} uncommitted files not included`);
  }
  if (r.obligations.length > 0) {
    lines.push("open:");
    for (const o of r.obligations) {
      lines.push(`  ${o.kind} ${o.id} ${o.status}${o.question === undefined ? "" : `: ${o.question}`}`);
    }
  }
  if (r.reports.length > 0) {
    lines.push("reports:");
    for (const rep of r.reports) lines.push(`  ${rep.kind} ${ago(rep.created_at, nowMs)}: ${rep.summary}`);
  }
  return lines;
}

const DONE: Record<Exclude<Sub, "show">, string> = { cancel: "cancelled", close: "closed", restart: "restarted" };

async function run(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const p = parseFlags(argv, { bool: ["--delete-branch"] });
  const [sub, ref, ...rest] = p.positionals;
  if (sub === undefined || !(SUBS as readonly string[]).includes(sub) || rest.length > 0) {
    throw usage("usage: pp thread show <t> | cancel <t> | close <t> [--delete-branch] | restart <t>");
  }
  const verb = sub as Sub;
  const deleteBranch = p.bools.has("--delete-branch");
  if (deleteBranch && verb !== "close") throw usage("--delete-branch belongs to pp thread close");
  const thread_id = threadRef(ref, `pp thread ${verb}`);
  return withClient(ctx, async (client): Promise<Result> => {
    if (verb === "show") {
      const r = await client.call("thread.get", { thread_id });
      return { data: r, lines: formatThread(r, Date.now()) };
    }
    let out: ThreadLifecycleResult;
    if (verb === "cancel") out = await client.call("thread.cancel", { thread_id });
    else if (verb === "restart") out = await client.call("thread.restart", { thread_id });
    else out = await client.call("thread.close", { thread_id, ...(deleteBranch ? { delete_branch: true } : {}) });
    const branch =
      verb !== "close" || out.branch === undefined ? "" : `; branch ${out.branch} ${deleteBranch ? "deleted" : "kept"}`;
    return { data: out, lines: [`${thread_id} ${DONE[verb]}${branch}`] };
  });
}

export const thread: Command = {
  name: "thread",
  summary: "show, cancel, close or restart one thread",
  usage: ["thread show <t>", "thread cancel <t>", "thread close <t> [--delete-branch]", "thread restart <t>"],
  run,
};

// `pp logs [-f] [--level <l>] [--thread <t>] [--run <r>] [--since <dur>] [--child <run>]` (04 §5, ro; 04 §7.2).
// projectd's log records, or one child's stderr with `--child`. With a running projectd the socket streams them
// (`logs.tail`, so a forwarded socket works, D23); without one `pp` reads the same files itself. A stream: human lines,
// or one JSON object per line under `--json` (the log record as projectd wrote it).

import { streamLogs } from "@pp/projectd";
import { LOG_LEVELS, type LogsTailParams } from "@pp/protocol";
import { lastValue, parseDuration, parseFlags, usage } from "../args.ts";
import type { Ctx, Result } from "../context.ts";
import { withRunningClient } from "../session.ts";
import type { Command } from "./command.ts";
import { threadRef } from "./refs.ts";

const two = (n: number): string => String(n).padStart(2, "0");

export function formatRecord(r: Record<string, unknown>): string {
  if (typeof r["line"] === "string") return r["line"];
  const d = new Date(Number(r["ts"]));
  const at = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
  const ids = ["thread_id", "run_id", "dispatch_id", "op_id"]
    .filter((k) => typeof r[k] === "string")
    .map((k) => `${k}=${String(r[k])}`);
  const attrs = r["attrs"] === undefined ? [] : [JSON.stringify(r["attrs"])];
  const err = r["err"] === undefined ? [] : [`err=${JSON.stringify(r["err"])}`];
  return [
    at,
    String(r["level"]).toUpperCase().padEnd(5),
    String(r["component"]),
    String(r["msg"]),
    ...ids,
    ...attrs,
    ...err,
  ].join(" ");
}

async function run(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const p = parseFlags(argv, {
    bool: ["-f", "--follow"],
    value: ["--level", "--thread", "--run", "--since", "--child"],
  });
  if (p.positionals.length > 0) throw usage("pp logs takes no arguments");
  const level = lastValue(p, "--level");
  if (level !== undefined && !(LOG_LEVELS as readonly string[]).includes(level)) {
    throw usage(`--level takes ${LOG_LEVELS.join(", ")}`);
  }
  const thread = lastValue(p, "--thread");
  const runId = lastValue(p, "--run");
  const since = lastValue(p, "--since");
  const child = lastValue(p, "--child");
  if (child !== undefined && !/^[A-Za-z0-9_-]{1,64}$/u.test(child)) throw usage("--child takes a run id");
  const params: LogsTailParams = {
    follow: p.bools.has("-f") || p.bools.has("--follow"),
    ...(level === undefined ? {} : { level: level as LogsTailParams["level"] & string }),
    ...(since === undefined ? {} : { since: Date.now() - parseDuration(since) }),
    ...(child === undefined ? {} : { child }),
    ...(thread === undefined && runId === undefined
      ? {}
      : {
          filter: {
            ...(thread === undefined ? {} : { thread_id: threadRef(thread, "--thread") }),
            ...(runId === undefined ? {} : { run_id: runId }),
          },
        }),
  };
  const print = (m: string, payload: Record<string, unknown>): void => {
    if (m !== "log") return;
    // `req` tags the frame with its request (04 §3); it is not part of the record.
    const record = Object.fromEntries(Object.entries(payload).filter(([k]) => k !== "req"));
    ctx.out(ctx.json ? JSON.stringify(record) : formatRecord(record));
  };
  const records = await withRunningClient(ctx, async (client, project) => {
    if (client !== undefined) {
      const r = await client.call("logs.tail", params, {
        onEvent: (m, payload) => print(m, payload),
      });
      return r.records;
    }
    // Not running: the files are the same ones projectd would read. Ctrl-C ends a follow.
    const ac = new AbortController();
    const stop = (): void => ac.abort();
    process.once("SIGINT", stop);
    try {
      return (await streamLogs(project.paths, params, print, ac.signal)).records;
    } finally {
      process.off("SIGINT", stop);
    }
  });
  return { data: { records }, lines: [], streamed: true };
}

export const logs: Command = {
  name: "logs",
  summary: "projectd's log, or a child's stderr (never starts projectd)",
  usage: ["logs [-f] [--level <l>] [--thread <t>] [--run <r>] [--since <dur>] [--child <run>]"],
  readOnly: true,
  run,
};

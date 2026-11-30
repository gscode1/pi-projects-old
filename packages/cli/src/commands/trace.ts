// `pp trace export [--run <r> | --thread <t> | --since <dur>] [--format jsonl] [-o file]` (04 §5, ro; §8.3). JSON lines,
// ordered by `(time_unix_nano, seq)`: to stdout, or to the file with `-o`. With a running projectd the socket streams
// them (`trace.export`); without one `pp` builds the same stream from `project.db` opened read-only.

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { traceExportReadOnly } from "@pp/projectd";
import { CliError, EXIT, lastValue, parseDuration, parseFlags, usage } from "../args.ts";
import type { Ctx, Result } from "../context.ts";
import { withRunningClient } from "../session.ts";
import type { Command } from "./command.ts";
import { threadRef } from "./refs.ts";

const USAGE = "usage: pp trace export [--run <r> | --thread <t> | --since <dur>] [--format jsonl] [-o <file>]";

async function exportTrace(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const p = parseFlags(argv, { value: ["--run", "--thread", "--since", "--format", "-o"] });
  if (p.positionals.length > 0) throw usage(USAGE);
  const format = lastValue(p, "--format") ?? "jsonl";
  if (format !== "jsonl") throw usage("--format takes jsonl");
  const run = lastValue(p, "--run");
  const thread = lastValue(p, "--thread");
  const since = lastValue(p, "--since");
  if ([run, thread, since].filter((v) => v !== undefined).length > 1) {
    throw usage("--run, --thread and --since are alternatives");
  }
  const params = {
    ...(run === undefined ? {} : { run_id: run }),
    ...(thread === undefined ? {} : { thread_id: threadRef(thread, "--thread") }),
    ...(since === undefined ? {} : { since: Date.now() - parseDuration(since) }),
  };
  const outFile = lastValue(p, "-o");
  const lines: string[] = [];
  const emit = (record: unknown): void => {
    const line = JSON.stringify(record);
    if (outFile === undefined) ctx.out(line);
    else lines.push(line);
  };
  const count = await withRunningClient(ctx, async (client, project) => {
    if (client !== undefined) {
      const r = await client.call("trace.export", params, {
        onEvent: (m, payload) => {
          if (m === "trace") emit(payload["record"]);
        },
      });
      return r.records;
    }
    const records = traceExportReadOnly(project.paths.projectDb, project.paths.logs, params);
    if (records === undefined) {
      throw new CliError(EXIT.notFound, "E_NOT_FOUND", `no store for ${project.id}; nothing to export`);
    }
    for (const r of records) emit(r);
    return records.length;
  });
  if (outFile === undefined) return { data: { records: count }, lines: [], streamed: true };
  const path = resolve(ctx.cwd, outFile);
  writeFileSync(path, lines.map((l) => `${l}\n`).join(""), { mode: 0o600 });
  return { data: { records: count, path }, lines: [`${count} records written to ${path}`] };
}

async function run(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const [sub, ...rest] = argv;
  if (sub !== "export") throw usage(USAGE);
  return exportTrace(ctx, rest);
}

export const trace: Command = {
  name: "trace",
  summary: "export the run trace as JSON lines (never starts projectd)",
  usage: ["trace export [--run <r> | --thread <t> | --since <dur>] [-o <file>]"],
  readOnly: true,
  run,
};

// `pp daemon start|stop|status` (04 §5): run or stop this project's projectd. `start` starts it even under
// `--no-start` (that flag is for commands that would start it as a side effect); `stop` and `status` never do.

import { readNewestBoot } from "@pp/projectd";
import { CliError, EXIT, parseFlags, usage } from "../args.ts";
import type { Ctx, Result } from "../context.ts";
import { connectIfRunning, connectOrStart, START_BUDGET_MS } from "../daemon.ts";
import { projectOf } from "../session.ts";
import type { Command } from "./command.ts";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function run(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const p = parseFlags(argv, {});
  const [sub, ...rest] = p.positionals;
  if (rest.length > 0 || (sub !== "start" && sub !== "stop" && sub !== "status")) {
    throw usage("usage: pp daemon start | stop | status");
  }
  const project = projectOf(ctx);
  if (sub === "start") {
    (await connectOrStart({ ...ctx, noStart: false }, project)).close();
    return { data: { running: true }, lines: [`projectd running for ${project.id}`] };
  }
  const client = await connectIfRunning(ctx, project);
  if (sub === "status") {
    client?.close();
    const running = client !== undefined;
    return { data: { running }, lines: [`projectd ${running ? "running" : "not running"} for ${project.id}`] };
  }
  if (client === undefined) return { data: { stopped: false }, lines: [`projectd not running for ${project.id}`] };
  // The boot row names the pid; the instance lock is released last (04 §7.4), so a gone pid is a finished stop.
  const boot = readNewestBoot(project.paths.projectDb);
  try {
    await client.call("daemon.stop", {}, { timeoutMs: START_BUDGET_MS });
    await client.closed;
  } finally {
    client.close();
  }
  const deadline = Date.now() + START_BUDGET_MS;
  while (boot !== undefined && boot.endedAt === null && alive(boot.pid)) {
    if (Date.now() > deadline) {
      throw new CliError(EXIT.timeout, "E_TIMEOUT", `projectd (pid ${boot.pid}) did not exit within 10 s`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return { data: { stopped: true }, lines: [`projectd stopped for ${project.id}`] };
}

export const daemon: Command = {
  name: "daemon",
  summary: "run or stop this project's projectd",
  usage: ["daemon start | stop | status"],
  run,
};

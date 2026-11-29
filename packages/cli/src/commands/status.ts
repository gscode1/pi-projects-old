// `pp status` (04 §5, read-only) and `pp daemon start|stop|status`. `status` never starts projectd: when the socket is
// unreachable it reads the same `StatusView` from `project.db` opened read-only and says projectd is not running.

import type { StatusView } from "@pp/protocol";
import { readNewestBoot, readStatusReadOnly } from "@pp/projectd";
import { CliError, EXIT, parseFlags, usage } from "../args.ts";
import type { Ctx, Result } from "../context.ts";
import { connectIfRunning, connectOrStart, START_BUDGET_MS } from "../daemon.ts";
import { type ResolvedProject, resolveProject } from "../project.ts";

export function formatStatus(s: StatusView, running: boolean): string[] {
  const threads = Object.entries(s.threads)
    .filter(([, n]) => (n ?? 0) > 0)
    .map(([state, n]) => `${state}=${String(n)}`);
  const flags = [
    s.mode.coord_mode,
    ...(s.mode.capped ? ["capped"] : []),
    ...(s.mode.safe ? ["safe"] : []),
    ...(s.mode.fault_class !== undefined ? [`fault: ${s.mode.fault_class}`] : []),
  ];
  const lines = [
    `project      ${s.project_id}`,
    `projectd     ${running ? "running" : "not running"}`,
    `coordinator  ${s.coordinator}`,
    `mode         ${flags.join(", ")}`,
    `threads      ${threads.length === 0 ? "none" : threads.join(" ")}`,
    `open cards   ${s.open_cards}`,
    `unseen       ${s.unseen}`,
    `cost 24h     $${s.cost_24h_usd.toFixed(2)} (reserve $${s.reserve_24h_usd.toFixed(2)})`,
  ];
  if (s.push_failing) lines.push("push         failing");
  if (s.uncertain_ops > 0) lines.push(`uncertain    ${s.uncertain_ops} operation(s); see pp doctor`);
  if (s.unkillable_runs > 0) lines.push(`unkillable   ${s.unkillable_runs} run(s)`);
  return lines;
}

async function snapshot(ctx: Ctx, p: ResolvedProject): Promise<{ status: StatusView; running: boolean }> {
  const client = await connectIfRunning(ctx, p);
  if (client !== undefined) {
    try {
      return { status: await client.call("status", {}), running: true };
    } finally {
      client.close();
    }
  }
  const status = readStatusReadOnly(p.paths.projectDb, p.id);
  if (status !== undefined) return { status, running: false };
  // Registered, but projectd never ran: the defaults `status` reports before the first start.
  return {
    running: false,
    status: {
      project_id: p.id,
      mode: { coord_mode: "normal", capped: false, safe: false },
      coordinator: "down",
      threads: {},
      open_cards: 0,
      unseen: 0,
      cost_24h_usd: 0,
      reserve_24h_usd: 0,
      push_failing: false,
      uncertain_ops: 0,
      unkillable_runs: 0,
    },
  };
}

export async function status(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const p = parseFlags(argv, { bool: ["--unseen"] });
  if (p.positionals.length > 0) throw usage("pp status takes no arguments");
  const project = resolveProject(ctx.env, ctx.cwd, ctx.project);
  const snap = await snapshot(ctx, project);
  if (p.bools.has("--unseen")) return { data: { unseen: snap.status.unseen }, lines: [String(snap.status.unseen)] };
  return { data: { ...snap.status, running: snap.running }, lines: formatStatus(snap.status, snap.running) };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function daemon(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const p = parseFlags(argv, {});
  const [sub, ...rest] = p.positionals;
  if (rest.length > 0 || (sub !== "start" && sub !== "stop" && sub !== "status")) {
    throw usage("usage: pp daemon start | stop | status");
  }
  const project = resolveProject(ctx.env, ctx.cwd, ctx.project);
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

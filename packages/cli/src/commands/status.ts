// `pp status` (04 §5, read-only) and `pp daemon start|stop|status`. `status` never starts projectd: when the socket is
// unreachable it reads the same `StatusView` from `project.db` opened read-only and says projectd is not running.

import type { StatusView } from "@pp/protocol";
import { globalConfigFile, loadConfig, PI_CATALOG_PRICES, readStatusReadOnly, settingsReadOnly } from "@pp/projectd";
import { parseFlags, usage } from "../args.ts";
import type { Ctx, Result } from "../context.ts";
import { projectOf, readOnlyView } from "../session.ts";
import type { Command } from "./command.ts";

export function formatStatus(s: StatusView, running: boolean, noCap = false): string[] {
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
  // D275: shown only while no project cap exists in either dimension.
  if (noCap) lines.push("cap          none (no spending limit; see pp doctor)");
  if (s.push_failing) lines.push("push         failing");
  if (s.uncertain_ops > 0) lines.push(`uncertain    ${s.uncertain_ops} operation(s); see pp doctor`);
  if (s.instructions_unconfirmed !== undefined) {
    lines.push(
      `instructions unconfirmed change ${s.instructions_unconfirmed.slice(0, 12)}; run pp instructions show, then confirm`,
    );
  }
  for (const r of s.open_requests ?? []) {
    lines.push(`request      "${r.said}"${r.blocked_card === undefined ? "" : ` (blocked on card ${r.blocked_card})`}`);
    for (const i of r.items)
      lines.push(`  ${i.n}. [${i.state}] ${i.text}${i.note === undefined ? "" : ` (${i.note})`}`);
  }
  if (s.unkillable_runs > 0) lines.push(`unkillable   ${s.unkillable_runs} run(s)`);
  return lines;
}

/** Registered, but projectd never ran: the defaults `status` reports before the first start. */
const NEVER_STARTED = (id: string): StatusView => ({
  project_id: id,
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
});

/** True when the effective config has no project cap in dollars or tokens (D275); false when it cannot be loaded. */
function hasNoCap(ctx: Ctx): boolean {
  const project = projectOf(ctx);
  try {
    const c = loadConfig({
      globalFile: globalConfigFile(ctx.env),
      projectFile: project.paths.configToml,
      settings: settingsReadOnly(project.paths.projectDb),
      env: ctx.env,
      prices: PI_CATALOG_PRICES,
    });
    return typeof c.get("cost.project_cap") !== "number" && typeof c.get("cost.project_token_cap") !== "number";
  } catch {
    return false;
  }
}

async function run(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const p = parseFlags(argv, { bool: ["--unseen"] });
  if (p.positionals.length > 0) throw usage("pp status takes no arguments");
  const { value: status, running } = await readOnlyView(
    ctx,
    (client) => client.call("status", {}),
    (project) =>
      readStatusReadOnly(project.paths.projectDb, project.id, undefined, project.paths.instructions) ??
      NEVER_STARTED(project.id),
  );
  if (p.bools.has("--unseen")) return { data: { unseen: status.unseen }, lines: [String(status.unseen)] };
  const noCap = hasNoCap(ctx);
  return { data: { ...status, running, cap: noCap ? "none" : "set" }, lines: formatStatus(status, running, noCap) };
}

export const status: Command = {
  name: "status",
  summary: "project and coordinator state (never starts projectd)",
  usage: ["status [--unseen]"],
  readOnly: true,
  run,
};

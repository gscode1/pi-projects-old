// `pp stats [--since <dur>] [--until <ts>]` (04 §5 (ro), R-E12, 06 §3.1): the code metrics of the catalogue over a
// window of the project store, as text or `--json`. Read-only: it opens `project.db` itself and never starts projectd.

import { type RoleRates, readStatsReadOnly, type StatsView } from "@pp/projectd";
import { CliError, EXIT, lastValue, parseFlags, usage } from "../args.ts";
import type { Ctx, Result } from "../context.ts";
import { projectOf } from "../session.ts";
import type { Command } from "./command.ts";

const DEFAULT_SINCE_MS = 7 * 24 * 3_600_000;

const UNITS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** `7d`, `36h`, `30m`, `10s`, `500ms` → ms. */
export function parseWindow(text: string): number {
  const m = /^(\d+)(ms|s|m|h|d)$/.exec(text);
  if (m === null) throw usage(`invalid duration ${JSON.stringify(text)} (e.g. 24h, 7d)`);
  return Number(m[1]) * UNITS[m[2] as keyof typeof UNITS];
}

/** `--until`: an ISO date or timestamp, or epoch milliseconds. */
export function parseUntil(text: string): number {
  const t = /^\d{10,}$/.test(text) ? Number(text) : Date.parse(text);
  if (!Number.isFinite(t)) throw usage(`invalid --until ${JSON.stringify(text)} (an ISO date or epoch milliseconds)`);
  return t;
}

const pct = (r: { n: number; of: number; pct: number | null }): string =>
  r.pct === null ? "n/a (none)" : `${r.pct} % (${r.n} of ${r.of})`;
const val = (x: number | null, unit = ""): string => (x === null ? "n/a" : `${x}${unit}`);

function roleLine(role: string, r: RoleRates): string {
  return (
    `  ${role.padEnd(11)} ${String(r.runs).padStart(4)} runs: nudge ${val(r.nudged_per_100)}, ` +
    `re-prompt ${val(r.reprompted_per_100)}, failed after ${val(r.failed_after_reprompt_per_100)} (per 100 runs)`
  );
}

export function formatStats(s: StatsView): string[] {
  const rungs = Object.entries(s["M-G3b"].rungs).map(([r, n]) => `${r}=${n}`);
  return [
    `window       ${new Date(s.window.since).toISOString()} .. ${new Date(s.window.until).toISOString()}`,
    `runs         ${s.runs.coordinator} coordinator, ${s.runs.thread} thread`,
    `M-G4a        ${pct(s["M-G4a"])}  operator messages answered`,
    `M-G4a1       ${pct(s["M-G4a1"])}  answered on the first attempt`,
    `M-G4b        p50 ${val(s["M-G4b"].p50_ms, " ms")}, p95 ${val(s["M-G4b"].p95_ms, " ms")} (${s["M-G4b"].n} messages)`,
    `M-G4c        ${s["M-G4c"].duplicate_cards} duplicate card(s)`,
    `M-G4d        ${pct(s["M-G4d"])}  decision answers acted on`,
    `M-G3a        ${pct(s["M-G3a"])}  faults and modes with an operator-visible post`,
    `M-G3b        rungs ${rungs.length === 0 ? "none" : rungs.join(" ")}; stalls/run ${val(s["M-G3b"].stalls_per_run)}; restarts ${s["M-G3b"].restarts}, exhausted ${s["M-G3b"].restarts_exhausted}`,
    "M-RC1",
    roleLine("coordinator", s["M-RC1"].coordinator),
    roleLine("thread", s["M-RC1"].thread),
    `M-DEAD       ${s["M-DEAD"].dead} dead event(s), ${val(s["M-DEAD"].per_100_runs)} per 100 runs`,
    `M-RC2        ${s["M-RC2"].terminal_reject} terminal reject, ${s["M-RC2"].e_stale_run} E_STALE_RUN, ${s["M-RC2"].e_not_delivered} E_NOT_DELIVERED, ${s["M-RC2"].e_needs_reply} E_NEEDS_REPLY (${val(s["M-RC2"].per_100_runs)} per 100 runs)`,
    `M-COST       $${s["M-COST"].usd.toFixed(2)}, ${s["M-COST"].input_tokens} in / ${s["M-COST"].output_tokens} out tokens, ${s["M-COST"].cap_hits} cap hit(s)`,
    `M-TURN       ${val(s["M-TURN"].thread_turns_per_run)} turns per thread run, done in p50 ${val(s["M-TURN"].thread_done_wall_ms_p50, " ms")}`,
  ];
}

async function run(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const p = parseFlags(argv, { value: ["--since", "--until"] });
  if (p.positionals.length > 0) throw usage("usage: pp stats [--since <dur>] [--until <ts>]");
  const project = projectOf(ctx);
  const sinceText = lastValue(p, "--since");
  const untilText = lastValue(p, "--until");
  const until = untilText === undefined ? Date.now() : parseUntil(untilText);
  const since = until - (sinceText === undefined ? DEFAULT_SINCE_MS : parseWindow(sinceText));
  const stats = readStatsReadOnly(project.paths.projectDb, since, until);
  if (stats === undefined) {
    throw new CliError(EXIT.notFound, "E_NOT_FOUND", `${project.id} has no store yet: projectd has never run`);
  }
  return { data: stats, lines: formatStats(stats) };
}

export const stats: Command = {
  name: "stats",
  summary: "metrics of the catalogue (06 §3.1) over a window",
  usage: ["stats [--since <dur>] [--until <ts>]"],
  readOnly: true,
  run,
};

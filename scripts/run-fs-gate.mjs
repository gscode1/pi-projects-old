// `pnpm test:fs`, the fault-suite gate (M5-6, 06 §2.2, D77): runs every FS case that gates M5 with each case at 10
// trials (`PP_FS_TRIALS=10` for the T2 cases that drive a real daemon; the T1 and in-process cases run 10 in every
// tier) and fails on any miss. "10/10" is checked from vitest's JSON report, not trusted from the exit code: every
// required id must have at least 10 passing trials in the report and nothing may fail or be skipped, so a renamed,
// filtered-out or deleted case turns the gate red instead of silently shrinking it. M-INV runs after every T2 test
// through the T2 project's setup file (06 §3).
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Gates M5 (06 §2.2): FS-8, FS-12 and FS-18 gate M8 (M8-4: degraded mode and project faults; M8-2: the cost cap), FS-13 and FS-14 are M3 acceptance, FS-17 gates M6-1 (concurrent `pp` start). */
export const REQUIRED = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 15, 16, 17, 18, 19];
export const TRIALS = 10;

const idPattern = (id) => new RegExp(`\\bFS-${id}\\b`);

/** Pure so a unit test can feed it a report: returns the problems, empty when the gate holds. */
export function judge(report, required = REQUIRED, trials = TRIALS) {
  const problems = [];
  const results = (report.testResults ?? []).flatMap((f) => f.assertionResults ?? []);
  for (const id of required) {
    const mine = results.filter((r) => idPattern(id).test(r.fullName ?? r.title ?? ""));
    const passed = mine.filter((r) => r.status === "passed").length;
    const bad = mine.filter((r) => r.status !== "passed");
    if (passed < trials) problems.push(`FS-${id}: ${passed} passing trials, ${trials} required`);
    for (const r of bad) problems.push(`FS-${id}: ${r.status}: ${r.fullName}`);
  }
  return problems;
}

function main() {
  const dir = mkdtempSync(join(tmpdir(), "pp-fs-gate-"));
  const out = join(dir, "report.json");
  try {
    const only = `\\bFS-(${REQUIRED.join("|")})\\b`;
    const res = spawnSync(
      "pnpm",
      [
        "exec",
        "vitest",
        "run",
        "--project",
        "t1",
        "--project",
        "t2",
        "-t",
        only,
        "--reporter=default",
        "--reporter=json",
        `--outputFile.json=${out}`,
        ...process.argv.slice(2),
      ],
      { stdio: "inherit", env: { ...process.env, PP_FS_TRIALS: String(TRIALS) } },
    );
    let report;
    try {
      report = JSON.parse(readFileSync(out, "utf8"));
    } catch {
      console.error("fault suite gate: vitest wrote no report");
      process.exit(res.status || 1);
    }
    const problems = judge(report);
    for (const p of problems) console.error(`fault suite gate: ${p}`);
    if (res.status !== 0 || problems.length > 0) process.exit(res.status || 1);
    console.log(`fault suite gate: FS-${REQUIRED.join(", FS-")} each passed ${TRIALS}/${TRIALS}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main();

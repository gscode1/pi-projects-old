// The scenario runner as a vitest-evals harness (06 §6): `describeEval` binds it to a suite, each `run(repeat)` is one
// trial, and `ExpectJudge` scores the trial 1 when every `expect` predicate, every pp-faux `expect(...)` step and the
// harness itself held, else 0 with the failures as its rationale. The transcript the reporter shows is the operator's
// turns and the coordinator's posts; the trace stays an artefact (store + trace are the grading input, not the text).

import { createHarness, createJudge, type Harness, type JudgeContext } from "vitest-evals";
import type { Scenario } from "./scenario.ts";
import { testModule } from "./sentinel.ts";
import { failureLines, runTrial } from "./trial.ts";

testModule("__pp_test_sentinel__ evals/harness");

/** The JSON-safe output a trial hands to judges and the reporter. */
export type TrialOutput = {
  scenario: string;
  repeat: number;
  pass: boolean;
  failures: string[];
  replies: string[];
  grades: { predicate: string; pass: boolean; detail: string }[];
  trace_records: number;
  wall_ms: number;
  dir: string;
};

/** Input of one `run(...)`: the repeat index, so trials of one scenario stay apart in the report (06 §4.4 seeds). */
export type TrialInput = { repeat: number };

/**
 * `projectdBin` and `trialDir` are called inside the running test: the bundle path is a vitest `inject` value, and
 * the trial dir's lifetime (kept when the trial fails) is the test's.
 */
export function scenarioHarness(
  s: Scenario,
  o: { projectdBin: () => string; trialDir: (repeat: number) => string },
): Harness<TrialInput, TrialOutput> {
  return createHarness<TrialInput, TrialOutput>({
    name: `pp-scenario:${s.id}`,
    run: async ({ input, signal }) => {
      const dir = o.trialDir(input.repeat);
      const r = await runTrial(s, {
        projectdBin: o.projectdBin(),
        dir,
        repeat: input.repeat,
        ...(signal === undefined ? {} : { signal }),
      });
      const output: TrialOutput = {
        scenario: r.scenario,
        repeat: r.repeat,
        pass: r.pass,
        failures: failureLines(r),
        replies: r.replies,
        grades: r.grades,
        trace_records: r.trace.length,
        wall_ms: r.wallMs,
        dir: r.dir,
      };
      const said = s.operator.turns.flatMap((t) => ("say" in t && t.say !== undefined ? [t.say] : []));
      return {
        output,
        messages: [
          ...said.map((text) => ({ role: "user" as const, content: text })),
          ...r.replies.map((text) => ({ role: "assistant" as const, content: text })),
        ],
        timings: { totalMs: r.wallMs },
      };
    },
  });
}

/** 1 when the trial passed, else 0; the rationale lists what failed. */
export const ExpectJudge = createJudge<JudgeContext<TrialInput, TrialOutput>>("ExpectJudge", ({ output }) => ({
  score: output.pass ? 1 : 0,
  metadata: { rationale: output.pass ? "all expect predicates held" : output.failures.join("\n") },
}));

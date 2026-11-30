// T2 setup file (vitest `setupFiles`, M5-6): runs M-INV after every test, and a leak-only pass after the file's own
// cleanup (the per-test pass runs before `onTestFinished` callbacks, so a child the test still owns is not yet gone).
import { afterAll, afterEach, beforeEach } from "vitest";
import { checkMInv, describeViolations, stopDaemons } from "./m-inv.ts";
import { createdProjects } from "../src/testing/project.ts";

let mark = 0;

beforeEach(() => {
  mark = createdProjects.length;
});

afterEach(async () => {
  for (const project of createdProjects.slice(mark)) {
    await stopDaemons(project);
    const violations = await checkMInv(project);
    if (violations.length > 0) throw new Error(describeViolations(project, violations));
  }
});

afterAll(async () => {
  for (const project of createdProjects) {
    await stopDaemons(project);
    const violations = await checkMInv(project, { leaksOnly: true });
    if (violations.length > 0) throw new Error(describeViolations(project, violations));
  }
}, 120_000);

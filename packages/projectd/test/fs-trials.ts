// How many times a T2 fault-suite case that drives a real daemon repeats (06 §2.2: each FS case passes 10/10). One in
// `pnpm check`, so the T2 tier keeps its time budget; the required CI job `fault-suite` (`pnpm test:fs`) sets
// `PP_FS_TRIALS=10`. Tests whose trials are cheap (T1 and the in-process T2 ones) run 10 in every tier.

const raw = process.env["PP_FS_TRIALS"];
const parsed = raw === undefined || raw === "" ? 1 : Number.parseInt(raw, 10);
if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`PP_FS_TRIALS must be a positive integer, got ${raw}`);

export const FS_TRIALS = parsed;

/** `1..FS_TRIALS`, for `it.each(trials())`. */
export function trials(): number[] {
  return Array.from({ length: FS_TRIALS }, (_, i) => i + 1);
}

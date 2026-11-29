// Probe result shape (plan §2 harness sketch): {id, os, runs, passes, metrics}.
export type ProbeResult = {
  id: string;
  os: string;
  runs: number;
  passes: number;
  pass: boolean;
  status: "pass" | "fail" | "deferred" | "skipped";
  criterion: string;
  metrics: Record<string, unknown>;
  notes: string[];
};

export type Probe = { id: string; title: string; os?: "linux" | "macos"; run: () => Promise<ProbeResult> };

export const OS = process.platform === "darwin" ? "macos" : process.platform;

export function result(
  id: string,
  criterion: string,
  runs: number,
  passes: number,
  metrics: Record<string, unknown> = {},
  notes: string[] = [],
  need = runs,
): ProbeResult {
  const pass = passes >= need && runs > 0;
  return { id, os: OS, runs, passes, pass, status: pass ? "pass" : "fail", criterion, metrics, notes };
}

export function stats(xs: number[]): { n: number; min: number; p50: number; p95: number; max: number } {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => (s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))]! : Number.NaN);
  return {
    n: s.length,
    min: Math.round(s[0] ?? Number.NaN),
    p50: Math.round(q(0.5)),
    p95: Math.round(q(0.95)),
    max: Math.round(s[s.length - 1] ?? Number.NaN),
  };
}

// Human-output helpers shared by verbs (04 §5 "Output": tables, relative times, no ANSI unless color is on).

/** Left-aligned columns separated by two spaces; the last column is not padded. */
export function table(headers: readonly string[], rows: readonly (readonly string[])[]): string[] {
  const all = [headers, ...rows];
  const widths = headers.map((_, i) => Math.max(...all.map((r) => (r[i] ?? "").length)));
  return all.map((r) =>
    r
      .map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i] ?? 0)))
      .join("  ")
      .trimEnd(),
  );
}

/** `3m ago`, `2h ago`, `just now`; future times read `in 3m`. */
export function ago(thenMs: number, nowMs: number): string {
  const d = nowMs - thenMs;
  const s = Math.round(Math.abs(d) / 1000);
  if (s < 5) return "just now";
  const text =
    s < 90
      ? `${s}s`
      : s < 5400
        ? `${Math.round(s / 60)}m`
        : s < 129_600
          ? `${Math.round(s / 3600)}h`
          : `${Math.round(s / 86_400)}d`;
  return d >= 0 ? `${text} ago` : `in ${text}`;
}

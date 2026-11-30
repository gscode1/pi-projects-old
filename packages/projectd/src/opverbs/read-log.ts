// Reading projectd's log and a child's stderr for `pp logs` (04 §7.2; D197). Both the socket method and the CLI's
// no-daemon fallback use it, so they print the same thing.

import { existsSync, openSync, readFileSync, readSync, closeSync, statSync } from "node:fs";
import { LEVELS, type Level, type LogRecord } from "../log/logger.ts";

export interface LogQuery {
  /** Wall ms: only records at or after it. */
  since?: number;
  level?: Level;
  thread_id?: string;
  run_id?: string;
  /** Without `since`: the last `limit` matches. With it: at most `limit` of the first matches. */
  limit: number;
}

const RANK = new Map(LEVELS.map((l, i) => [l, i]));

export function matchesLog(r: LogRecord, q: LogQuery): boolean {
  if (q.since !== undefined && r.ts < q.since) return false;
  if (q.level !== undefined && (RANK.get(r.level) ?? 0) < (RANK.get(q.level) ?? 0)) return false;
  if (q.thread_id !== undefined && r.thread_id !== q.thread_id) return false;
  if (q.run_id !== undefined && r.run_id !== q.run_id) return false;
  return true;
}

function parseLine(line: string): LogRecord | undefined {
  if (line === "") return undefined;
  try {
    const r = JSON.parse(line) as Partial<LogRecord>;
    return typeof r.ts === "number" && typeof r.level === "string" && typeof r.msg === "string"
      ? (r as LogRecord)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The rotated files oldest first, then the live one (`FileSink`: `<path>.1` is the newest rotated). */
function logFiles(path: string): string[] {
  const files: string[] = [];
  for (let i = 20; i >= 1; i--) if (existsSync(`${path}.${i}`)) files.push(`${path}.${i}`);
  if (existsSync(path)) files.push(path);
  return files;
}

export function readLogRecords(path: string, q: LogQuery): LogRecord[] {
  const out: LogRecord[] = [];
  for (const file of logFiles(path)) {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const r = parseLine(line);
      if (r !== undefined && matchesLog(r, q)) out.push(r);
    }
  }
  return q.since === undefined ? out.slice(-q.limit) : out.slice(0, q.limit);
}

/** Control and bidi-override characters become `?`: a child's stderr is untrusted text bound for a terminal. */
export function plainLine(line: string): string {
  let out = "";
  for (const ch of line) {
    const c = ch.codePointAt(0) ?? 0;
    const bad =
      (c < 0x20 && c !== 0x09) ||
      (c >= 0x7f && c <= 0x9f) ||
      (c >= 0x202a && c <= 0x202e) ||
      (c >= 0x2066 && c <= 0x2069);
    out += bad ? "?" : ch;
  }
  return out;
}

export function readChildLines(path: string, limit: number): string[] {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf8").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.slice(-limit).map(plainLine);
}

/**
 * Appended bytes of `path` after `offset`, split into whole lines; the partial last line is returned as `rest` for the
 * next poll. A file that shrank was rotated: reading starts again at 0.
 */
export function readAppended(
  path: string,
  offset: number,
  carry: string,
): { lines: string[]; offset: number; rest: string } {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return { lines: [], offset, rest: carry };
  }
  if (size < offset) return readAppended(path, 0, "");
  if (size === offset) return { lines: [], offset, rest: carry };
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(size - offset);
    const n = readSync(fd, buf, 0, buf.length, offset);
    const parts = (carry + buf.subarray(0, n).toString("utf8")).split("\n");
    const rest = parts.pop() ?? "";
    return { lines: parts, offset: offset + n, rest };
  } finally {
    closeSync(fd);
  }
}

export const sizeOf = (path: string): number => {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
};

/** Parses appended log lines and keeps the ones the query matches. */
export function recordsOf(lines: readonly string[], q: LogQuery): LogRecord[] {
  const out: LogRecord[] = [];
  for (const l of lines) {
    const r = parseLine(l);
    if (r !== undefined && matchesLog(r, q)) out.push(r);
  }
  return out;
}

// Log sinks (04 §7.2): `logs/projectd.jsonl` rotated by projectd itself at `log.max_bytes` (keep `log.keep`), plus
// stderr when stderr is not a TTY (journald / launchd capture it).

import { appendFileSync, existsSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CrashRing, LogRecord, LogSink } from "./logger.ts";

export class FileSink implements LogSink {
  private readonly path: string;
  private readonly maxBytes: number;
  private readonly keep: number;
  private size: number;

  constructor(path: string, opts: { maxBytes: number; keep: number }) {
    this.path = path;
    this.maxBytes = opts.maxBytes;
    this.keep = opts.keep;
    this.size = existsSync(path) ? statSync(path).size : 0;
  }

  write(rec: LogRecord): void {
    const line = JSON.stringify(rec) + "\n";
    const bytes = Buffer.byteLength(line);
    if (this.size > 0 && this.size + bytes > this.maxBytes) this.rotate();
    appendFileSync(this.path, line, { mode: 0o600 });
    this.size += bytes;
  }

  /** projectd.jsonl → .1 → … → .keep; the oldest falls off. */
  private rotate(): void {
    rmSync(`${this.path}.${this.keep}`, { force: true });
    for (let i = this.keep - 1; i >= 1; i--) {
      if (existsSync(`${this.path}.${i}`)) renameSync(`${this.path}.${i}`, `${this.path}.${i + 1}`);
    }
    renameSync(this.path, `${this.path}.1`);
    this.size = 0;
  }
}

export class StderrSink implements LogSink {
  write(rec: LogRecord): void {
    process.stderr.write(JSON.stringify(rec) + "\n");
  }
}

/** In-memory sink for tests and for the content-rule check. */
export class MemorySink implements LogSink {
  readonly records: LogRecord[] = [];
  write(rec: LogRecord): void {
    this.records.push(rec);
  }
}

/** Writes `logs/crash-<ts>.jsonl` from the ring (04 §7.2). Returns the file path. */
export function writeCrashFile(logsDir: string, ts: number, ring: CrashRing): string {
  const file = join(logsDir, `crash-${ts}.jsonl`);
  writeFileSync(
    file,
    ring
      .records()
      .map((r) => JSON.stringify(r) + "\n")
      .join(""),
    { mode: 0o600 },
  );
  return file;
}

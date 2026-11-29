// The `PP_CLOCK=file:<path>` driver (04 §8.1, D78): test builds only. Both halves live here: `FileClock` is the
// projectd side (one tick per line), `ClockFileWriter` the harness side (lockstep lines, `advance("4h")` = 480 lines).
//
// Line: `{"mono_ms":Δ,"wall_ms":Δ}`. A lockstep line (equal deltas) must not exceed `clock.tick`, so a long jump is a
// harness loop and never looks like a gap (01 §6); a line with unequal deltas simulates a suspend or an NTP step and
// may be any size. projectd writes the number of lines it has ticked to `<path>.ack`, so a harness can wait for them.

import {
  appendFileSync,
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { realClock, type Clock } from "../clock/index.ts";
import type { TickSource } from "../clock/tick.ts";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ clock-file");

export interface ClockLine {
  mono_ms: number;
  wall_ms: number;
}

export class ClockFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClockFileError";
  }
}

export function ackPath(path: string): string {
  return `${path}.ack`;
}

/** Written when projectd's tick loop starts polling the file; the harness's settle window counts from here. */
export function readyPath(path: string): string {
  return `${path}.ready`;
}

/** Validates one line; `tickMs` bounds lockstep lines only. */
export function parseClockLine(text: string, tickMs: number): ClockLine {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ClockFileError(`PP_CLOCK: not JSON: ${JSON.stringify(text.slice(0, 80))}`);
  }
  const r = raw as Partial<ClockLine> | null;
  const ok = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  if (r === null || typeof r !== "object" || !ok(r.mono_ms) || !ok(r.wall_ms)) {
    throw new ClockFileError(`PP_CLOCK: expected {"mono_ms":n,"wall_ms":n}, got ${text.slice(0, 80)}`);
  }
  if (r.mono_ms < 0) throw new ClockFileError("PP_CLOCK: monotonic time never goes back");
  if (r.mono_ms === r.wall_ms && r.mono_ms > tickMs) {
    throw new ClockFileError(`PP_CLOCK: lockstep line of ${r.mono_ms} ms exceeds clock.tick (${tickMs} ms)`);
  }
  return { mono_ms: r.mono_ms, wall_ms: r.wall_ms };
}

/**
 * projectd's clock under `PP_CLOCK=file:`. It starts at the real clock's values and moves only when a line is read.
 * `ticks` polls the file (real timers: the harness, not the clock, decides when time passes) and runs one tick per line.
 * A bad line is a harness bug and throws, which ends projectd (crash handler, exit 70).
 */
export class FileClock implements Clock {
  private mono: number;
  private wall: number;
  private readonly path: string;
  private offset = 0;
  private pending = "";
  private ticked = 0;

  constructor(path: string, start: Clock) {
    this.path = path;
    this.mono = start.monotonicMs();
    this.wall = start.wallMs();
    if (!existsSync(path)) writeFileSync(path, "");
    this.writeAck();
  }

  monotonicMs(): number {
    return this.mono;
  }

  wallMs(): number {
    return this.wall;
  }

  /** The `TickSource` for projectd's tick loop; `pollMs` is how often the file is read. */
  ticks(tickMs: number, pollMs = 10): TickSource {
    return (onTick) => {
      // The loop starts late in boot (after `started`, the coordinator and workspace recovery), and on a loaded
      // machine that takes seconds. The marker lets the harness start its timeout when ticks can actually run.
      writeFileSync(readyPath(this.path), "");
      const timer = setInterval(() => this.drain(tickMs, onTick), pollMs);
      return () => clearInterval(timer);
    };
  }

  /** Reads every complete new line, ticking once per line; returns how many lines it ticked. */
  drain(tickMs: number, onTick: () => void): number {
    const fd = openSync(this.path, "r");
    let text = "";
    try {
      const buf = Buffer.alloc(64 * 1024);
      for (;;) {
        const n = readSync(fd, buf, 0, buf.length, this.offset);
        if (n === 0) break;
        this.offset += n;
        text += buf.toString("utf8", 0, n);
      }
    } finally {
      closeSync(fd);
    }
    this.pending += text;
    let count = 0;
    let nl: number;
    while ((nl = this.pending.indexOf("\n")) >= 0) {
      const line = this.pending.slice(0, nl).trim();
      this.pending = this.pending.slice(nl + 1);
      if (line === "") continue;
      const d = parseClockLine(line, tickMs);
      this.mono += d.mono_ms;
      this.wall += d.wall_ms;
      onTick();
      this.ticked++;
      count++;
    }
    if (count > 0) this.writeAck();
    return count;
  }

  private writeAck(): void {
    const tmp = `${ackPath(this.path)}.tmp`;
    writeFileSync(tmp, String(this.ticked));
    renameSync(tmp, ackPath(this.path));
  }
}

const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

function toMs(d: number | string): number {
  if (typeof d === "number") return d;
  const m = /^(\d+)(ms|s|m|h|d)$/.exec(d);
  const unit = m?.[2] === undefined ? undefined : UNITS[m[2]];
  if (m?.[1] === undefined || unit === undefined) throw new RangeError(`bad duration ${JSON.stringify(d)}`);
  return Number(m[1]) * unit;
}

/** Harness side: appends lines, then waits until projectd's ack has caught up. */
export class ClockFileWriter {
  readonly path: string;
  private readonly tickMs: number;
  private written = 0;

  constructor(path: string, opts: { tickMs?: number } = {}) {
    this.path = path;
    this.tickMs = opts.tickMs ?? 30_000;
    if (!existsSync(path)) writeFileSync(path, "");
  }

  /** Lines written so far (= ticks projectd will run). */
  get lines(): number {
    return this.written;
  }

  /** Lockstep advance: ⌈d / clock.tick⌉ lines, none over `clock.tick` (01 §6: never a gap). */
  advance(d: number | string): void {
    let left = toMs(d);
    const out: string[] = [];
    while (left > 0) {
      const step = Math.min(left, this.tickMs);
      out.push(JSON.stringify({ mono_ms: step, wall_ms: step }));
      left -= step;
    }
    this.append(out);
  }

  /** One tick with unequal deltas: a suspend (`mono` small, `wall` large) or an NTP step (01 §6). */
  jump(monoMs: number, wallMs: number): void {
    this.append([JSON.stringify({ mono_ms: monoMs, wall_ms: wallMs })]);
  }

  /** The tick count projectd has acknowledged. */
  acked(): number {
    const p = ackPath(this.path);
    if (!existsSync(p)) return 0;
    const n = Number.parseInt(readFileSync(p, "utf8"), 10);
    return Number.isSafeInteger(n) ? n : 0;
  }

  /** True once projectd's tick loop is polling the file (it writes the ready marker when it starts). */
  attached(): boolean {
    return existsSync(readyPath(this.path));
  }

  /**
   * Resolves once projectd has ticked every line written so far. `timeoutMs` bounds the ticking only: it starts when
   * projectd's tick loop is attached, not at the write, because boot time is not what is under test. A projectd that
   * never attaches is bounded by `attachTimeoutMs`, then falls through to the ack check (and the test's own timeout).
   */
  async settled(timeoutMs = 10_000, pollMs = 10, attachTimeoutMs = 60_000): Promise<void> {
    const sleep = () => new Promise((r) => setTimeout(r, pollMs));
    const attachBy = realClock.monotonicMs() + attachTimeoutMs;
    while (this.acked() < this.written && !this.attached() && realClock.monotonicMs() < attachBy) await sleep();
    const by = realClock.monotonicMs() + timeoutMs;
    while (this.acked() < this.written) {
      if (realClock.monotonicMs() >= by) {
        throw new Error(
          `PP_CLOCK: projectd acked ${this.acked()} of ${this.written} ticks after ${timeoutMs} ms` +
            (this.attached() ? "" : " (its tick loop never attached)"),
        );
      }
      await sleep();
    }
  }

  private append(lines: string[]): void {
    if (lines.length === 0) return;
    appendFileSync(this.path, `${lines.join("\n")}\n`);
    this.written += lines.length;
  }
}

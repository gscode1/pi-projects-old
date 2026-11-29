// projectd log (04 §7.2): JSON lines with correlation ids, a crash ring of the last 2000 records, and the content
// rule: `info` and above never carry prompt text, tool args, file content or memory values, only ids, sizes, digests
// and codes. The rule is structural: `msg` must be a string literal (an interpolated string does not type-check), and
// an info+ string attribute must be wrapped with `safe()`; a bare string that slips through at runtime is replaced by
// its length.

import type { Clock } from "../clock/index.ts";
import { debugValue } from "./redact.ts";

export type Level = "debug" | "info" | "warn" | "error" | "fatal";
export const LEVELS: readonly Level[] = ["debug", "info", "warn", "error", "fatal"];
const RANK: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40, fatal: 50 };

/** A string known to be content-free (an id, digest, code, enum value or server path). */
export class SafeText {
  readonly value: string;
  constructor(value: string) {
    this.value = value;
  }
  toJSON(): string {
    return this.value;
  }
}

export const safe = (value: string): SafeText => new SafeText(value);

export type SafeAttr = number | boolean | null | SafeText | readonly SafeText[];
export type SafeAttrs = Readonly<Record<string, SafeAttr>>;
/** Debug records may hold raw values; they are truncated and secret-masked. */
export type DebugAttrs = Readonly<Record<string, unknown>>;

export interface Correlation {
  project_id?: string;
  thread_id?: string;
  run_id?: string;
  run_gen?: number;
  dispatch_id?: string;
  event_id?: string;
  op_id?: string;
}

export interface LogRecord extends Correlation {
  ts: number;
  level: Level;
  msg: string;
  component: string;
  pid: number;
  boot_id: string;
  err?: { code?: string; message: string; stack?: string };
  attrs?: Record<string, unknown>;
}

export interface LogSink {
  write(rec: LogRecord): void;
}

/**
 * A literal message type: `Literal<"started">` is fine; `string` and template types with a hole (an interpolated
 * string, `` `x ${string}` ``) are `never`, because only a type without a finite key set admits `{}` as a Record.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
type Literal<M extends string> = {} extends Record<M, 1> ? never : M;

export const CRASH_RING_SIZE = 2000;

/** The last N records of every level, debug included, kept in memory for the crash file (04 §7.2). */
export class CrashRing {
  private readonly buf: LogRecord[] = [];
  private readonly size: number;
  constructor(size = CRASH_RING_SIZE) {
    this.size = size;
  }
  push(rec: LogRecord): void {
    this.buf.push(rec);
    if (this.buf.length > this.size) this.buf.shift();
  }
  records(): readonly LogRecord[] {
    return this.buf;
  }
}

interface LoggerState {
  clock: Clock;
  level: Level;
  sinks: LogSink[];
  ring: CrashRing;
  pid: number;
  bootId: string;
  onFatal: ((rec: LogRecord) => void) | undefined;
}

export interface LoggerOptions {
  clock: Clock;
  level: Level;
  sinks: LogSink[];
  pid: number;
  bootId: string;
  component: string;
  ring?: CrashRing;
  correlation?: Correlation;
  onFatal?: (rec: LogRecord) => void;
}

export class Logger {
  private readonly state: LoggerState;
  private readonly component: string;
  private readonly correlation: Correlation;

  constructor(opts: LoggerOptions);
  constructor(opts: LoggerState, component: string, correlation: Correlation);
  constructor(opts: LoggerOptions | LoggerState, component?: string, correlation?: Correlation) {
    if (component === undefined) {
      const o = opts as LoggerOptions;
      this.state = {
        clock: o.clock,
        level: o.level,
        sinks: o.sinks,
        ring: o.ring ?? new CrashRing(),
        pid: o.pid,
        bootId: o.bootId,
        onFatal: o.onFatal,
      };
      this.component = o.component;
      this.correlation = o.correlation ?? {};
    } else {
      this.state = opts as LoggerState;
      this.component = component;
      this.correlation = correlation ?? {};
    }
  }

  /** A logger for a component or a run; shares sinks, level and crash ring. */
  child(component: string, correlation: Correlation = {}): Logger {
    return new Logger(this.state, component, { ...this.correlation, ...correlation });
  }

  setLevel(level: Level): void {
    this.state.level = level;
  }

  get ring(): CrashRing {
    return this.state.ring;
  }

  debug<M extends string>(msg: Literal<M>, attrs?: DebugAttrs): void {
    this.emit("debug", msg, attrs);
  }
  info<M extends string>(msg: Literal<M>, attrs?: SafeAttrs): void {
    this.emit("info", msg, attrs);
  }
  warn<M extends string>(msg: Literal<M>, attrs?: SafeAttrs, err?: unknown): void {
    this.emit("warn", msg, attrs, err);
  }
  error<M extends string>(msg: Literal<M>, attrs?: SafeAttrs, err?: unknown): void {
    this.emit("error", msg, attrs, err);
  }
  /** Writes the crash file through `onFatal` (04 §7.2); the caller then exits 70. */
  fatal<M extends string>(msg: Literal<M>, attrs?: SafeAttrs, err?: unknown): void {
    this.emit("fatal", msg, attrs, err);
  }

  private emit(level: Level, msg: string, attrs: Readonly<Record<string, unknown>> | undefined, err?: unknown) {
    const rec: LogRecord = {
      ts: this.state.clock.wallMs(),
      level,
      msg,
      component: this.component,
      ...this.correlation,
      pid: this.state.pid,
      boot_id: this.state.bootId,
    };
    if (err !== undefined) rec.err = errorField(err);
    if (attrs !== undefined) rec.attrs = level === "debug" ? debugAttrs(attrs) : contentFreeAttrs(attrs);
    this.state.ring.push(rec);
    if (RANK[level] >= RANK[this.state.level]) {
      for (const s of this.state.sinks) s.write(rec);
    }
    if (level === "fatal") this.state.onFatal?.(rec);
  }
}

function contentFreeAttrs(attrs: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(attrs)) out[k] = contentFree(v);
  return out;
}

function contentFree(v: unknown): unknown {
  if (v === null || typeof v === "number" || typeof v === "boolean") return v;
  if (v instanceof SafeText) return v.value;
  if (Array.isArray(v)) return v.map(contentFree);
  if (typeof v === "string") return { redacted: true, len: v.length };
  return { redacted: true };
}

function debugAttrs(attrs: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || typeof v === "number" || typeof v === "boolean") out[k] = v;
    else if (v instanceof SafeText) out[k] = v.value;
    else out[k] = debugValue(typeof v === "string" ? v : safeStringify(v));
  }
  return out;
}

function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

function errorField(err: unknown): NonNullable<LogRecord["err"]> {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    const out: NonNullable<LogRecord["err"]> = { message: err.message };
    if (typeof code === "string") out.code = code;
    if (err.stack !== undefined) out.stack = err.stack;
    return out;
  }
  return { message: String(err) };
}

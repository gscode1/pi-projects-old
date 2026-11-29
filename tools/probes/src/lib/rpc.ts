// JSONL client for pi's RPC stdin/stdout (pi docs/rpc.md): split on LF only, correlate responses by id,
// keep every record with a monotonic timestamp.
import type { Readable, Writable } from "node:stream";

export type Rec = Record<string, unknown> & { type: string };
export type Logged = { t: number; rec: Rec };

export class RpcClient {
  readonly log: Logged[] = [];
  private buf = "";
  private nextId = 1;
  private waiters: { pred: (r: Rec) => boolean; resolve: (r: Rec) => void }[] = [];
  private readonly stdin: Writable;

  constructor(stdin: Writable, stdout: Readable) {
    this.stdin = stdin;
    stdout.setEncoding("utf8");
    stdout.on("data", (chunk: string) => {
      this.buf += chunk;
      let i: number;
      while ((i = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, i).replace(/\r$/, "");
        this.buf = this.buf.slice(i + 1);
        if (!line) continue;
        let rec: Rec;
        try {
          rec = JSON.parse(line) as Rec;
        } catch {
          rec = { type: "unparsable", line };
        }
        this.log.push({ t: performance.now(), rec });
        this.waiters = this.waiters.filter((w) => {
          if (w.pred(rec)) {
            w.resolve(rec);
            return false;
          }
          return true;
        });
      }
    });
    stdin.on("error", () => {});
  }

  /** Write a command; returns the id. */
  write(cmd: Record<string, unknown>): string {
    const id = `c${this.nextId++}`;
    this.stdin.write(`${JSON.stringify({ id, ...cmd })}\n`);
    return id;
  }

  async call(cmd: Record<string, unknown>, timeoutMs = 10_000): Promise<Rec> {
    const id = this.write(cmd);
    return this.waitFor((r) => r.type === "response" && r.id === id, timeoutMs, `response to ${String(cmd.type)}`);
  }

  /** Resolves with the first record (already logged or future) matching pred. */
  waitFor(pred: (r: Rec) => boolean, timeoutMs: number, what = "record", fromIndex = 0): Promise<Rec> {
    const seen = this.log.slice(fromIndex).find((l) => pred(l.rec));
    if (seen) return Promise.resolve(seen.rec);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(new Error(`timeout waiting for ${what}`));
      }, timeoutMs);
      const waiter = {
        pred,
        resolve: (r: Rec) => {
          clearTimeout(timer);
          resolve(r);
        },
      };
      this.waiters.push(waiter);
    });
  }

  waitType(type: string, timeoutMs: number, fromIndex = 0): Promise<Rec> {
    return this.waitFor((r) => r.type === type, timeoutMs, type, fromIndex);
  }

  types(fromIndex = 0): string[] {
    return this.log.slice(fromIndex).map((l) => l.rec.type);
  }

  close(): void {
    this.stdin.end();
  }
}

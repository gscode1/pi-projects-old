// The package's `evt log` (04 §2): at most `log_max_per_run` lines per run_gen and `log_max_bytes` each; the excess
// is dropped and reported as one count line when the next run starts.

import type { LogLevel } from "@pp/protocol";
import type { PackageChannel } from "./channel.ts";

export class ChannelLog {
  private readonly channel: PackageChannel;
  private maxPerRun: number;
  private maxBytes: number;
  private sent = 0;
  private dropped = 0;

  constructor(channel: PackageChannel, limits: { log_max_per_run: number; log_max_bytes: number }) {
    this.channel = channel;
    this.maxPerRun = limits.log_max_per_run;
    this.maxBytes = limits.log_max_bytes;
  }

  setLimits(limits: { log_max_per_run: number; log_max_bytes: number }): void {
    this.maxPerRun = limits.log_max_per_run;
    this.maxBytes = limits.log_max_bytes;
  }

  newRun(): void {
    const dropped = this.dropped;
    this.sent = 0;
    this.dropped = 0;
    if (dropped > 0) this.write("warn", "log lines dropped over the per-run cap", { dropped });
  }

  write(level: LogLevel, msg: string, attrs: Record<string, unknown> = {}): void {
    if (this.sent >= this.maxPerRun) {
      this.dropped++;
      return;
    }
    let p = { level, msg, attrs };
    const size = () => Buffer.byteLength(JSON.stringify(p));
    if (size() > this.maxBytes) p = { level, msg, attrs: { truncated: true } };
    while (size() > this.maxBytes && p.msg.length > 0)
      p = { ...p, msg: p.msg.slice(0, Math.floor(p.msg.length * 0.75)) };
    this.sent++;
    this.channel.event("log", p);
  }
}

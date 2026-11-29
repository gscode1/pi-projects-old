// Process identity helpers (02 §3): a pid's start time and the OS boot id. A pid is only identified by
// (pid, start time, boot id); a recycled pid has a different start time.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

let clockTicks: number | undefined;
let bootTimeSec: number | undefined;

function linuxClockTicks(): number {
  if (clockTicks === undefined) {
    try {
      clockTicks = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim()) || 100;
    } catch {
      clockTicks = 100;
    }
  }
  return clockTicks;
}

function linuxBootTimeSec(): number {
  if (bootTimeSec === undefined) {
    const line = readFileSync("/proc/stat", "utf8")
      .split("\n")
      .find((l) => l.startsWith("btime "));
    if (line === undefined) throw new Error("no btime in /proc/stat");
    bootTimeSec = Number(line.slice("btime ".length));
  }
  return bootTimeSec;
}

/**
 * Start time of `pid` as UTC epoch ms (Linux: `/proc/<pid>/stat` field 22 plus btime, 10 ms resolution; macOS:
 * `ps -o lstart=`, 1 s resolution). `undefined` when the process does not exist.
 */
export function processStartMs(pid: number): number | undefined {
  if (process.platform === "linux") {
    let stat: string;
    try {
      stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    } catch {
      return undefined;
    }
    // Field 2 (comm) may contain spaces and parentheses; fields after the last ')' are space separated from 3 on.
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const ticks = Number(rest[19]);
    if (!Number.isFinite(ticks)) throw new Error(`cannot parse /proc/${pid}/stat`);
    return Math.round((linuxBootTimeSec() + ticks / linuxClockTicks()) * 1000);
  }
  let out: string;
  try {
    out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    }).trim();
  } catch {
    return undefined;
  }
  // `ps` prints e.g. "Sat Nov 29 14:31:00 2026" in UTC (TZ above).
  const ms = Date.parse(`${out} UTC`);
  if (Number.isNaN(ms)) throw new Error(`cannot parse ps lstart ${JSON.stringify(out)}`);
  return ms;
}

/** Linux `/proc/sys/kernel/random/boot_id`; macOS `sysctl kern.bootsessionuuid` (02 §3). */
export function osBootId(): string {
  if (process.platform === "linux") return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  return execFileSync("sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8" }).trim();
}

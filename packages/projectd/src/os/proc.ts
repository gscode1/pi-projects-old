// Process identity helpers (02 §3): a pid's start time and the OS boot id. A pid is only identified by
// (pid, start time, boot id); a recycled pid has a different start time.

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";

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

/** One process-table row. `sid` is `undefined` where the OS does not report it (macOS `ps` prints 0). */
export interface ProcEntry {
  pid: number;
  ppid: number;
  pgid: number;
  sid: number | undefined;
  /** UTC epoch ms, same scale as `processStartMs`. */
  startMs: number;
  zombie: boolean;
  uid: number;
}

export type KillResult = "ok" | "esrch" | "eperm";

/**
 * The process table and `kill(2)` as `LocalChildHost` sees them. Tests stub it to model pid reuse between two polls
 * (D70, S17) without touching real processes; the real one is `systemProcessTable`.
 */
export interface ProcessTable {
  /** Start-time resolution: a start time is exact only to this many ms (Linux 10, macOS 1000). */
  readonly startResolutionMs: number;
  get(pid: number): ProcEntry | undefined;
  /** Every process, or `undefined` when the table cannot be read (treated as "cannot enumerate", 03 §4.1). */
  list(): ProcEntry[] | undefined;
  /** `kill(target, sig)`; a negative target is a process group. */
  kill(target: number, sig: NodeJS.Signals | 0): KillResult;
}

function linuxEntry(pid: number): ProcEntry | undefined {
  let stat: string;
  let uid: number;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    uid = statSync(`/proc/${pid}`).uid;
  } catch {
    return undefined;
  }
  const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const ticks = Number(rest[19]);
  if (!Number.isFinite(ticks)) return undefined;
  return {
    pid,
    ppid: Number(rest[1]),
    pgid: Number(rest[2]),
    sid: Number(rest[3]),
    startMs: Math.round((linuxBootTimeSec() + ticks / linuxClockTicks()) * 1000),
    zombie: rest[0] === "Z" || rest[0] === "X",
    uid,
  };
}

// `lstart` is always five tokens ("Sat Nov 29 14:31:00 2026") with LC_ALL=C. macOS prints `nobody` as uid -2, and one
// unparsable row fails the whole table, which would leave every D70 (c-mac) proof unprovable.
const PS_ROW = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s*$/;

function psEntries(pidArgs: string[]): ProcEntry[] | undefined {
  let out: string;
  try {
    out = execFileSync("ps", [...pidArgs, "-o", "pid=,ppid=,pgid=,uid=,stat=,lstart="], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    });
  } catch (e) {
    // `ps -p <pid>` exits 1 when the pid does not exist: an empty table, not a failure.
    if (pidArgs[0] === "-p" && (e as { status?: number }).status === 1) return [];
    return undefined;
  }
  const rows: ProcEntry[] = [];
  for (const line of out.split("\n")) {
    if (line.trim() === "") continue;
    const m = PS_ROW.exec(line);
    if (m === null) return undefined;
    const ms = Date.parse(`${m[6]} UTC`);
    if (Number.isNaN(ms)) return undefined;
    rows.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      pgid: Number(m[3]),
      sid: undefined,
      startMs: ms,
      zombie: (m[5] ?? "").startsWith("Z"),
      uid: Number(m[4]),
    });
  }
  return rows;
}

function killResult(target: number, sig: NodeJS.Signals | 0): KillResult {
  try {
    process.kill(target, sig);
    return "ok";
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM" ? "eperm" : "esrch";
  }
}

export const systemProcessTable: ProcessTable =
  process.platform === "linux"
    ? {
        startResolutionMs: 10,
        get: linuxEntry,
        list() {
          let names: string[];
          try {
            names = readdirSync("/proc");
          } catch {
            return undefined;
          }
          const rows: ProcEntry[] = [];
          for (const n of names) {
            if (!/^\d+$/.test(n)) continue;
            const e = linuxEntry(Number(n));
            if (e !== undefined) rows.push(e);
          }
          return rows;
        },
        kill: killResult,
      }
    : {
        startResolutionMs: 1000,
        get: (pid) => psEntries(["-p", String(pid)])?.[0],
        list: () => psEntries(["-A"]),
        kill: killResult,
      };

/** `PI_CODING_AGENT_DIR` from a process's initial environment; Linux only (`/proc/<pid>/environ`), else undefined. */
export function piAgentDirOf(pid: number): string | undefined {
  if (process.platform !== "linux") return undefined;
  let raw: string;
  try {
    raw = readFileSync(`/proc/${pid}/environ`, "utf8");
  } catch {
    return undefined;
  }
  const hit = raw.split("\0").find((kv) => kv.startsWith("PI_CODING_AGENT_DIR="));
  return hit?.slice("PI_CODING_AGENT_DIR=".length);
}

/** The process's command line as `ps` shows it (`/proc/<pid>/cmdline` on Linux), or undefined. */
export function commandOf(pid: number): string | undefined {
  if (process.platform === "linux") {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim();
    } catch {
      return undefined;
    }
  }
  try {
    return execFileSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" }).trim();
  } catch {
    return undefined;
  }
}

/** What the stuck detector reads of one process group (D278): its members and their summed CPU time. */
export interface GroupSample {
  /** Ascending, zombies excluded. */
  pids: number[];
  /** user + system CPU of the members, in ms. Children already reaped are not included. */
  cpuMs: number;
}

/**
 * `ps -o time` to ms: `[[dd-]hh:]mm:ss[.cc]`. macOS prints `m:ss.cc`, procps `[dd-]hh:mm:ss`. Undefined when it is
 * neither, which fails the whole sample (a wrong CPU figure would read as quiet).
 */
export function parsePsTime(text: string): number | undefined {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (m === null) return undefined;
  const [, d, h, min, sec, frac] = m;
  const seconds = Number(d ?? 0) * 86400 + Number(h ?? 0) * 3600 + Number(min) * 60 + Number(sec);
  const fraction = frac === undefined ? 0 : Number(`0.${frac}`);
  return Math.round((seconds + fraction) * 1000);
}

/**
 * One pass over the process table for every shell group at once (D278: one call per tick). Linux reads
 * `/proc/<pid>/stat` (pgrp, utime, stime at CLK_TCK); macOS runs one `ps -A -o pid=,pgid=,time=`. Throws when the table
 * cannot be read or a row cannot be parsed: the caller treats that as "not quiet".
 */
export function sampleProcessGroups(pgids: readonly number[]): Map<number, GroupSample> {
  const want = new Set(pgids);
  const out = new Map<number, GroupSample>();
  const add = (pgid: number, pid: number, cpuMs: number) => {
    if (!want.has(pgid)) return;
    const g = out.get(pgid) ?? { pids: [], cpuMs: 0 };
    g.pids.push(pid);
    g.cpuMs += cpuMs;
    out.set(pgid, g);
  };
  if (process.platform === "linux") {
    const tick = 1000 / linuxClockTicks();
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      let stat: string;
      try {
        stat = readFileSync(`/proc/${name}/stat`, "utf8");
      } catch {
        continue; // exited since the listing
      }
      const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const pgrp = Number(rest[2]);
      const ticks = Number(rest[11]) + Number(rest[12]);
      if (!Number.isFinite(pgrp) || !Number.isFinite(ticks)) throw new Error(`cannot parse /proc/${name}/stat`);
      if (rest[0] === "Z" || rest[0] === "X") continue;
      add(pgrp, Number(name), Math.round(ticks * tick));
    }
  } else {
    const text = execFileSync("ps", ["-A", "-o", "pid=,pgid=,stat=,time="], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, LC_ALL: "C" },
    });
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s*$/.exec(line);
      const cpu = m === null ? undefined : parsePsTime(m[4] ?? "");
      if (m === null || cpu === undefined) throw new Error(`cannot parse ps row ${JSON.stringify(line)}`);
      if ((m[3] ?? "").startsWith("Z")) continue;
      add(Number(m[2]), Number(m[1]), cpu);
    }
  }
  for (const g of out.values()) g.pids.sort((a, b) => a - b);
  return out;
}

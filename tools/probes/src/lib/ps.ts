// Process inspection for the probes: group liveness, `ps` snapshots, marker-arg search.
import { execFileSync } from "node:child_process";

export function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export type PsRow = { pid: number; pgid: number; sid: number; stat: string; args: string };

export function ps(): PsRow[] {
  const out = execFileSync("ps", ["-eo", "pid=,pgid=,sess=,stat=,args="], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const rows: PsRow[] = [];
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), pgid: Number(m[2]), sid: Number(m[3]), stat: m[4]!, args: m[5]! });
  }
  return rows;
}

/** Live (non-zombie) processes whose args contain the marker. */
export function withMarker(marker: string): PsRow[] {
  return ps().filter((r) => r.args.includes(marker) && !r.stat.startsWith("Z") && !r.args.includes("ps -eo"));
}

export function killGroup(pgid: number, sig: NodeJS.Signals): boolean {
  try {
    process.kill(-pgid, sig);
    return true;
  } catch {
    return false;
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function waitUntil(pred: () => boolean, timeoutMs: number, stepMs = 25): Promise<boolean> {
  const end = performance.now() + timeoutMs;
  while (performance.now() < end) {
    if (pred()) return true;
    await sleep(stepMs);
  }
  return pred();
}

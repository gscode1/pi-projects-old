// `pp watchdog check` (04 §7.4): the one hang detector, run by a systemd timer or a LaunchAgent. It asks projectd for
// `status` over the operator socket; a silent socket plus a heartbeat older than `watchdog.hang_after` means hung, and
// the holder pid (newest unclean `daemon_boots` row, identity-checked by start time) gets SIGTERM, then SIGKILL, and a
// new projectd is started. The restart is done here too, so Linux and macOS share one path; the service manager's own
// restart then loses the instance lock (exit 75) harmlessly.

export interface BootRow {
  pid: number;
  pidStart: number;
  startedAt: number;
  endedAt: number | null;
  clean: boolean;
}

/** `answered`: status came back. `unavailable`: nothing listens. `silent`: a connect or reply timed out. */
export type Probe = "answered" | "unavailable" | "silent";

export interface CheckDeps {
  now(): number;
  probe(timeoutMs: number): Promise<Probe>;
  /** mtime of the heartbeat file in epoch ms; undefined when it does not exist. */
  heartbeatMs(): number | undefined;
  newestBoot(): BootRow | undefined;
  /** Start time of a pid (epoch ms) or undefined when no such process. */
  pidStart(pid: number): number | undefined;
  signal(pid: number, sig: "SIGTERM" | "SIGKILL"): void;
  sleep(ms: number): Promise<void>;
  /** Starts projectd and waits until its socket answers. */
  start(): Promise<void>;
  log(entry: { action: string; reason: string; pid?: number }): void;
}

export interface CheckOptions {
  hangAfterMs: number;
  probeTimeoutMs: number;
  /** SIGTERM to SIGKILL. */
  termGraceMs: number;
}

export type CheckOutcome =
  | { kind: "healthy" }
  | { kind: "idle"; why: string }
  | { kind: "restarted"; killed: boolean; pid?: number; why: string };

/** `ps` has a 1 s resolution and `/proc` 10 ms; the boot row was written by the same function, so this is slack only. */
const SAME_PROCESS_SLACK_MS = 2_000;

export async function runCheck(d: CheckDeps, o: CheckOptions): Promise<CheckOutcome> {
  const probe = await d.probe(o.probeTimeoutMs);
  if (probe === "answered") return { kind: "healthy" };

  const boot = d.newestBoot();
  if (boot === undefined) return { kind: "idle", why: "projectd has never run for this project" };
  if (boot.clean) return { kind: "idle", why: "projectd was stopped cleanly; not restarting it" };

  const alive = d.pidStart(boot.pid);
  const sameProcess = alive !== undefined && Math.abs(alive - boot.pidStart) <= SAME_PROCESS_SLACK_MS;
  const beat = d.heartbeatMs() ?? boot.startedAt;
  const stale = d.now() - Math.max(beat, boot.startedAt) > o.hangAfterMs;

  if (!sameProcess) {
    // Crashed or killed since: the row is unclean and the pid is gone (or reused by something else).
    d.log({ action: "restart", reason: "projectd is not running", pid: boot.pid });
    await d.start();
    return { kind: "restarted", killed: false, pid: boot.pid, why: "projectd was not running" };
  }
  if (!stale) return { kind: "idle", why: `no answer yet, but the heartbeat is within ${o.hangAfterMs} ms` };

  // Hung: alive, unresponsive and no tick for hang_after. A SIGSTOPped process only dies to SIGKILL, which is why the
  // SIGTERM wait is bounded.
  d.log({ action: "kill", reason: `no answer and heartbeat older than ${o.hangAfterMs} ms`, pid: boot.pid });
  d.signal(boot.pid, "SIGTERM");
  const deadline = d.now() + o.termGraceMs;
  while (d.pidStart(boot.pid) !== undefined && d.now() < deadline) await d.sleep(100);
  if (d.pidStart(boot.pid) !== undefined) {
    d.log({ action: "sigkill", reason: `still running ${o.termGraceMs} ms after SIGTERM`, pid: boot.pid });
    d.signal(boot.pid, "SIGKILL");
    const until = d.now() + 5_000;
    while (d.pidStart(boot.pid) !== undefined && d.now() < until) await d.sleep(50);
  }
  d.log({ action: "restart", reason: "after kill", pid: boot.pid });
  await d.start();
  return { kind: "restarted", killed: true, pid: boot.pid, why: "projectd was hung" };
}

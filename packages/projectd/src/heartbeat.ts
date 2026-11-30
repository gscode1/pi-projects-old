// The heartbeat file of 04 §7.4: its mtime is the last tick that ran on time. A stopped or wedged projectd stops
// touching it, which `pp watchdog check` reads against `watchdog.hang_after`.

import { utimesSync, writeFileSync } from "node:fs";

export function touchHeartbeat(path: string, now: Date): void {
  try {
    utimesSync(path, now, now);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    writeFileSync(path, "", { mode: 0o600 });
    utimesSync(path, now, now);
  }
}

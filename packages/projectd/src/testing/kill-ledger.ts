// The signal ledger (M-INV "no kill of a non-owned pgid", 06 §2.2): a test build wraps the host's `ProcessTable` so
// every real signal `LocalChildHost` sends is appended, with the boot id it believed in, to `<state>/logs/kill-ledger
// .jsonl`. The T2 after-each check (`test/m-inv.ts`) matches each entry with the store's pgid registry. It records only
// what was sent (signal 0 probes are not signals); it never changes an outcome.

import { appendFileSync } from "node:fs";
import type { ProcessTable } from "../os/proc.ts";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ kill-ledger");

export const KILL_LEDGER_FILE = "kill-ledger.jsonl";

export interface KillLedgerEntry {
  at: number;
  /** The boot id the signalling host used for its identity checks (`PP_BOOT_ID` in a simulated reboot). */
  boot: string;
  /** `kill(2)` target: a pid, or minus a pgid. */
  target: number;
  sig: string;
  result: "ok" | "esrch" | "eperm";
}

export function recordingProcessTable(
  base: ProcessTable,
  o: { path: string; boot: () => string; now: () => number },
): ProcessTable {
  return {
    startResolutionMs: base.startResolutionMs,
    get: (pid) => base.get(pid),
    list: () => base.list(),
    kill(target, sig) {
      const result = base.kill(target, sig);
      if (sig !== 0) {
        const entry: KillLedgerEntry = { at: o.now(), boot: o.boot(), target, sig, result };
        appendFileSync(o.path, `${JSON.stringify(entry)}\n`);
      }
      return result;
    },
  };
}

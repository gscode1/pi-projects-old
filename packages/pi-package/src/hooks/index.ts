// Registration point for the package hooks (M3-3, 03 §2.2): batch rule, post-terminal block, raw args, compaction
// cancel, the nudge (reads `ctx.run.unacked`) and the fetch-to-shell check.

import type { PackageContext } from "../context.ts";

export function installHooks(ctx: PackageContext): void {
  void ctx; // M3-3
}

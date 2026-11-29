// Registration point for the bash override (M3-4, 03 §2.1): roles with `bash` only. The shell registry kills its
// groups from `ctx.channel.onEof`, which runs before the factory's exit on channel EOF (03 §3.1, FB5).

import type { PackageContext } from "../context.ts";

export function installBash(ctx: PackageContext): void {
  void ctx; // M3-4
}

// Registration point for the role tools (M3-2, 04 §1, 03 §2.3): one `pi.registerTool` per name in
// `welcome.tool_names`, each a thin `req` over `ctx.channel` with `ctx.welcome.limits` timeouts. Tools the role does
// not have are not registered.

import type { PackageContext } from "../context.ts";

export function registerRoleTools(ctx: PackageContext): void {
  void ctx; // M3-2
}

// The thread-tool entry for `web_fetch` (D58): a read tool (no operation row, 04 §1.1), readonly threads only.

import type { ToolArgs } from "@pp/protocol";
import type { EffectiveConfig } from "../config/load.ts";
import type { ThreadToolHandler } from "../thread/tools.ts";
import { webFetch, type WebFetchLimits } from "./fetch.ts";

export const webFetchHandler: ThreadToolHandler = (deps, args) =>
  webFetch(deps.webFetch, args as ToolArgs<"web_fetch">);

/** The live `web_fetch.*` keys from the effective config (04 §6). */
export function webFetchLimits(config: () => EffectiveConfig): () => WebFetchLimits {
  return () => {
    const c = config();
    return {
      maxBytes: c.sizeBytes("web_fetch.max_bytes"),
      timeoutMs: c.durationMs("web_fetch.timeout"),
      maxRedirects: c.number("web_fetch.max_redirects"),
    };
  };
}

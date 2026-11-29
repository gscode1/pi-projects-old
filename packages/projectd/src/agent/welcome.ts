// `welcome.limits` (04 §2) from the effective config: the package's request timeouts and caps. Built once per spawn,
// so a `spawn`-class key change reaches the next child only.

import type { WelcomeLimits } from "@pp/protocol";
import type { EffectiveConfig } from "../config/load.ts";

const PACKAGE_REQ_TIMEOUT_MS = 30_000;
/** `web_fetch` runs in projectd: its package timeout is the fetch timeout plus this margin (03 §2.3). */
const WEB_FETCH_MARGIN_MS = 10_000;

export function welcomeLimits(config: EffectiveConfig): WelcomeLimits {
  return {
    req_timeout_ms: PACKAGE_REQ_TIMEOUT_MS,
    req_timeout_ms_by_method: { web_fetch: config.durationMs("web_fetch.timeout") + WEB_FETCH_MARGIN_MS },
    gate_ack_timeout_ms: config.durationMs("bash.gate_ack_timeout"),
    bash_default_timeout_s: Math.floor(config.durationMs("bash.default_timeout") / 1000),
    // 01 §3.2: the in-child clamp is the `code` per-tool limit minus one minute.
    bash_max_timeout_s: Math.floor((config.durationMs("limits.code.per_tool") - 60_000) / 1000),
    shell_kill_grace_ms: 2000,
    log_max_per_run: 64,
    log_max_bytes: 4096,
    repo_context_max_bytes: config.sizeBytes("threads.repo_context_max"),
    summary_max_bytes: 1024,
  };
}

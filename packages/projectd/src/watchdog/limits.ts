// The watchdog limits of 01 §3.2, read from config: one place, so a thread and the coordinator use the same numbers.

import type { EffectiveConfig } from "../config/load.ts";

export type WatchdogRole = "readonly" | "code" | "coordinator";

export interface WatchdogLimits {
  startWindowMs: number;
  /** Idle base × the idle factor of the child's thinking level (D19). */
  idleMs: number;
  perToolMs: number;
  spanMs: number;
  /** Threads only: the checkpoint steer fires this long before the deadline. The coordinator has none. */
  checkpointLeadMs: number | null;
}

export function watchdogLimits(config: EffectiveConfig, role: WatchdogRole): WatchdogLimits {
  const k = (name: string) => config.durationMs(`limits.${role}.${name}`);
  const factors = config.get("limits.idle_factor") as Record<string, number | undefined>;
  const factor = factors[config.string(`models.thinking.${role}`)] ?? 1;
  return {
    startWindowMs: k("start_window"),
    idleMs: k("idle_base") * factor,
    perToolMs: k("per_tool"),
    spanMs: k("span"),
    checkpointLeadMs: role === "coordinator" ? null : k("checkpoint_lead"),
  };
}

/** One automatic or operator "extend" step: `limits.<type>.deadline × limits.deadline_extension_pct` (D9, D66). */
export function extensionMs(config: EffectiveConfig, type: "readonly" | "code"): number {
  return Math.round(
    (config.durationMs(`limits.${type}.deadline`) * config.number("limits.deadline_extension_pct")) / 100,
  );
}

/** The stuck detector's numbers (D278): `bash.stuck_after` and `bash.stuck_cpu`, both live. */
export function stuckLimits(config: EffectiveConfig): { afterMs: number; cpuMs: number } {
  return { afterMs: config.durationMs("bash.stuck_after"), cpuMs: config.durationMs("bash.stuck_cpu") };
}

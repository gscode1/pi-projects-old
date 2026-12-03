// What the factory hands to each registration point once `welcome` has arrived (03 §2 step 4). M3-2 (tools),
// M3-3 (hooks) and M3-4 (bash) build on it; nothing here reads the filesystem (AGENTS.md: children reach the store only
// through the agent channel).

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { LogLevel, WelcomePayload } from "@pp/protocol";
import type { PackageChannel } from "./channel.ts";
import type { BatchState } from "./hooks/batch.ts";
import type { RunTracker } from "./run.ts";

export interface PackageContext {
  pi: ExtensionAPI;
  channel: PackageChannel;
  /** Validated `welcome`: role, thread type, run id and gen, limits (every package timer), sections, tool names. */
  welcome: WelcomePayload;
  run: RunTracker;
  /** The current tool batch and terminal state of the run (hooks, D21); tools read raw args from it (S21). */
  batch: BatchState;
  /** Bounded `evt log` (04 §2: ≤ `log_max_per_run` per run_gen, ≤ `log_max_bytes` each). */
  log(level: LogLevel, msg: string, attrs?: Record<string, unknown>): void;
}

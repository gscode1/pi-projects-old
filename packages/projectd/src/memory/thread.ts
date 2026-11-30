// The thread memory tool (`memory_get`, read-only) for `THREAD_TOOL_HANDLERS` (03 §2.3, D113). A thread proposes a
// fact in its `report` (D290).

import { PpError, type ToolArgs, type ToolName } from "@pp/protocol";
import type { ThreadToolDeps, ThreadToolHandler } from "../thread/tools.ts";
import { memoryGet, type MemoryThreadDeps } from "./tools.ts";

export type { MemoryThreadDeps } from "./tools.ts";

function memory(deps: ThreadToolDeps): MemoryThreadDeps {
  if (deps.memory === undefined) throw new PpError("E_UNAVAILABLE", "memory tools are not wired in this build");
  return deps.memory;
}

export const memoryThreadHandlers: readonly (readonly [ToolName, ThreadToolHandler])[] = [
  ["memory_get", (deps, args) => memoryGet(memory(deps), args as ToolArgs<"memory_get">)],
];

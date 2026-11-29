// The coordinator's memory tools, for `CoordinatorTools`' `handlers` map (D105, D113).

import type { ToolArgs, ToolName } from "@pp/protocol";
import type { CoordinatorToolHandler, ToolRun } from "../coord/tools.ts";
import { type MemoryCaller, type MemoryEnv, memoryDelete, memoryGet, memorySet } from "./tools.ts";

const caller = (run: ToolRun): MemoryCaller => ({
  actor: "coordinator",
  scope: run.scope,
  dispatchId: run.dispatchId,
  runGen: run.runGen,
});

export function memoryCoordinatorHandlers(env: MemoryEnv): [ToolName, CoordinatorToolHandler][] {
  return [
    ["memory_get", (args) => memoryGet(env, args as ToolArgs<"memory_get">)],
    ["memory_set", (args, run) => memorySet(env, caller(run), args as ToolArgs<"memory_set">)],
    ["memory_delete", (args, run) => memoryDelete(env, caller(run), args as ToolArgs<"memory_delete">)],
  ];
}

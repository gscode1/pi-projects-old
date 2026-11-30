// The operator-socket methods behind the M6-6 `pp` verbs (threads, thread, deliver, run forget, op resolve, config,
// logs, trace export). `main.ts` adds them to the dispatch table with one call; the env arrives once the workspace
// service and the scheduler exist.

import type { MethodTable } from "../opsock/methods.ts";
import { addConfigMethods } from "./config.ts";
import { addDeliverMethods } from "./deliver.ts";
import type { EnvSource } from "./env.ts";
import { addLogsMethod } from "./logs.ts";
import { addInstructionsMethods } from "./instructions.ts";
import { addMemoryMethods } from "./memory.ts";
import { addOpResolveMethod } from "./op-resolve.ts";
import { addRunMethods } from "./runs.ts";
import { addThreadMethods } from "./threads.ts";
import { addTraceMethod } from "./trace.ts";

export function addOperatorVerbMethods(table: MethodTable, source: EnvSource): MethodTable {
  addThreadMethods(table, source);
  addDeliverMethods(table, source);
  addRunMethods(table, source);
  addOpResolveMethod(table, source);
  addInstructionsMethods(table, source);
  addConfigMethods(table, source);
  addLogsMethod(table, source);
  addTraceMethod(table, source);
  addMemoryMethods(table, source);
  return table;
}

export type { OperatorVerbEnv } from "./env.ts";
export { streamLogs } from "./logs.ts";
export { readChildLines, readLogRecords } from "./read-log.ts";
export { settingsReadOnly, threadsListReadOnly, traceExportReadOnly } from "./readonly.ts";

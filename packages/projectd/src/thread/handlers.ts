// The thread tool handler table (04 §1.2): M4-8's `THREAD_TOOL_HANDLERS` (web_fetch, memory) plus the files tools and
// `checklist_set` (M4-5, D105), which need the dispatch the call belongs to as their operation scope, and the report
// and wait tools (`report`, `ask_coordinator`, `wake_me`; M4-4).

import { PpError, type ToolName } from "@pp/protocol";
import { type FilesToolsDeps, filesThreadHandlers } from "../files/handlers.ts";
import { reportThreadHandlers, type ReportToolsDeps } from "./report/tools.ts";
import { THREAD_TOOL_HANDLERS, type ThreadToolHandler } from "./tools.ts";

export function threadToolHandlers(files: FilesToolsDeps, reports?: ReportToolsDeps): Map<ToolName, ThreadToolHandler> {
  const map = new Map<ToolName, ThreadToolHandler>(THREAD_TOOL_HANDLERS);
  for (const [name, h] of filesThreadHandlers(files)) {
    map.set(name, (_deps, args, call) => {
      if (call.run === undefined) throw new PpError("E_STALE_RUN", `${call.threadId} has no run in progress`);
      return h(args, { threadId: call.threadId, run: call.run });
    });
  }
  if (reports !== undefined)
    for (const [name, h] of reportThreadHandlers(reports)) map.set(name, (_d, a, c) => h(a, c));
  return map;
}

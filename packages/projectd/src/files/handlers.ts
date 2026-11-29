// The projectd handlers of the files tools and `checklist_set`, per role (03 §2.3 matrix, 04 §1.2; D105). The
// coordinator gets `files_list`, `files_read`, `checklist_set`; both thread types also get `files_put`. A role's tool
// dispatcher registers the map with one line, after it has authorized the tool, checked the schema and fenced the run.

import type { ToolArgs, ToolName } from "@pp/protocol";
import type { CoordinatorToolHandler } from "../coord/tools.ts";
import { type ChecklistDeps, checklistSet } from "./checklist.ts";
import { type FilesRun, ProjectFiles, type ProjectFilesDeps } from "./files.ts";

export type FilesToolsDeps = ProjectFilesDeps & ChecklistDeps;

type Args = Readonly<Record<string, unknown>>;

/** A thread's tool call: who calls, and the dispatch it belongs to. */
export interface ThreadToolCall {
  threadId: string;
  run: FilesRun;
}
export type ThreadToolHandler = (args: Args, call: ThreadToolCall) => unknown;

export function filesCoordinatorHandlers(d: FilesToolsDeps): [ToolName, CoordinatorToolHandler][] {
  const files = new ProjectFiles(d);
  const caller = { role: "coordinator" } as const;
  return [
    ["files_list", (args) => ({ ...files.list(caller, args as ToolArgs<"files_list">), replayed: false })],
    ["files_read", (args) => ({ ...files.read(caller, args as ToolArgs<"files_read">), replayed: false })],
    ["checklist_set", (args, run) => checklistSet(d, "project", args as ToolArgs<"checklist_set">, run)],
  ];
}

/** The same four handlers serve `readonly` and `code` threads (03 §2.3). `files_put` resolves asynchronously. */
export function filesThreadHandlers(d: FilesToolsDeps): [ToolName, ThreadToolHandler][] {
  const files = new ProjectFiles(d);
  const me = (c: ThreadToolCall) => ({ role: "thread", threadId: c.threadId }) as const;
  return [
    ["files_list", (args, c) => ({ ...files.list(me(c), args as ToolArgs<"files_list">), replayed: false })],
    ["files_read", (args, c) => ({ ...files.read(me(c), args as ToolArgs<"files_read">), replayed: false })],
    ["files_put", (args, c) => files.put(c.threadId, args as ToolArgs<"files_put">, c.run)],
    ["checklist_set", (args, c) => checklistSet(d, c.threadId, args as ToolArgs<"checklist_set">, c.run)],
  ];
}

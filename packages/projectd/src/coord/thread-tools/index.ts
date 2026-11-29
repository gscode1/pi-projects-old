// The coordinator's thread tools (04 §1.2-§1.3, 01 §1.3) for `CoordinatorTools`' `handlers` map (D105, D116).

import type { ToolName } from "@pp/protocol";
import type { CoordinatorToolHandler } from "../tools.ts";
import type { ThreadToolsEnv } from "./env.ts";
import { threadCancelHandler, threadCloseHandler, threadRestartHandler } from "./lifecycle.ts";
import { threadSendHandler } from "./send.ts";
import { threadStartHandler } from "./start.ts";
import { threadList, threadRead } from "./views.ts";

export type { RestartCard, ThreadToolsEnv, ThreadToolsWiring } from "./env.ts";

export function threadCoordinatorHandlers(env: ThreadToolsEnv): [ToolName, CoordinatorToolHandler][] {
  return [
    ["thread_start", threadStartHandler(env)],
    ["thread_send", threadSendHandler(env)],
    ["thread_read", (args) => threadRead(env, args)],
    ["thread_list", (args) => threadList(env, args)],
    ["thread_restart", threadRestartHandler(env)],
    ["thread_cancel", threadCancelHandler(env)],
    ["thread_close", threadCloseHandler(env)],
  ];
}

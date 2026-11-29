// The request handler of one thread child's agent stream (04 §2, 03 §2.1, 01 §4): the bash gate (`shell_start`,
// `code` threads only) goes to the shell registry; a role tool of the thread's type is fenced to the run in progress
// (`E_STALE_RUN` between runs and after an accepted terminal tool, rule 2), a terminal tool is also checked on the raw
// arguments (03 §2.4), and the call goes to `ThreadTools`, which authorizes, validates and runs the registered handler.

import { errorBody, isToolName, ROLE_TOOLS, ToolReqParams, TOOLS } from "@pp/protocol";
import { Value } from "typebox/value";
import type { ChildRequest, RequestOutcome } from "../agent/channel.ts";
import type { ShellRegistry } from "../agent/shells.ts";
import type { ToolRun } from "../coord/tools.ts";
import { StoreWriteError } from "../store/txn.ts";
import type { ThreadTools, ThreadType } from "./tools.ts";

export interface ThreadStream {
  threadId: string;
  type: ThreadType;
  runId: string;
  /** The dispatch in progress, or undefined between runs and once projectd owns the child. */
  run: () => ToolRun | undefined;
}

const fail = (code: Parameters<typeof errorBody>[0], message: string): RequestOutcome => ({
  ok: false,
  e: errorBody(code, message),
});

export function threadRequestHandler(
  stream: ThreadStream,
  tools: ThreadTools,
  shells: ShellRegistry,
): (req: ChildRequest) => Promise<RequestOutcome> | RequestOutcome {
  return async (req) => {
    if (req.m === "shell_start") {
      if (stream.type !== "code") return fail("E_NOT_ALLOWED", "only a code thread has bash (03 §2.3)");
      return shells.shellStart(stream.runId, req.p);
    }
    const binding = { threadId: stream.threadId, threadType: stream.type, runId: stream.runId };
    // Unknown and foreign tools get ThreadTools' own answer (`E_UNKNOWN_METHOD`, `E_NOT_ALLOWED`).
    if (!isToolName(req.m) || !(ROLE_TOOLS[stream.type] as readonly string[]).includes(req.m)) {
      return tools.handle(binding, req);
    }
    const run = stream.run();
    if (run === undefined) return fail("E_STALE_RUN", "no run of this thread is in progress");
    if (run.terminalAccepted) return fail("E_STALE_RUN", "this run already ended with report");
    const spec = TOOLS[req.m];
    if (spec.terminal && Value.Check(ToolReqParams, req.p) && !Value.Check(spec.args, req.p.raw_args)) {
      return fail("E_SCHEMA", `${req.m} raw arguments do not match the schema`);
    }
    try {
      const out = await tools.handle({ ...binding, run }, req);
      if (out.ok && spec.terminal) run.terminalAccepted = true;
      return out;
    } catch (err) {
      if (err instanceof StoreWriteError) return fail("E_STORE", err.message);
      throw err;
    }
  };
}

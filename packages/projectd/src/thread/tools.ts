// projectd's half of a thread's role tools (04 §1, 03 §2.3): every `req` on a thread's agent stream is authorized by
// the stream's bound thread type (a tool outside its 03 §2.3 column is `E_NOT_ALLOWED`, P31), re-validated with the
// protocol schema and handed to the tool's handler. Handlers register in `THREAD_TOOL_HANDLERS`, one line per tool, as
// their M4 lanes land; a thread tool without one answers `E_UNAVAILABLE` (D95's rule for threads). Run fencing
// (`E_STALE_RUN`) and the run-end contract belong to the thread actor, which wraps this.

import { errorBody, isToolName, PpError, ROLE_TOOLS, ToolReqParams, type ToolName, TOOLS } from "@pp/protocol";
import { Value } from "typebox/value";
import type { ChildRequest, RequestOutcome } from "../agent/channel.ts";
import type { ToolRun } from "../coord/tools.ts";
import { memoryThreadHandlers, type MemoryThreadDeps } from "../memory/thread.ts";
import type { WebFetchDeps } from "../webfetch/fetch.ts";
import { webFetchHandler } from "../webfetch/handler.ts";

export type ThreadType = "readonly" | "code";

/** What every thread tool handler may use; each lane adds its own field. */
export interface ThreadToolDeps {
  webFetch: WebFetchDeps;
  /** Absent: the memory tools answer `E_UNAVAILABLE` (tests that exercise other tools). */
  memory?: MemoryThreadDeps;
}

export interface ThreadToolCall {
  threadId: string;
  threadType: ThreadType;
  toolCallId: string;
  /** The child run whose agent stream carried the call (`thread_runs.id`); set by the thread actor (D97). */
  runId?: string;
  /** The dispatch the call belongs to (02 §2 scope, run_gen fence); set by the thread actor (D97). */
  run?: ToolRun;
}

/** What the thread actor binds a child's stream to. */
export type ThreadToolBinding = Omit<ThreadToolCall, "toolCallId">;

/** `args` already passed the tool's schema. Throws `PpError` for a tool error. */
export type ThreadToolHandler = (
  deps: ThreadToolDeps,
  args: Readonly<Record<string, unknown>>,
  call: ThreadToolCall,
) => Promise<unknown> | unknown;

export const THREAD_TOOL_HANDLERS: ReadonlyMap<ToolName, ThreadToolHandler> = new Map<ToolName, ThreadToolHandler>([
  ["web_fetch", webFetchHandler],
  ...memoryThreadHandlers,
]);

const fail = (code: Parameters<typeof errorBody>[0], message: string): RequestOutcome => ({
  ok: false,
  e: errorBody(code, message),
});

export class ThreadTools {
  private readonly deps: ThreadToolDeps;
  private readonly handlers: ReadonlyMap<ToolName, ThreadToolHandler>;

  constructor(deps: ThreadToolDeps, handlers: ReadonlyMap<ToolName, ThreadToolHandler> = THREAD_TOOL_HANDLERS) {
    this.deps = deps;
    this.handlers = handlers;
  }

  /** The thread tools this build answers beyond `E_UNAVAILABLE` (D77), each still limited to its roles at call time. */
  registered(): ToolName[] {
    return [...this.handlers.keys()];
  }

  /** The `AgentChannel` request handler of one thread child, bound to its id and type at spawn. */
  async handle(binding: ThreadToolBinding, req: ChildRequest): Promise<RequestOutcome> {
    if (!isToolName(req.m)) return fail("E_UNKNOWN_METHOD", `unknown method ${req.m}`);
    const name = req.m;
    if (!(ROLE_TOOLS[binding.threadType] as readonly string[]).includes(name)) {
      return fail("E_NOT_ALLOWED", `${name} is not a ${binding.threadType} thread tool (03 §2.3)`);
    }
    if (!Value.Check(ToolReqParams, req.p)) return fail("E_SCHEMA", "a tool request needs {tool_call_id, args}");
    const spec = TOOLS[name];
    const args = req.p.args;
    if (!Value.Check(spec.args, args)) {
      const first = Value.Errors(spec.args, args)[0];
      const where = first === undefined ? "" : ` at ${first.instancePath || "/"}: ${first.message}`;
      return fail("E_SCHEMA", `${name} arguments do not match the schema${where}`);
    }
    const handler = this.handlers.get(name);
    if (handler === undefined) return fail("E_UNAVAILABLE", `${name} is not available in this build yet (M4)`);
    try {
      const call = { ...binding, toolCallId: req.p.tool_call_id };
      const r = await handler(this.deps, args as Readonly<Record<string, unknown>>, call);
      return { ok: true, r };
    } catch (err) {
      if (err instanceof PpError) return { ok: false, e: err.toBody() };
      throw err;
    }
  }
}

// Registration point for the role tools (M3-2, 04 §1, 03 §2.3): one `pi.registerTool` per name in
// `welcome.tool_names`, each a thin `req` over `ctx.channel` with `ctx.welcome.limits` timeouts. Tools the role does
// not have are not registered; projectd authorizes every request again by the stream's bound role (03 §2.3).

import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import {
  type ErrorBody,
  errorBody,
  isToolName,
  ROLE_TOOLS,
  TOOLS,
  type ToolName,
  type ToolRole,
  type ToolReqParams,
  toolErrorText,
} from "@pp/protocol";
import { Value } from "typebox/value";
import type { PackageContext } from "../context.ts";

export type ToolDetails = { ok: true; r: unknown } | { ok: false; e: ErrorBody };

export function toolRole(welcome: PackageContext["welcome"]): ToolRole {
  if (welcome.role === "coordinator") return "coordinator";
  if (welcome.thread_type === undefined) throw new Error("pi-projects: welcome for a thread has no thread_type");
  return welcome.thread_type;
}

/**
 * Throws on a name that is not a role tool of this role: a `welcome` that disagrees with 03 §2.3 is a projectd bug,
 * and failing the extension load surfaces it as `launch_rejected` instead of a child with the wrong tools.
 */
export function registerRoleTools(ctx: PackageContext): void {
  const role = toolRole(ctx.welcome);
  const allowed: readonly string[] = ROLE_TOOLS[role];
  const names: ToolName[] = [];
  for (const name of ctx.welcome.tool_names) {
    // `bash` is the package's override (src/bash), registered there; only a `code` thread may be told to have it.
    if (name === "bash") {
      if (role !== "code") throw new Error(`pi-projects: bash is not a ${role} tool (03 §2.3)`);
      continue;
    }
    if (!isToolName(name)) throw new Error(`pi-projects: welcome names unknown tool ${name}`);
    if (!allowed.includes(name)) throw new Error(`pi-projects: ${name} is not a ${role} tool (03 §2.3)`);
    if (!names.includes(name)) names.push(name);
  }
  for (const name of names) {
    const spec = TOOLS[name];
    ctx.pi.registerTool({
      name,
      label: name,
      description: spec.description,
      parameters: spec.args,
      // The signal is not forwarded: once sent, the call belongs to projectd, and operation identity makes a retry
      // after an abort safe (02 §2).
      // Terminal tools also carry the raw arguments (S21, D81): pi coerces a copy before `execute`, and projectd
      // validates what the model actually sent (03 §2.4). Only terminal ones: `files_put` content would double.
      execute: (toolCallId, params) =>
        callTool(ctx, name, toolCallId, params, spec.terminal ? ctx.batch.rawArgs(toolCallId) : undefined),
    });
  }
}

/**
 * Forwards one call (04 §2 `req m=<tool>`) and maps the answer to a pi tool result. `rawArgs` is the S21 fallback
 * (D81), read from the `message_end` the hooks cache.
 */
export async function callTool(
  ctx: PackageContext,
  name: ToolName,
  toolCallId: string,
  args: unknown,
  rawArgs?: unknown,
): Promise<AgentToolResult<ToolDetails>> {
  const spec = TOOLS[name];
  const limits = ctx.welcome.limits;
  const timeoutMs = limits.req_timeout_ms_by_method[name] ?? limits.req_timeout_ms;
  const p: ToolReqParams = { tool_call_id: toolCallId, args };
  if (rawArgs !== undefined) p.raw_args = rawArgs;
  const res = await ctx.channel.request(name, p, timeoutMs);
  if (!res.ok) return errorResult(res.e);
  if (!Value.Check(spec.result, res.r)) {
    ctx.log("error", "invalid role-tool result from projectd", { tool: name, tool_call_id: toolCallId });
    return errorResult(errorBody("E_INTERNAL", `projectd returned an invalid ${name} result`));
  }
  if (spec.acks) ctx.run.setUnacked((res.r as { unacked: string[] }).unacked);
  const result: AgentToolResult<ToolDetails> = {
    content: [{ type: "text", text: JSON.stringify(res.r) }],
    details: { ok: true, r: res.r },
  };
  if (spec.terminal) result.terminate = true;
  return result;
}

function errorResult(e: ErrorBody): AgentToolResult<ToolDetails> {
  return { content: [{ type: "text", text: toolErrorText(e) }], details: { ok: false, e }, isError: true };
}

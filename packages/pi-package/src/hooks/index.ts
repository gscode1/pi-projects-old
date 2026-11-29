// The package hooks (03 §2.2): batch rule and post-terminal block (D21, D81), the raw-args cache (S21), compaction
// cancel for the coordinator (D14), the nudge (D1), the fetch-to-shell check (D74) and the path guard (D91). The
// nudge is help, not authority: projectd's settle check decides every run end (01 §4).

import { homedir } from "node:os";
import { type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import type { RunLabelPayload } from "@pp/protocol";
import type { PackageContext } from "../context.ts";
import { type BatchState, isTerminalTool, toolCallsOf } from "./batch.ts";
import { commandHash, FETCH_TO_SHELL_REASON, fetchHost, isFetchToShell } from "./fetch-to-shell.ts";
import { nudgeText } from "./nudge.ts";
import { guardRoots, isProtectedCall, PATH_GUARD_REASON } from "./path-guard.ts";

export function installHooks(ctx: PackageContext): void {
  const { pi, channel, batch, run } = ctx;
  const coordinator = ctx.welcome.role === "coordinator";
  const label = (p: RunLabelPayload) => channel.event("run_label", p);
  let nudged = false;
  const home = homedir();
  const roots = guardRoots(getAgentDir(), home);

  pi.on("message_end", (event) => {
    const calls = toolCallsOf(event.message);
    if (calls !== undefined) batch.setBatch(calls);
  });

  pi.on("tool_call", (event, ectx) => {
    const id = event.toolCallId;
    if (!batch.has(id)) refreshFromSession(batch, ectx, id);
    const reason = batch.check(event.toolName, id);
    if (reason !== undefined) {
      label({ kind: "terminal_reject", tool_call_id: id });
      return { block: true, reason, terminate: true };
    }
    if (isProtectedCall({ toolName: event.toolName, input: event.input, cwd: ectx.cwd, home }, roots)) {
      return { block: true, reason: PATH_GUARD_REASON };
    }
    if (event.toolName === "bash") {
      const command = (event.input as { command?: unknown }).command;
      if (typeof command === "string" && isFetchToShell(command)) {
        const host = fetchHost(command);
        label({
          kind: "fetch_to_shell",
          tool_call_id: id,
          command_hash: commandHash(command),
          ...(host === undefined ? {} : { host }),
        });
        return { block: true, reason: FETCH_TO_SHELL_REASON };
      }
    }
    return undefined;
  });

  pi.on("tool_result", (event) => {
    if (!event.isError && isTerminalTool(event.toolName)) batch.accept(event.toolCallId);
    return undefined;
  });

  // Once per run. Not `agent_start`: pi emits it again for every continuation, the nudge's own included, so a reset
  // there would nudge forever. Aborted runs never reach `agent_before_settle` (#36); projectd covers them. After an
  // error stop a continuation would hide the provider error from projectd's classification (01 §3.6, K8) and repeat
  // a request that just failed (an overflow, S13), so the nudge is skipped then too.
  pi.on("agent_before_settle", (event) => {
    if (nudged || batch.terminalAccepted || event.outcome === "error") return undefined;
    const unacked = run.unacked;
    if (coordinator && unacked.length === 0) return undefined;
    nudged = true;
    label({ kind: "nudge_fired" });
    const content = nudgeText(
      coordinator ? { role: "coordinator", unacked, delivered: run.delivered } : { role: "thread" },
    );
    return {
      entries: [...event.entries, { type: "custom_message" as const, customType: "pp-nudge", content, display: false }],
      continue: true,
    };
  });

  pi.on("agent_settled", () => {
    nudged = false;
    batch.reset();
  });

  if (coordinator) {
    // Every reason, manual included: the coordinator's context is rotated by projectd (01 K5), never compacted.
    pi.on("session_before_compact", (event) => {
      channel.event("compaction_blocked", { reason: event.reason });
      return { cancel: true };
    });
  }
}

/**
 * Fallback when the cached `message_end` does not hold the call: pi drains its events before `tool_call`, so the
 * session is current through the tool-calling message (extensions.md "tool_call").
 */
function refreshFromSession(batch: BatchState, ectx: ExtensionContext, toolCallId: string): void {
  const branch = ectx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry?.type !== "message") continue;
    const calls = toolCallsOf(entry.message);
    if (calls === undefined) continue;
    if (calls.has(toolCallId)) batch.setBatch(calls);
    return;
  }
}

// Test-only pi extension, loaded with `-e` by test builds only (D53, D232): fault injection into a real model's run.
//
// What it does comes from the plan in the child's agent dir (placement.ts); without one it is inert.
// - Tool rules hook pi's `tool_call` and `tool_result`: the n-th call of a tool never returns (until pi aborts it), or
//   the child kills itself with SIGKILL, which is `kill -9` of a pi child mid-run.
// - Provider rules redirect the active model's provider to a local proxy (proxy.ts) the moment the first event shows
//   which provider that is, so the real provider, with its credentials and models, answers every request the plan
//   leaves alone.
// Counters persist across respawns (placement.ts), so a rule fires once per owner, not once per child.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { type ChaosPlan, parsePlanJson, providerAction, toolMatches } from "./plan.ts";
import { bump, LOG_FILE, PLAN_FILE, STATE_FILE } from "./placement.ts";
import { type ChaosProxy, startChaosProxy } from "./proxy.ts";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ pp-chaos/index");

/** Resolves when `signal` aborts; never, without one (the child is killed instead). */
function untilAborted(signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal === undefined) return;
    if (signal.aborted) return resolve();
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

export default function ppChaos(pi: ExtensionAPI): void {
  const agentDir = getAgentDir();
  const planPath = join(agentDir, PLAN_FILE);
  if (!existsSync(planPath)) return;
  const plan: ChaosPlan = parsePlanJson(readFileSync(planPath, "utf8"));
  const statePath = join(agentDir, STATE_FILE);
  const log = (rec: Record<string, unknown>) => appendFileSync(join(agentDir, LOG_FILE), `${JSON.stringify(rec)}\n`);

  const toolRules = plan.rules.flatMap((r, index) => ("tool" in r ? [{ r, index }] : []));
  if (toolRules.length > 0) {
    // `before` rules count at `tool_call`, `after` rules at `tool_result`: each rule's own count is its trigger.
    pi.on("tool_call", async (event, ctx) => {
      for (const { r, index } of toolRules) {
        if (r.phase === "after" || !toolMatches(r, event.toolName)) continue;
        const n = bump(statePath, `tool:${index}`);
        if (n !== r.at) continue;
        log({ rule: index, action: r.action, tool: event.toolName, call: event.toolCallId, n });
        if (r.action === "kill") process.kill(process.pid, "SIGKILL");
        await untilAborted(ctx.signal);
        return { block: true, reason: "pp-chaos: the hung call was aborted" };
      }
      return undefined;
    });
    pi.on("tool_result", (event) => {
      for (const { r, index } of toolRules) {
        if (r.phase !== "after" || !toolMatches(r, event.toolName)) continue;
        const n = bump(statePath, `tool:${index}`);
        if (n !== r.at) continue;
        log({ rule: index, action: r.action, tool: event.toolName, call: event.toolCallId, n, phase: "after" });
        process.kill(process.pid, "SIGKILL");
      }
      return undefined;
    });
  }

  if (plan.rules.some((r) => "provider" in r)) {
    let installing: Promise<ChaosProxy | undefined> | undefined;
    const install = (ctx: ExtensionContext): void => {
      const model = ctx.model;
      if (installing !== undefined || model === undefined || typeof model.baseUrl !== "string") return;
      installing = startChaosProxy({
        upstreamBaseUrl: model.baseUrl,
        decide: () => {
          const n = bump(statePath, "request");
          const d = providerAction(plan, n);
          if (d !== undefined) log({ provider: model.provider, request: n, ...d });
          return d;
        },
      }).then((proxy) => {
        // Only the endpoint changes: the provider keeps its models, credentials and API implementation.
        pi.registerProvider(model.provider, { baseUrl: proxy.baseUrl });
        return proxy;
      });
    };
    pi.on("session_start", (_e, ctx) => install(ctx));
    pi.on("before_agent_start", (_e, ctx) => {
      install(ctx);
      // The first request must not leave before the redirect is in place.
      return installing?.then(() => undefined);
    });
    pi.on("session_shutdown", async () => {
      await (await installing)?.close();
    });
  }
}

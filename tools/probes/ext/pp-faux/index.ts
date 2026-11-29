// pp-faux prototype (D78, 04 §8.2, 06 §2.1). Test-only pi extension: registers a provider with pi.registerProvider and
// its own streamSimple. The script and the cursor live in the child's agent dir, so a respawn continues the script.
// Normal steps are streamed by pi-ai's faux core; pp-faux writes the scripted usage/cost onto the final message
// (the core replaces usage with an estimate and zero cost) and implements hang, hang_after, malformed and error.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AssistantMessage,
  createAssistantMessageEventStream,
  createFauxCore,
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";

type ScriptUsage = { input: number; output: number; cacheRead?: number; cacheWrite?: number; cost?: number };
export type ToolStep = { name: string; args: Parameters<typeof fauxToolCall>[1]; id: string };
export type Step =
  | { text: string; thinking?: string; usage?: ScriptUsage; tps?: number }
  | { tools: ToolStep[]; text?: string; usage?: ScriptUsage; tps?: number }
  | { hang: true }
  | { hang_after: number }
  | { malformed: true }
  | { error: number; message?: string; usage?: ScriptUsage }
  | { overflow: true }
  | { length_stop: true; usage?: ScriptUsage };
export type Script = {
  provider?: string;
  model?: {
    id?: string;
    contextWindow?: number;
    maxTokens?: number;
    cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  };
  steps: Step[];
};
type OAuthStub = { url: string };

const API = "pp-faux-api";

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function waitAbort(signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (!signal) return; // no signal: hang forever (the process is killed)
    if (signal.aborted) return resolve();
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

function scriptedUsage(u: ScriptUsage) {
  const cacheRead = u.cacheRead ?? 0;
  const cacheWrite = u.cacheWrite ?? 0;
  const total = u.cost ?? 0;
  return {
    input: u.input,
    output: u.output,
    cacheRead,
    cacheWrite,
    totalTokens: u.input + u.output + cacheRead + cacheWrite,
    cost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total },
  };
}

export default function ppFaux(pi: ExtensionAPI) {
  const agentDir = getAgentDir();
  const scriptPath = join(agentDir, "faux-script.json");
  const cursorPath = join(agentDir, "faux-cursor");
  const callsPath = join(agentDir, "faux-calls.jsonl");
  const script: Script = existsSync(scriptPath) ? readJson<Script>(scriptPath) : { steps: [] };
  const provider = script.provider ?? "pp-faux";
  const modelDef = {
    id: script.model?.id ?? "faux-1",
    name: "pp-faux model",
    reasoning: false,
    input: ["text"] as ("text" | "image")[],
    cost: script.model?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: script.model?.contextWindow ?? 128000,
    maxTokens: script.model?.maxTokens ?? 16384,
  };
  const core = createFauxCore({ api: API, provider, models: [modelDef] });

  const nextStep = (): { index: number; step: Step | undefined } => {
    const index = existsSync(cursorPath) ? Number.parseInt(readFileSync(cursorPath, "utf8").trim() || "0", 10) : 0;
    writeFileSync(cursorPath, String(index + 1));
    return { index, step: script.steps[index] };
  };

  const streamSimple = (
    model: Parameters<typeof core.streamSimple>[0],
    context: Parameters<typeof core.streamSimple>[1],
    options: Parameters<typeof core.streamSimple>[2],
  ) => {
    const outer = createAssistantMessageEventStream();
    const { index, step } = nextStep();
    const lastUser = [...context.messages].reverse().find((m) => m.role === "user");
    appendFileSync(
      callsPath,
      `${JSON.stringify({ index, at: Date.now(), apiKey: options?.apiKey ?? null, messages: context.messages.length, lastUserText: lastUser ? JSON.stringify(lastUser.content).slice(0, 400) : null })}\n`,
    );
    const base = (): AssistantMessage => ({
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: scriptedUsage({ input: 0, output: 0 }),
      stopReason: "stop",
      timestamp: Date.now(),
    });

    void (async () => {
      try {
        if (!step) {
          const m = {
            ...base(),
            stopReason: "error" as const,
            errorMessage: `pp-faux: script exhausted at step ${index}`,
          };
          outer.push({ type: "error", reason: "error", error: m });
          outer.end(m);
          return;
        }
        if ("hang" in step) {
          outer.push({ type: "start", partial: base() });
          await waitAbort(options?.signal);
          const m = { ...base(), stopReason: "aborted" as const, errorMessage: "Request was aborted" };
          outer.push({ type: "error", reason: "aborted", error: m });
          outer.end(m);
          return;
        }
        if ("hang_after" in step) {
          const partial = { ...base(), content: [fauxText("")] };
          outer.push({ type: "start", partial: base() });
          outer.push({ type: "text_start", contentIndex: 0, partial });
          for (let i = 0; i < step.hang_after; i++) {
            await sleep(5);
            outer.push({ type: "text_delta", contentIndex: 0, delta: "x", partial });
          }
          await waitAbort(options?.signal);
          const m = { ...base(), stopReason: "aborted" as const, errorMessage: "Request was aborted" };
          outer.push({ type: "error", reason: "aborted", error: m });
          outer.end(m);
          return;
        }
        if ("malformed" in step) {
          // A sequence no provider may emit: a delta for a content block that was never started, then the
          // stream ends without a done/error event. How pi classifies it is an S1 result.
          outer.push({ type: "start", partial: base() });
          outer.push({ type: "text_delta", contentIndex: 7, delta: "??", partial: base() });
          outer.end();
          return;
        }
        if ("error" in step) {
          const m = {
            ...base(),
            stopReason: "error" as const,
            errorMessage: step.message ?? `${step.error} status code: pp-faux scripted provider error`,
            usage: scriptedUsage(step.usage ?? { input: 0, output: 0 }),
          };
          outer.push({ type: "start", partial: base() });
          outer.push({ type: "error", reason: "error", error: m });
          outer.end(m);
          return;
        }
        if ("overflow" in step) {
          const m = {
            ...base(),
            stopReason: "error" as const,
            errorMessage: "prompt is too long: 999999 tokens > 1000 maximum",
          };
          outer.push({ type: "start", partial: base() });
          outer.push({ type: "error", reason: "error", error: m });
          outer.end(m);
          return;
        }
        if ("length_stop" in step) {
          const m = {
            ...base(),
            stopReason: "length" as const,
            usage: scriptedUsage(step.usage ?? { input: 0, output: 0 }),
          };
          outer.push({ type: "start", partial: base() });
          outer.push({ type: "done", reason: "length", message: m });
          outer.end(m);
          return;
        }
        // Normal step: the faux core streams it; we patch usage on the final message.
        const content = [] as Parameters<typeof fauxAssistantMessage>[0] & unknown[];
        if ("thinking" in step && step.thinking) content.push(fauxThinking(step.thinking));
        if (step.text) content.push(fauxText(step.text));
        if ("tools" in step) for (const t of step.tools) content.push(fauxToolCall(t.name, t.args, { id: t.id }));
        const msg = fauxAssistantMessage(content, { stopReason: "tools" in step ? "toolUse" : "stop" });
        core.setResponses([msg]);
        const inner = core.streamSimple(model, context, options);
        const usage = step.usage ? scriptedUsage(step.usage) : undefined;
        for await (const ev of inner) {
          if (step.tps) await sleep(1000 / step.tps);
          if (ev.type === "done" && usage) {
            const message = { ...ev.message, usage };
            outer.push({ ...ev, message });
          } else if (ev.type === "error" && usage) {
            outer.push({ ...ev, error: { ...ev.error, usage } });
          } else {
            outer.push(ev);
          }
        }
        const final = await inner.result();
        outer.end(usage ? { ...final, usage } : final);
      } catch (error) {
        const m = {
          ...base(),
          stopReason: "error" as const,
          errorMessage: error instanceof Error ? error.message : String(error),
        };
        outer.push({ type: "error", reason: "error", error: m });
        outer.end(m);
      }
    })();
    return outer;
  };

  const oauthPath = join(agentDir, "oauth-stub.json");
  const oauthStub = existsSync(oauthPath) ? readJson<OAuthStub>(oauthPath) : undefined;
  const refreshLog = join(agentDir, "oauth-refresh.jsonl");

  pi.registerProvider(provider, {
    name: "pp-faux",
    api: API,
    baseUrl: "http://127.0.0.1:9",
    ...(oauthStub
      ? {
          oauth: {
            name: "pp-faux stub OAuth",
            async login() {
              throw new Error("pp-faux stub: login is not supported");
            },
            async refreshToken(
              credentials: { refresh: string; access: string; expires: number },
              signal?: AbortSignal,
            ) {
              const res = await fetch(`${oauthStub.url}/token`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ refresh: credentials.refresh, pid: process.pid }),
                signal,
              });
              const body = (await res.json()) as {
                refresh?: string;
                access?: string;
                expires_in_ms?: number;
                error?: string;
              };
              appendFileSync(
                refreshLog,
                `${JSON.stringify({ pid: process.pid, at: Date.now(), status: res.status, sent: credentials.refresh, body })}\n`,
              );
              if (!res.ok || !body.refresh || !body.access)
                throw new Error(`stub refresh failed: ${res.status} ${body.error ?? ""}`);
              return {
                refresh: body.refresh,
                access: body.access,
                expires: Date.now() + (body.expires_in_ms ?? 3_600_000),
              };
            },
            getApiKey(credentials: { access: string }) {
              return credentials.access;
            },
          },
        }
      : { apiKey: "pp-faux-key" }),
    models: [modelDef],
    streamSimple,
  } as Parameters<ExtensionAPI["registerProvider"]>[1]);
}

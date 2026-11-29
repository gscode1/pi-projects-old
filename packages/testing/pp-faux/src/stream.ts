// Test-only module, never in a release bundle.
//
// pp-faux's own streamSimple (D78, 04 §8.2). Normal steps are streamed by pi-ai's faux core; pp-faux writes the
// scripted usage and cost onto the final message (the core replaces usage with an estimate and zero cost) and
// implements hang, hang_after, malformed, error and length itself on pi-ai's event stream.
import {
  type AssistantMessage,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  createFauxCore,
  fauxAssistantMessage,
  type FauxContentBlock,
  fauxText,
  fauxThinking,
  fauxToolCall,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { Script, Step, Usage } from "./script.ts";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ pp-faux/stream");

export const FAUX_API = "pp-faux-api";
export const DEFAULT_PROVIDER = "pp-faux";
export const DEFAULT_MODEL = "faux-1";

/** One provider call, as written to the call log (tests count calls and inspect what the child sent). */
export type CallRecord = { index: number; messages: number; lastUserText: string | null };

export type FauxStreamDeps = {
  script: Script;
  /** Returns the step index for this call and advances the cursor; called once per provider call, at its start. */
  takeIndex: () => number;
  onCall?: (rec: CallRecord) => void;
};

export type StreamSimple = (
  model: Model<string>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

export function modelDefinition(script: Script) {
  return {
    id: script.model?.id ?? DEFAULT_MODEL,
    name: "pp-faux model",
    reasoning: false,
    input: ["text"] as ("text" | "image")[],
    cost: script.model?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: script.model?.contextWindow ?? 128_000,
    maxTokens: script.model?.maxTokens ?? 16_384,
  };
}

function scriptedUsage(u: Usage): AssistantMessage["usage"] {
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

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Resolves when the signal aborts; without a signal it never resolves (the child is killed instead). */
function aborted(signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal === undefined) return;
    if (signal.aborted) return resolve();
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

function lastUserText(context: TranscriptContext): string | null {
  const m = [...context.messages].reverse().find((x) => x.role === "user");
  return m === undefined ? null : JSON.stringify(m.content).slice(0, 2000);
}

export function createFauxStream(deps: FauxStreamDeps): StreamSimple {
  const provider = deps.script.provider ?? DEFAULT_PROVIDER;
  const models = [modelDefinition(deps.script)];

  return (model, context, options) => {
    const out = createAssistantMessageEventStream();
    const index = deps.takeIndex();
    deps.onCall?.({ index, messages: context.messages.length, lastUserText: lastUserText(context) });
    const step = deps.script.steps[index];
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
    const fail = (m: AssistantMessage, reason: "error" | "aborted") => {
      out.push({ type: "error", reason, error: m });
      out.end(m);
    };
    const abortedMessage = (): AssistantMessage => ({
      ...base(),
      stopReason: "aborted",
      errorMessage: "Request was aborted",
    });

    const run = async (s: Step | undefined): Promise<void> => {
      if (s === undefined) {
        out.push({ type: "start", partial: base() });
        return fail(
          { ...base(), stopReason: "error", errorMessage: `pp-faux: script exhausted at step ${index}` },
          "error",
        );
      }
      switch (s.kind) {
        case "hang":
          out.push({ type: "start", partial: base() });
          await aborted(options?.signal);
          return fail(abortedMessage(), "aborted");
        case "hang_after": {
          const partial = { ...base(), content: [fauxText("")] };
          out.push({ type: "start", partial: base() });
          out.push({ type: "text_start", contentIndex: 0, partial });
          for (let i = 0; i < s.n; i++) {
            await sleep(5);
            out.push({ type: "text_delta", contentIndex: 0, delta: "x", partial });
          }
          await aborted(options?.signal);
          return fail(abortedMessage(), "aborted");
        }
        case "malformed":
          // A delta for a content block that was never started, then the stream ends without done/error.
          out.push({ type: "start", partial: base() });
          out.push({ type: "text_delta", contentIndex: 7, delta: "??", partial: base() });
          out.end();
          return;
        case "error":
          out.push({ type: "start", partial: base() });
          return fail(
            {
              ...base(),
              stopReason: "error",
              errorMessage: s.message ?? `${s.status} status code: pp-faux scripted provider error`,
              usage: scriptedUsage(s.usage ?? { input: 0, output: 0 }),
            },
            "error",
          );
        case "length": {
          const m: AssistantMessage = {
            ...base(),
            content: s.text === undefined ? [] : [fauxText(s.text)],
            stopReason: "length",
            usage: scriptedUsage(s.usage ?? { input: 0, output: 0 }),
          };
          out.push({ type: "start", partial: base() });
          out.push({ type: "done", reason: "length", message: m });
          out.end(m);
          return;
        }
        case "text":
        case "tools": {
          const content: FauxContentBlock[] = [];
          if (s.thinking !== undefined) content.push(fauxThinking(s.thinking));
          if (s.text !== undefined) content.push(fauxText(s.text));
          if (s.kind === "tools") for (const c of s.calls) content.push(fauxToolCall(c.name, c.args, { id: c.id }));
          // A fresh core per call: the pacing (tps) is a core option, and no state carries between calls.
          const core = createFauxCore({
            api: FAUX_API,
            provider,
            models,
            ...(s.tps === undefined ? {} : { tokensPerSecond: s.tps }),
          });
          core.setResponses([fauxAssistantMessage(content, { stopReason: s.kind === "tools" ? "toolUse" : "stop" })]);
          const inner = core.streamSimple(model, context, options);
          const u = s.usage === undefined ? undefined : scriptedUsage(s.usage);
          for await (const ev of inner) {
            if (u !== undefined && ev.type === "done") out.push({ ...ev, message: { ...ev.message, usage: u } });
            else if (u !== undefined && ev.type === "error") out.push({ ...ev, error: { ...ev.error, usage: u } });
            else out.push(ev);
          }
          const final = await inner.result();
          out.end(u === undefined ? final : { ...final, usage: u });
          return;
        }
      }
    };

    run(step).catch((e: unknown) =>
      fail({ ...base(), stopReason: "error", errorMessage: e instanceof Error ? e.message : String(e) }, "error"),
    );
    return out;
  };
}

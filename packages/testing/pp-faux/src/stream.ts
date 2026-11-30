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
import type { ExpectPredicates, Script, Step, Usage } from "./script.ts";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ pp-faux/stream");

export const FAUX_API = "pp-faux-api";
export const DEFAULT_PROVIDER = "pp-faux";
export const DEFAULT_MODEL = "faux-1";

/** One provider call, as written to the call log (tests count calls and inspect what the child sent). */
export type CallRecord = {
  index: number;
  messages: number;
  lastUserText: string | null;
  /** Set when an `expect(...)` step this call reached did not hold (06 §2.1): what failed. */
  expect_failed?: string;
};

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

/** pi's compaction prompt (`SUMMARIZATION_SYSTEM_PROMPT`) names this role. */
const SUMMARIZER_MARK = "context summarization assistant";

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

/** `<event id=… origin=…>` blocks of projectd's coordinator prompts (projectd/src/coord/prompt.ts), newest prompt only. */
const EVENT_TAG = /<event ([^>]*)>/g;
const attr = (tag: string, name: string): string | undefined => new RegExp(`(?:^| )${name}="([^"]*)"`).exec(tag)?.[1];

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b: unknown) => (typeof b === "object" && b !== null && "text" in b ? String(b.text) : ""))
    .join("\n");
}

/** The ids and origins of the events in the newest message that delivers any (a dispatch or a K4b re-prompt). */
export function deliveredEvents(context: TranscriptContext): DeliveredEvent[] {
  for (const m of [...context.messages].reverse()) {
    if (m.role !== "user") continue;
    const found = [...messageText(m.content).matchAll(EVENT_TAG)].flatMap((x) => {
      const id = attr(x[1] ?? "", "id");
      const origin = attr(x[1] ?? "", "origin");
      if (id === undefined || origin === undefined) return [];
      const message = attr(x[1] ?? "", "message");
      return [message === undefined ? { id, origin } : { id, origin, message }];
    });
    if (found.length > 0) return found;
  }
  return [];
}

/** `message` is the operator message's own id (the `message="…"` attribute of an `operator_message` event, D206). */
export type DeliveredEvent = { id: string; origin: string; message?: string };

/**
 * The system prompt as the model gets it: each system message's text, then its named sections as `<name>…</name>`
 * (pi renders a section that way; a later message replaces a section by name and `null` removes it).
 */
export function systemPromptText(context: TranscriptContext): string {
  const sections = new Map<string, string>();
  const parts: string[] = [];
  for (const m of context.messages) {
    if (m.role !== "system") continue;
    parts.push(messageText(m.content));
    for (const [name, body] of Object.entries(m.sections ?? {})) {
      if (body === null) sections.delete(name);
      else sections.set(name, body);
    }
  }
  for (const [name, body] of sections) parts.push(`<${name}>\n${body}\n</${name}>`);
  return parts.join("\n\n");
}

/** The text of the tool results after the newest assistant message: what the model just got back. */
function latestToolResults(context: TranscriptContext): string {
  const out: string[] = [];
  for (const m of [...context.messages].reverse()) {
    if (m.role === "assistant") break;
    if (m.role === "toolResult") out.push(messageText(m.content));
  }
  return out.join("\n");
}

/** The newest user message's text: the prompt projectd sent last. */
function promptText(context: TranscriptContext): string {
  const m = [...context.messages].reverse().find((x) => x.role === "user");
  return m === undefined ? "" : messageText(m.content);
}

/** The predicates of an `expect(...)` step that do not hold for `context`, one line each (empty: all hold). */
export function expectFailures(p: ExpectPredicates, context: TranscriptContext): string[] {
  const out: string[] = [];
  const prompt = promptText(context);
  for (const s of p.prompt_contains ?? []) {
    if (!prompt.includes(s)) out.push(`prompt_contains ${JSON.stringify(s)}`);
  }
  for (const s of p.prompt_lacks ?? []) {
    if (prompt.includes(s)) out.push(`prompt_lacks ${JSON.stringify(s)}`);
  }
  for (const id of p.prompt_lists_completed_calls ?? []) {
    if (!prompt.includes(id)) out.push(`prompt_lists_completed_calls ${JSON.stringify(id)}`);
  }
  const system = systemPromptText(context);
  for (const s of p.system_prompt_contains ?? []) {
    if (!system.includes(s)) out.push(`system_prompt_contains ${JSON.stringify(s)}`);
  }
  for (const s of p.system_prompt_lacks ?? []) {
    if (system.includes(s)) out.push(`system_prompt_lacks ${JSON.stringify(s)}`);
  }
  const results = latestToolResults(context);
  for (const s of p.tool_result_contains ?? []) {
    if (!results.includes(s)) out.push(`tool_result_contains ${JSON.stringify(s)}`);
  }
  const d = p.delivered_event_ids;
  if (d !== undefined) {
    const events = deliveredEvents(context);
    const got = (xs: readonly unknown[]) => JSON.stringify(xs);
    if (d.count !== undefined && events.length !== d.count) {
      out.push(`delivered_event_ids.count ${d.count}, got ${events.length}`);
    }
    const origins = events.map((e) => e.origin);
    if (d.origins !== undefined && got(origins) !== got(d.origins)) {
      out.push(`delivered_event_ids.origins ${got(d.origins)}, got ${got(origins)}`);
    }
    const ids = events.map((e) => e.id);
    if (d.equals !== undefined && got(ids) !== got(d.equals)) {
      out.push(`delivered_event_ids.equals ${got(d.equals)}, got ${got(ids)}`);
    }
  }
  return out;
}

/**
 * Tool-call args may name delivered ids, which projectd only assigns at run time: a string value that is exactly
 * `$delivered` (every id), `$delivered:operator`, `$delivered:other` (arrays) or `$delivered.<n>` (one id) is replaced
 * from the newest delivering prompt. `$message` (the first operator message's id) and `$message.<n>` do the same for
 * the operator message ids a live projectd assigns, which `memory_set` takes as `source_id` (D206). Test-only: lets a
 * static script ack, or cite, what a live projectd delivered.
 */
export function resolveDelivered(args: unknown, events: readonly DeliveredEvent[]): unknown {
  if (typeof args === "string") {
    if (args === "$delivered") return events.map((e) => e.id);
    if (args === "$delivered:operator") return events.filter((e) => e.origin === "operator").map((e) => e.id);
    if (args === "$delivered:other") return events.filter((e) => e.origin !== "operator").map((e) => e.id);
    const n = /^\$delivered\.(\d+)$/.exec(args);
    if (n !== null) return events[Number(n[1])]?.id ?? args;
    const messages = events.flatMap((e) => (e.message === undefined ? [] : [e.message]));
    if (args === "$message") return messages[0] ?? args;
    const m = /^\$message\.(\d+)$/.exec(args);
    if (m !== null) return messages[Number(m[1])] ?? args;
    return args;
  }
  if (Array.isArray(args)) return args.map((a) => resolveDelivered(a, events));
  if (typeof args === "object" && args !== null) {
    return Object.fromEntries(Object.entries(args).map(([k, v]) => [k, resolveDelivered(v, events)]));
  }
  return args;
}

export function createFauxStream(deps: FauxStreamDeps): StreamSimple {
  const provider = deps.script.provider ?? DEFAULT_PROVIDER;
  const models = [modelDefinition(deps.script)];

  return (model, context, options) => {
    const out = createAssistantMessageEventStream();
    // pi's own compaction summary call (a thread's auto-compaction, S18b) is not a scripted turn: it gets a fixed
    // summary and leaves the cursor alone, so the script's steps still line up with the runs.
    const summary = systemPromptText(context).includes(SUMMARIZER_MARK);
    // `expect(...)` steps are checks, not responses: each one this call reaches is checked and passed over.
    let index = summary ? -1 : deps.takeIndex();
    let step: Step | undefined = summary
      ? { kind: "text", text: "## Summary\npp-faux compaction summary." }
      : deps.script.steps[index];
    let failed: string | undefined;
    while (step?.kind === "expect" && failed === undefined) {
      const f = expectFailures(step.predicates, context);
      if (f.length > 0) failed = `step ${index}: ${f.join("; ")}`;
      else {
        index = deps.takeIndex();
        step = deps.script.steps[index];
      }
    }
    const rec: CallRecord = { index, messages: context.messages.length, lastUserText: lastUserText(context) };
    if (failed !== undefined) rec.expect_failed = failed;
    deps.onCall?.(rec);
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
      if (failed !== undefined) {
        // A 4xx text, so pi-ai does not retry it: the run ends with the failure as its error stop.
        out.push({ type: "start", partial: base() });
        return fail(
          { ...base(), stopReason: "error", errorMessage: `400 status code: pp-faux expect failed at ${failed}` },
          "error",
        );
      }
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
        case "expect":
          throw new Error("pp-faux: an expect step reached the stream"); // the loop above passes or fails each one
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
          if (s.kind === "tools") {
            const delivered = deliveredEvents(context);
            for (const c of s.calls) {
              const args = resolveDelivered(c.args, delivered) as typeof c.args;
              content.push(fauxToolCall(c.name, args, { id: c.id }));
            }
          }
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

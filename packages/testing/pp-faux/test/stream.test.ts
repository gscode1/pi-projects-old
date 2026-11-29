// M2-5 T1: pp-faux's streamSimple in-process, without pi: scripted usage on the final message, explicit tool-call
// ids, hang/hang_after on abort, malformed without a terminal event, error and length stops.
import type { AssistantMessageEvent, Model, TranscriptContext } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
  batch,
  error,
  hang,
  hang_after,
  length,
  malformed,
  type Script,
  slow,
  text,
  tool,
  usage,
} from "../src/script.ts";
import { type CallRecord, createFauxStream, FAUX_API, modelDefinition } from "../src/stream.ts";

const U = { input: 1234, output: 56, cacheRead: 7, cacheWrite: 8, cost: 0.0421 };

const model = (script: Script): Model<string> =>
  ({ ...modelDefinition(script), api: FAUX_API, provider: "pp-faux", baseUrl: "http://127.0.0.1:9" }) as Model<string>;
// pi-ai brands TranscriptContext (only its normalizeContext, not exported, builds one); the shape is what matters.
const context = (): TranscriptContext =>
  ({ messages: [{ role: "user", content: "go", timestamp: 0 }] }) as unknown as TranscriptContext;

function harness(script: Script) {
  let cursor = 0;
  const calls: CallRecord[] = [];
  const stream = createFauxStream({ script, takeIndex: () => cursor++, onCall: (r) => calls.push(r) });
  return { stream, calls, cursor: () => cursor, model: model(script) };
}

async function collect(s: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessageEvent[]> {
  const out: AssistantMessageEvent[] = [];
  for await (const ev of s) out.push(ev);
  return out;
}

describe("pp-faux stream", () => {
  it("writes scripted usage and cost onto the final message", async () => {
    const h = harness({ steps: [text("priced", { usage: U })] });
    const s = h.stream(h.model, context());
    const evs = await collect(s);
    const done = evs.at(-1);
    expect(done?.type).toBe("done");
    const msg = await s.result();
    expect(msg.usage).toEqual({
      input: 1234,
      output: 56,
      cacheRead: 7,
      cacheWrite: 8,
      totalTokens: 1305,
      cost: { input: 0.0421, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.0421 },
    });
    expect(done?.type === "done" && done.message.usage).toEqual(msg.usage);
    expect(msg.content).toEqual([{ type: "text", text: "priced" }]);
    expect(h.calls).toEqual([{ index: 0, messages: 1, lastUserText: '"go"' }]);
  });

  it("keeps explicit tool-call ids and stops with toolUse", async () => {
    const h = harness({ steps: [batch([tool("read", { path: "a" }, "r1"), tool("ls", {}, "l1")])] });
    const msg = await h.stream(h.model, context()).result();
    expect(msg.stopReason).toBe("toolUse");
    expect(msg.content.map((c) => (c.type === "toolCall" ? [c.id, c.name, c.arguments] : c.type))).toEqual([
      ["r1", "read", { path: "a" }],
      ["l1", "ls", {}],
    ]);
  });

  it("streams thinking before text, and slow() paces it", async () => {
    const h = harness({ steps: [slow(2000, text("after thought", { thinking: "hmm" }))] });
    const evs = await collect(h.stream(h.model, context()));
    const kinds = [...new Set(evs.map((e) => e.type))];
    expect(kinds).toEqual([
      "start",
      "thinking_start",
      "thinking_delta",
      "thinking_end",
      "text_start",
      "text_delta",
      "text_end",
      "done",
    ]);
  });

  it("hang() emits start and nothing else until the signal aborts", async () => {
    const h = harness({ steps: [hang()] });
    const ac = new AbortController();
    const s = h.stream(h.model, context(), { signal: ac.signal });
    const seen: string[] = [];
    const reading = (async () => {
      for await (const ev of s) seen.push(ev.type);
    })();
    await new Promise((r) => setTimeout(r, 50));
    expect(seen).toEqual(["start"]);
    ac.abort();
    await reading;
    expect(seen).toEqual(["start", "error"]);
    expect((await s.result()).stopReason).toBe("aborted");
  });

  it("hang_after(n) emits n text deltas, then waits for abort", async () => {
    const h = harness({ steps: [hang_after(3)] });
    const ac = new AbortController();
    const s = h.stream(h.model, context(), { signal: ac.signal });
    const seen: string[] = [];
    const reading = (async () => {
      for await (const ev of s) seen.push(ev.type);
    })();
    await new Promise((r) => setTimeout(r, 100));
    expect(seen).toEqual(["start", "text_start", "text_delta", "text_delta", "text_delta"]);
    ac.abort();
    await reading;
    expect(seen.at(-1)).toBe("error");
  });

  it("malformed() ends the stream without done or error", async () => {
    const h = harness({ steps: [malformed()] });
    const evs = await collect(h.stream(h.model, context()));
    expect(evs.map((e) => e.type)).toEqual(["start", "text_delta"]);
  });

  it("error(status) carries a status message pi-ai classifies, and scripted usage", async () => {
    const h = harness({
      steps: [error(429), usage({ input: 3, output: 0, cost: 0.5 }, error(400, { message: "bad" }))],
    });
    const a = await h.stream(h.model, context()).result();
    expect(a).toMatchObject({ stopReason: "error", errorMessage: "429 status code: pp-faux scripted provider error" });
    const b = await h.stream(h.model, context()).result();
    expect(b).toMatchObject({ stopReason: "error", errorMessage: "bad", usage: { input: 3, cost: { total: 0.5 } } });
  });

  it("length() stops with reason length", async () => {
    const h = harness({ steps: [length({ usage: { input: 10, output: 5 } })] });
    const evs = await collect(h.stream(h.model, context()));
    const last = evs.at(-1);
    expect(last?.type === "done" && [last.reason, last.message.usage.output]).toEqual(["length", 5]);
  });

  it("an exhausted script is a non-retryable error naming the step", async () => {
    const h = harness({ steps: [] });
    const msg = await h.stream(h.model, context()).result();
    expect(msg).toMatchObject({ stopReason: "error", errorMessage: "pp-faux: script exhausted at step 0" });
  });

  it("takes exactly one cursor step per call", async () => {
    const h = harness({ steps: [text("a"), text("b")] });
    await h.stream(h.model, context()).result();
    const b = await h.stream(h.model, context()).result();
    expect(b.content).toEqual([{ type: "text", text: "b" }]);
    expect(h.cursor()).toBe(2);
  });
});

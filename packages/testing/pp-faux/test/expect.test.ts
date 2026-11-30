// M4-7 T1: pp-faux's `expect(...)` steps (06 §2.1, 04 §8.2): a declarative predicate set checked against the provider
// call that reaches it. Passing checks are skipped over in the same call; a failing one ends the call with a
// non-retryable error naming the predicate and marks the call record.
import type { Model, TranscriptContext } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { expectPrompt, parseScript, type Script, text } from "../src/script.ts";
import { type CallRecord, createFauxStream, expectFailures, FAUX_API, modelDefinition } from "../src/stream.ts";

const model = (script: Script): Model<string> =>
  ({ ...modelDefinition(script), api: FAUX_API, provider: "pp-faux", baseUrl: "http://127.0.0.1:9" }) as Model<string>;

const PROMPT = [
  "New events:",
  '<event id="01EV1" kind="operator_message" origin="operator">',
  "look into the parser",
  "</event>",
  '<event id="01EV2" kind="digest" origin="projectd">',
  "t1 done",
  "</event>",
  "Already done (do not repeat): op 01OPA thread_start.",
].join("\n");

const context = (prompt = PROMPT): TranscriptContext =>
  ({ messages: [{ role: "user", content: prompt, timestamp: 0 }] }) as unknown as TranscriptContext;

function harness(script: Script) {
  let cursor = 0;
  const calls: CallRecord[] = [];
  const stream = createFauxStream({ script, takeIndex: () => cursor++, onCall: (r) => calls.push(r) });
  return { stream, calls, cursor: () => cursor, model: model(script) };
}

describe("pp-faux expect steps", () => {
  it("passes over expect steps that hold and serves the next step in the same call", async () => {
    const h = harness({
      steps: [
        expectPrompt({ prompt_contains: ["look into the parser"] }),
        expectPrompt({
          prompt_lists_completed_calls: ["01OPA"],
          delivered_event_ids: { count: 2, origins: ["operator", "projectd"], equals: ["01EV1", "01EV2"] },
        }),
        text("ok"),
      ],
    });
    const msg = await h.stream(h.model, context()).result();
    expect(msg.stopReason).toBe("stop");
    expect(msg.content).toEqual([{ type: "text", text: "ok" }]);
    expect(h.cursor()).toBe(3);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.index).toBe(2);
    expect(h.calls[0]?.expect_failed).toBeUndefined();
  });

  it("fails the call loudly, naming every predicate that does not hold", async () => {
    const h = harness({
      steps: [
        expectPrompt({ prompt_contains: ["look into the parser", "absent text"], delivered_event_ids: { count: 1 } }),
        text("never served"),
      ],
    });
    const msg = await h.stream(h.model, context()).result();
    expect(msg.stopReason).toBe("error");
    expect(msg.errorMessage).toBe(
      '400 status code: pp-faux expect failed at step 0: prompt_contains "absent text"; ' +
        "delivered_event_ids.count 1, got 2",
    );
    expect(h.calls[0]?.expect_failed).toBe('step 0: prompt_contains "absent text"; delivered_event_ids.count 1, got 2');
    // The step after the failed check is not consumed.
    expect(h.cursor()).toBe(1);
  });

  it("checks the newest user message only", () => {
    const ctx = {
      messages: [
        { role: "user", content: PROMPT, timestamp: 0 },
        { role: "user", content: [{ type: "text", text: "a later prompt" }], timestamp: 1 },
      ],
    } as unknown as TranscriptContext;
    expect(expectFailures({ prompt_contains: ["a later prompt"] }, ctx)).toEqual([]);
    expect(expectFailures({ prompt_lists_completed_calls: ["01OPA"] }, ctx)).toEqual([
      'prompt_lists_completed_calls "01OPA"',
    ]);
    // delivered_event_ids reads the newest message that delivers any event.
    expect(expectFailures({ delivered_event_ids: { equals: ["01EV1", "01EV2"] } }, ctx)).toEqual([]);
  });

  it("reports origins and ids that differ", () => {
    expect(expectFailures({ delivered_event_ids: { origins: ["operator"], equals: ["01EV1"] } }, context())).toEqual([
      'delivered_event_ids.origins ["operator"], got ["operator","projectd"]',
      'delivered_event_ids.equals ["01EV1"], got ["01EV1","01EV2"]',
    ]);
  });

  it("parseScript validates expect steps", () => {
    const ok = { steps: [expectPrompt({ delivered_event_ids: { count: 0 } }), text("x")] };
    expect(parseScript(JSON.stringify(ok))).toEqual(ok);
    const bad = (predicates: unknown) => () => parseScript(JSON.stringify({ steps: [{ kind: "expect", predicates }] }));
    expect(bad({})).toThrow("expect needs at least one predicate");
    expect(bad({ prompt_contains: "one string" })).toThrow("prompt_contains needs a non-empty string array");
    expect(bad({ prompt_has: ["x"] })).toThrow("unknown expect predicate prompt_has");
    expect(bad({ delivered_event_ids: { count: -1 } })).toThrow("count must be >= 0");
    expect(bad({ delivered_event_ids: { ids: [] } })).toThrow("unknown delivered_event_ids.ids");
    expect(bad({ delivered_event_ids: { origins: [1] } })).toThrow("delivered_event_ids.origins needs strings");
  });
});

describe("pp-faux expect: system prompt, tool results and absence (D206)", () => {
  const rich = (): TranscriptContext =>
    ({
      messages: [
        {
          role: "system",
          content: "role prompt",
          sections: { "project-memory": "Project memory: facts.\n\n[operator cli] k: v", gone: "x" },
          timestamp: 0,
        },
        { role: "system", content: "", sections: { gone: null }, timestamp: 0 },
        { role: "user", content: "first", timestamp: 0 },
        { role: "assistant", content: [], timestamp: 0 },
        {
          role: "toolResult",
          toolCallId: "a",
          toolName: "x",
          content: [{ type: "text", text: "old result" }],
          timestamp: 0,
        },
        { role: "assistant", content: [], timestamp: 0 },
        {
          role: "toolResult",
          toolCallId: "b",
          toolName: "memory_set",
          content: [{ type: "text", text: "E_RESERVED: policy/x" }],
          timestamp: 0,
        },
      ],
    }) as unknown as TranscriptContext;

  it("checks the rendered system prompt, the newest tool results and what a prompt lacks", () => {
    const ok = {
      system_prompt_contains: ["role prompt", "<project-memory>\nProject memory: facts.", "</project-memory>"],
      system_prompt_lacks: ["<gone>", "\n[operator 2026"],
      tool_result_contains: ["E_RESERVED"],
      prompt_lacks: ["nope"],
    };
    expect(expectFailures(ok, rich())).toEqual([]);
    expect(
      expectFailures(
        {
          system_prompt_contains: ["absent"],
          system_prompt_lacks: ["facts"],
          tool_result_contains: ["old result"],
          prompt_lacks: ["first"],
        },
        rich(),
      ),
    ).toEqual([
      'prompt_lacks "first"',
      'system_prompt_contains "absent"',
      'system_prompt_lacks "facts"',
      'tool_result_contains "old result"',
    ]);
  });

  it("validates the new predicates when a script loads", () => {
    expect(() =>
      parseScript(JSON.stringify({ steps: [{ kind: "expect", predicates: { tool_result_contains: [] } }] })),
    ).toThrow("non-empty string array");
    expect(
      parseScript(
        JSON.stringify({
          steps: [{ kind: "expect", predicates: { system_prompt_lacks: ["x"], prompt_lacks: ["y"] } }],
        }),
      ).steps,
    ).toHaveLength(1);
  });
});

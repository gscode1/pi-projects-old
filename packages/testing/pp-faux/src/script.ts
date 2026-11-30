// Test-only module, never in a release bundle.
//
// The pp-faux script DSL (04 §8.2, 06 §2.1). A script is plain JSON so projectd can copy it into an agent dir and a
// respawned child can read it again; the builders below only make scripts pleasant to write in tests.

import type { ToolCall } from "@earendil-works/pi-ai";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ pp-faux/script");

/** Scripted usage. `cost` is the total in dollars; pp-faux puts it on the final message unchanged. */
export type Usage = { input: number; output: number; cacheRead?: number; cacheWrite?: number; cost?: number };

/** A tool call with an explicit id: pi's faux core draws ids from Math.random, which breaks record → replay. */
export type ToolCallSpec = { name: string; args: ToolArgs; id: string };
export type ToolArgs = ToolCall["arguments"];

type Paced = { usage?: Usage; tps?: number };

export type Step =
  | ({ kind: "text"; text: string; thinking?: string } & Paced)
  | ({ kind: "tools"; calls: ToolCallSpec[]; text?: string; thinking?: string } & Paced)
  | { kind: "hang" }
  | { kind: "hang_after"; n: number }
  | { kind: "malformed" }
  | { kind: "error"; status: number; message?: string; usage?: Usage }
  | { kind: "length"; text?: string; usage?: Usage }
  | { kind: "expect"; predicates: ExpectPredicates };

/**
 * An `expect(...)` step's declarative predicate set (06 §2.1, 04 §8.2), checked against the provider call that reaches
 * it; every key given must hold. "The prompt" is the newest user message, the one projectd sent last.
 * - `prompt_contains`: each string occurs in the prompt.
 * - `prompt_lacks` (D206): none of the strings occurs in the prompt.
 * - `prompt_lists_completed_calls`: each op id or tool call id occurs in the prompt (a resume or redelivery prompt
 *   lists what was already done, 01 §3.5, 02 §2).
 * - `delivered_event_ids`: the `<event id=…>` blocks of the newest delivering prompt: their number, their origins in
 *   order, or their exact ids.
 * - `system_prompt_contains` / `system_prompt_lacks` (D206): the system prompt as the model gets it (the system
 *   messages and their named sections, each rendered `<name>…</name>`): every string occurs / none occurs.
 * - `tool_result_contains` (D206): each string occurs in the tool results that answer the newest assistant message
 *   (what the model just got back from its previous calls), e.g. an `E_RESERVED` refusal.
 */
export type ExpectPredicates = {
  prompt_contains?: string[];
  prompt_lists_completed_calls?: string[];
  prompt_lacks?: string[];
  system_prompt_contains?: string[];
  system_prompt_lacks?: string[];
  tool_result_contains?: string[];
  delivered_event_ids?: { count?: number; origins?: string[]; equals?: string[] };
};

export type ModelSpec = {
  id?: string;
  contextWindow?: number;
  maxTokens?: number;
  /** Per-million-token prices pi uses for its own estimates; scripted `usage.cost` wins on the message. */
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
};

export type Script = { provider?: string; model?: ModelSpec; steps: Step[] };

type StepOpts = Paced & { thinking?: string };

const paced = (o: StepOpts | undefined): Paced & { thinking?: string } => {
  const out: Paced & { thinking?: string } = {};
  if (o?.usage !== undefined) out.usage = o.usage;
  if (o?.tps !== undefined) out.tps = o.tps;
  if (o?.thinking !== undefined) out.thinking = o.thinking;
  return out;
};

/** An assistant message with text (and optional thinking first). */
export function text(s: string, o?: StepOpts): Step {
  return { kind: "text", text: s, ...paced(o) };
}

/** One tool call as its own assistant message. */
export function tool(name: string, args: ToolArgs, id: string, o?: StepOpts): Step {
  return { kind: "tools", calls: [{ name, args, id }], ...paced(o) };
}

/** A terminal call (`report`, `reply`, ...): a tool step, named for readability in thread and coordinator scripts. */
export const terminal = tool;

/** Several tool calls in one assistant message (D21 sibling tests). Each part must be a tool step. */
export function batch(parts: Step[], o?: StepOpts): Step {
  const calls = parts.flatMap((p) => {
    if (p.kind !== "tools") throw new Error(`pp-faux: batch() takes tool steps, got ${p.kind}`);
    return p.calls;
  });
  return { kind: "tools", calls, ...paced(o) };
}

/** No bytes after `start` until the request's signal aborts. */
export function hang(): Step {
  return { kind: "hang" };
}

/** `n` text deltas, then nothing until abort. */
export function hang_after(n: number): Step {
  return { kind: "hang_after", n };
}

/** A stream that ends without `done`/`error`. S1: the run never settles and `abort` does not answer; only a kill. */
export function malformed(): Step {
  return { kind: "malformed" };
}

/**
 * A provider error. The default message starts with "<status> status code", which pi-ai's
 * `isRetryableAssistantError` classifies by status (429 and 5xx retry, 4xx do not).
 */
export function error(status: number, o?: { message?: string; usage?: Usage }): Step {
  const s: Step = { kind: "error", status };
  if (o?.message !== undefined) s.message = o.message;
  if (o?.usage !== undefined) s.usage = o.usage;
  return s;
}

/** Stop reason `length` (max tokens hit). */
export function length(o?: { text?: string; usage?: Usage }): Step {
  const s: Step = { kind: "length" };
  if (o?.text !== undefined) s.text = o.text;
  if (o?.usage !== undefined) s.usage = o.usage;
  return s;
}

/** Streams `step` at about `tps` tokens per second. */
export function slow(tps: number, step: Step): Step {
  if (step.kind !== "text" && step.kind !== "tools") throw new Error(`pp-faux: slow() needs a text or tool step`);
  return { ...step, tps };
}

/** Puts scripted usage and cost on `step`'s final message. */
export function usage(u: Usage, step: Step): Step {
  if (step.kind === "hang" || step.kind === "hang_after" || step.kind === "malformed" || step.kind === "expect") {
    throw new Error(`pp-faux: ${step.kind} has no final message to carry usage`);
  }
  return { ...step, usage: u };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function checkUsage(u: unknown, at: string): void {
  if (u === undefined) return;
  if (!isObj(u) || !isNum(u.input) || !isNum(u.output)) throw new Error(`${at}: usage needs numeric input and output`);
  for (const k of ["cacheRead", "cacheWrite", "cost"]) {
    if (u[k] !== undefined && !isNum(u[k])) throw new Error(`${at}: usage.${k} must be a number`);
  }
}

/**
 * An `expect(...)` step: not a provider response. pp-faux checks the predicates against the call that reaches it, then
 * serves the next step; a predicate that does not hold ends that call with a non-retryable provider error naming it,
 * recorded in the call log (`expect_failed`), so a test sees it instead of a confusing later step.
 */
export function expectPrompt(predicates: ExpectPredicates): Step {
  return { kind: "expect", predicates };
}

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

function checkExpect(p: unknown, at: string): void {
  if (!isObj(p) || Object.keys(p).length === 0) throw new Error(`${at}: expect needs at least one predicate`);
  for (const [k, v] of Object.entries(p)) {
    switch (k) {
      case "prompt_contains":
      case "prompt_lists_completed_calls":
      case "prompt_lacks":
      case "system_prompt_contains":
      case "system_prompt_lacks":
      case "tool_result_contains":
        if (!isStrings(v) || v.length === 0) throw new Error(`${at}: ${k} needs a non-empty string array`);
        break;
      case "delivered_event_ids":
        if (!isObj(v)) throw new Error(`${at}: delivered_event_ids needs {count?, origins?, equals?}`);
        if (v.count !== undefined && (!isNum(v.count) || v.count < 0)) throw new Error(`${at}: count must be >= 0`);
        for (const f of ["origins", "equals"]) {
          if (v[f] !== undefined && !isStrings(v[f])) throw new Error(`${at}: delivered_event_ids.${f} needs strings`);
        }
        for (const f of Object.keys(v)) {
          if (!["count", "origins", "equals"].includes(f)) throw new Error(`${at}: unknown delivered_event_ids.${f}`);
        }
        break;
      default:
        throw new Error(`${at}: unknown expect predicate ${k}`);
    }
  }
}

/** Validates a script read from disk; a bad script fails loudly at load, not as a confusing pi event later. */
export function parseScript(json: string): Script {
  const raw: unknown = JSON.parse(json);
  if (!isObj(raw) || !Array.isArray(raw.steps)) throw new Error("pp-faux script: expected {steps: [...]}");
  raw.steps.forEach((s: unknown, i: number) => {
    const at = `pp-faux script step ${i}`;
    if (!isObj(s) || typeof s.kind !== "string") throw new Error(`${at}: expected an object with a kind`);
    switch (s.kind) {
      case "text":
        if (typeof s.text !== "string") throw new Error(`${at}: text needs a string`);
        break;
      case "tools":
        if (!Array.isArray(s.calls) || s.calls.length === 0) throw new Error(`${at}: tools needs calls`);
        for (const c of s.calls as unknown[]) {
          if (!isObj(c) || typeof c.name !== "string" || typeof c.id !== "string" || c.id === "" || !isObj(c.args)) {
            throw new Error(`${at}: every tool call needs a name, args and an explicit id`);
          }
        }
        break;
      case "hang_after":
        if (!isNum(s.n) || s.n < 0) throw new Error(`${at}: hang_after needs n >= 0`);
        break;
      case "error":
        if (!isNum(s.status)) throw new Error(`${at}: error needs a status`);
        break;
      case "expect":
        checkExpect(s.predicates, at);
        break;
      case "hang":
      case "malformed":
      case "length":
        break;
      default:
        throw new Error(`${at}: unknown kind ${String(s.kind)}`);
    }
    checkUsage(s.usage, at);
    if (s.tps !== undefined && (!isNum(s.tps) || s.tps <= 0)) throw new Error(`${at}: tps must be > 0`);
  });
  return raw as Script;
}

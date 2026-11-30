// M3-7 T1: `$delivered` placeholders in tool-call args, filled from the newest prompt that delivers `<event>` blocks
// (projectd's coordinator prompt), so a static script can ack ids projectd assigns at run time.
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { deliveredEvents, resolveDelivered } from "../src/stream.ts";

const prompt = (ids: [string, string][]) =>
  ids
    .map(([id, origin]) => `<event id="${id}" kind="k" origin="${origin}" trust="data" at="t">\nbody\n</event>`)
    .join("\n");

const ctx = (...texts: string[]): TranscriptContext =>
  ({ messages: texts.map((t) => ({ role: "user", content: [{ type: "text", text: t }], timestamp: 0 })) }) as never;

describe("pp-faux $delivered", () => {
  it("reads the newest delivering prompt and skips later messages without event blocks", () => {
    const c = ctx(
      prompt([["A", "operator"]]),
      prompt([
        ["B", "operator"],
        ["C", "projectd"],
      ]),
      "pp: nudge B (operator)",
    );
    expect(deliveredEvents(c)).toEqual([
      { id: "B", origin: "operator" },
      { id: "C", origin: "projectd" },
    ]);
  });

  it("replaces whole-string placeholders at any depth and leaves other values alone", () => {
    const ev = [
      { id: "B", origin: "operator" },
      { id: "C", origin: "projectd" },
    ];
    expect(
      resolveDelivered(
        {
          all: "$delivered",
          op: "$delivered:operator",
          other: "$delivered:other",
          one: ["$delivered.1"],
          missing: "$delivered.5",
          plain: "say $delivered",
          n: 3,
        },
        ev,
      ),
    ).toEqual({
      all: ["B", "C"],
      op: ["B"],
      other: ["C"],
      one: ["C"],
      missing: "$delivered.5",
      plain: "say $delivered",
      n: 3,
    });
  });
});

describe("pp-faux $message", () => {
  const withMessages = (...ids: [string, string, string | undefined][]) =>
    ids
      .map(
        ([id, origin, message]) =>
          `<event id="${id}" kind="k" origin="${origin}" trust="data" at="t"${message === undefined ? "" : ` message="${message}"`}>\nbody\n</event>`,
      )
      .join("\n");

  it("reads the operator message ids of the newest delivering prompt (D206)", () => {
    const c = ctx(withMessages(["E1", "operator", "M1"], ["E2", "projectd", undefined], ["E3", "operator", "M3"]));
    expect(deliveredEvents(c)).toEqual([
      { id: "E1", origin: "operator", message: "M1" },
      { id: "E2", origin: "projectd" },
      { id: "E3", origin: "operator", message: "M3" },
    ]);
    const ev = deliveredEvents(c);
    expect(resolveDelivered({ a: "$message", b: ["$message.1"], c: "$message.5", d: "say $message" }, ev)).toEqual({
      a: "M1",
      b: ["M3"],
      c: "$message.5",
      d: "say $message",
    });
    // No message id in the prompt: the placeholder stays, so the call fails loudly instead of citing a wrong id.
    expect(resolveDelivered("$message", deliveredEvents(ctx(withMessages(["E2", "projectd", undefined]))))).toBe(
      "$message",
    );
  });
});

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

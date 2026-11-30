// M6-4 (T1): the attach sanitizer (03 §5, SEC-6). Escape fixtures of every family are removed whole, the allowed text
// passes unchanged, a sequence split across chunks is still removed, and no output ever holds a forbidden character.

import { describe, expect, it } from "vitest";
import { MAX_STRING, Sanitizer, sanitize } from "../src/attach/sanitize.ts";
import { outputText } from "../src/attach/output.ts";

const ESC = "\x1b";
const BEL = "\x07";

/** Every code point that may not reach the terminal: C0 except LF and TAB, DEL, C1, bidi overrides and isolates. */
function forbidden(s: string): string[] {
  const bad: string[] = [];
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    const c0 = c < 0x20 && c !== 0x0a && c !== 0x09;
    const bidi = (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069);
    if (c0 || c === 0x7f || (c >= 0x80 && c <= 0x9f) || bidi) bad.push(`U+${c.toString(16).padStart(4, "0")}`);
  }
  return bad;
}

const FIXTURES: [string, string, string][] = [
  ["CSI colour", `a${ESC}[31;1mred${ESC}[0mb`, "aredb"],
  ["CSI cursor and erase", `x${ESC}[2J${ESC}[H${ESC}[1;1Hy`, "xy"],
  ["CSI with intermediates", `x${ESC}[?25l${ESC}[ q y`, "x y"],
  ["OSC title ended by BEL", `x${ESC}]0;pwned${BEL}y`, "xy"],
  ["OSC title ended by ST", `x${ESC}]0;pwned${ESC}\\y`, "xy"],
  ["OSC 8 hyperlink", `${ESC}]8;;https://evil.example${BEL}click${ESC}]8;;${BEL}`, "click"],
  ["OSC 52 clipboard write", `x${ESC}]52;c;ZXZpbA==${BEL}y`, "xy"],
  ["DCS", `x${ESC}P1;2|payload${ESC}\\y`, "xy"],
  ["APC", `x${ESC}_Gf=100;AAAA${ESC}\\y`, "xy"],
  ["PM", `x${ESC}^privacy${ESC}\\y`, "xy"],
  ["SOS", `x${ESC}Xstring${ESC}\\y`, "xy"],
  ["SS2 and SS3", `x${ESC}Na${ESC}Ob y`, "x y"],
  ["two-byte ESC forms", `x${ESC}c${ESC}7${ESC}8${ESC}=${ESC}>${ESC}My`, "xy"],
  ["nF sequence (charset)", `x${ESC}(0${ESC}%Gy`, "xy"],
  ["8-bit CSI", `x\u009b31my`, "xy"],
  ["8-bit OSC ended by 8-bit ST", `x\u009d0;pwned\u009cy`, "xy"],
  ["8-bit DCS", `x\u0090q...\u009cy`, "xy"],
  ["other C1 controls", "x\u0080\u0085\u0088\u008a\u0099\u009ay", "xy"],
  ["C0 controls except LF and TAB", "a\x00\x01\x07\x08\x0b\x0c\x0d\x0e\x1a\x1c\x1fb\tc\nd", "ab\tc\nd"],
  ["DEL", "a\x7fb", "ab"],
  ["bidi overrides and isolates", "a‪‫‬‭‮⁦⁧⁨⁩b", "ab"],
  ["bidi trojan source", "if (admin‮ ⁦// check⁩ ⁦) {", "if (admin // check ) {"],
  ["ESC at the end of the chunk", `abc${ESC}`, "abc"],
  ["ESC ESC", `${ESC}${ESC}[31mx`, "x"],
];

describe("sanitize (03 §5)", () => {
  it.each(FIXTURES)("%s", (_name, input, expected) => {
    expect(sanitize(input)).toBe(expected);
    expect(forbidden(sanitize(input))).toEqual([]);
  });

  it("passes text, tabs, newlines, emoji and non-Latin scripts unchanged", () => {
    const s = "héllo wörld\tTab\nline2 日本語 العربية 🚀👩‍💻 [not an escape] ]0;title";
    expect(sanitize(s)).toBe(s);
  });

  it("an aborted CSI gives its character back as text", () => {
    expect(sanitize(`${ESC}[31éx`)).toBe("éx");
    expect(sanitize(`${ESC}[31\nx`)).toBe("\nx");
  });

  it("a sequence split at every position is removed as if whole", () => {
    for (const [, input, expected] of FIXTURES) {
      for (let cut = 0; cut <= input.length; cut++) {
        const s = new Sanitizer();
        const got = s.push(input.slice(0, cut)) + s.push(input.slice(cut));
        expect(got, `${JSON.stringify(input)} cut at ${cut}`).toBe(expected);
      }
    }
  });

  it("one character per chunk gives the same result", () => {
    const input = FIXTURES.map((f) => f[1]).join("|");
    const s = new Sanitizer();
    let got = "";
    for (const ch of input) got += s.push(ch);
    expect(got).toBe(sanitize(input));
  });

  it("an unterminated OSC cannot swallow the stream: text resumes after MAX_STRING characters", () => {
    const s = new Sanitizer();
    const out = s.push(`${ESC}]0;${"x".repeat(MAX_STRING)}tail line\n`);
    expect(out).toContain("tail line");
    expect(forbidden(out)).toEqual([]);
  });

  it("an unterminated CSI of absurd length ends too", () => {
    const out = sanitize(`${ESC}[${"1;".repeat(1000)}rest`);
    expect(out).toContain("rest");
  });

  it("reset drops an unfinished sequence instead of carrying it into the next run", () => {
    const s = new Sanitizer();
    expect(s.push(`a${ESC}]0;half`)).toBe("a");
    s.reset();
    expect(s.push("visible")).toBe("visible");
  });

  it("random mixes of controls and text never leave a forbidden character", () => {
    const pool = [
      ESC,
      "[",
      "]",
      "P",
      "_",
      "\\",
      BEL,
      "\x9b",
      "\x9d",
      "\x9c",
      "‮",
      "⁦",
      "\r",
      "\x00",
      "a",
      "1",
      ";",
      "\n",
      "é",
      "m",
    ];
    let seed = 12345;
    const rnd = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    for (let round = 0; round < 300; round++) {
      const len = 1 + rnd(60);
      let input = "";
      for (let i = 0; i < len; i++) input += pool[rnd(pool.length)] ?? "";
      const s = new Sanitizer();
      let out = "";
      for (let at = 0; at < input.length;) {
        const n = 1 + rnd(7);
        out += s.push(input.slice(at, at + n));
        at += n;
      }
      expect(forbidden(out), JSON.stringify(input)).toEqual([]);
    }
  });
});

describe("outputText (what attach shows of a pi session event)", () => {
  it("shows streamed assistant text, tool calls and errors, and nothing of thinking or tool results", () => {
    expect(outputText({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hi" } })).toBe(
      "hi",
    );
    expect(
      outputText({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "secret" } }),
    ).toBeUndefined();
    expect(outputText({ type: "message_end", message: { role: "assistant" } })).toBe("\n");
    expect(outputText({ type: "message_end", message: { role: "user" } })).toBeUndefined();
    expect(outputText({ type: "tool_execution_start", toolName: "read", args: { path: "a.ts" } })).toBe(
      '> read {"path":"a.ts"}\n',
    );
    expect(
      outputText({ type: "tool_execution_end", toolName: "read", isError: false, result: "file body" }),
    ).toBeUndefined();
    expect(outputText({ type: "tool_execution_end", isError: true })).toBe("  (tool error)\n");
    expect(outputText({ type: "agent_start" })).toBe("-- run started --\n");
    expect(outputText({ type: "turn_end" })).toBeUndefined();
  });

  it("caps a long argument summary", () => {
    const t =
      outputText({ type: "tool_execution_start", toolName: "write", args: { content: "x".repeat(5000) } }) ?? "";
    expect(t.length).toBeLessThan(220);
  });
});

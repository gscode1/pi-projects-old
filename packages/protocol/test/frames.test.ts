import Value from "typebox/value";
import { describe, expect, it } from "vitest";
import { HelloPayload, ReadyPayload, ShellStartParams } from "../src/frames.ts";

describe("frame payloads (04 §2)", () => {
  it("validates hello and tolerates additive fields", () => {
    const hello = { proto: "1.0", pkg_version: "0.0.0", pi_version: "1.7.0", build: "release", extra: 1 };
    expect(Value.Check(HelloPayload, hello)).toBe(true);
    expect(Value.Check(HelloPayload, { ...hello, build: "debug" })).toBe(false);
  });

  it("validates ready and shell_start", () => {
    expect(Value.Check(ReadyPayload, { active_tools: ["read"], tools: [{ name: "read", source: "builtin" }] })).toBe(
      true,
    );
    expect(Value.Check(ShellStartParams, { tool_call_id: "c", pgid: 0 })).toBe(false);
  });
});

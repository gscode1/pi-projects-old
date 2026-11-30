import Value from "typebox/value";
import { describe, expect, it } from "vitest";
import {
  AGENT_FRAMES,
  HelloPayload,
  ReadyPayload,
  ShellOutputPayload,
  ShellStartParams,
  ShellStopPayload,
  WelcomeLimits,
} from "../src/frames.ts";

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

  it("D278: shell_start carries an optional timeout_s, shell_output and shell_stop exist", () => {
    expect(Value.Check(ShellStartParams, { tool_call_id: "c", pgid: 5 })).toBe(true);
    expect(Value.Check(ShellStartParams, { tool_call_id: "c", pgid: 5, timeout_s: 90 })).toBe(true);
    expect(Value.Check(ShellStartParams, { tool_call_id: "c", pgid: 5, timeout_s: 0 })).toBe(false);
    expect(Value.Check(ShellOutputPayload, { pgid: 5, bytes: 0 })).toBe(true);
    expect(Value.Check(ShellOutputPayload, { pgid: 5, bytes: -1 })).toBe(false);
    expect(Value.Check(ShellStopPayload, { pgid: 5, reason: "stuck" })).toBe(true);
    expect(Value.Check(ShellStopPayload, { pgid: 5, reason: "stuck", quiet_s: 600 })).toBe(true);
    expect(Value.Check(ShellStopPayload, { pgid: 5, reason: "slow" })).toBe(false);
    expect(AGENT_FRAMES).toEqual(expect.arrayContaining(["shell_output", "shell_stop"]));
  });

  it("D278: welcome limits have no default bash timeout, only the cap on an explicit one", () => {
    expect(Object.keys(WelcomeLimits.properties)).not.toContain("bash_default_timeout_s");
    expect(Object.keys(WelcomeLimits.properties)).toContain("bash_max_timeout_s");
  });
});

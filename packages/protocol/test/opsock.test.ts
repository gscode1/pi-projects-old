import { describe, expect, it } from "vitest";
import { operatorSocketPath, shortProjectId, sunPathMax } from "../src/opsock.ts";

describe("operatorSocketPath (02 §6.1, 03 §3.3)", () => {
  it("Linux: $XDG_RUNTIME_DIR/pi-projects/<id>/op.sock", () => {
    expect(
      operatorSocketPath({
        platform: "linux",
        env: { XDG_RUNTIME_DIR: "/run/user/1000/" },
        uid: 1000,
        projectId: "p1",
      }),
    ).toBe("/run/user/1000/pi-projects/p1/op.sock");
  });

  it("macOS: $TMPDIR/pp-<uid>/<id>/op.sock", () => {
    expect(
      operatorSocketPath({ platform: "darwin", env: { TMPDIR: "/var/folders/ab/T/" }, uid: 501, projectId: "p1" }),
    ).toBe("/var/folders/ab/T/pp-501/p1/op.sock");
  });

  it("falls back to /tmp/pp-<uid>/<short id>/ when the path exceeds sun_path or the base is unset", () => {
    const id = "a".repeat(64);
    const long = operatorSocketPath({
      platform: "darwin",
      env: { TMPDIR: `/x/${"y".repeat(40)}` },
      uid: 501,
      projectId: id,
    });
    expect(long).toBe(`/tmp/pp-501/${shortProjectId(id)}/op.sock`);
    expect(new TextEncoder().encode(long).byteLength).toBeLessThanOrEqual(sunPathMax("darwin"));
    expect(operatorSocketPath({ platform: "linux", env: {}, uid: 7, projectId: "p1" })).toBe(
      `/tmp/pp-7/${shortProjectId("p1")}/op.sock`,
    );
  });

  it("short ids are stable 8-hex-char FNV-1a hashes", () => {
    expect(shortProjectId("p1")).toMatch(/^[0-9a-f]{8}$/);
    expect(shortProjectId("p1")).toBe(shortProjectId("p1"));
    expect(shortProjectId("p1")).not.toBe(shortProjectId("p2"));
    expect(shortProjectId("")).toBe("811c9dc5");
  });
});

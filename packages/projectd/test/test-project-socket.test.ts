// The operator socket path derives from the project id, and every test project is "t2": two projects that share a
// base dir would make concurrent projectds collide on `op.sock` (exit 78, tick loop never attached; #93).

import { operatorSocketPath } from "@pp/protocol";
import { describe, expect, it } from "vitest";
import { createTestProject } from "../src/testing/project.ts";
import { tempDir } from "./helpers.ts";

describe("createTestProject", () => {
  it("gives each project its own operator socket path", { timeout: 10_000 }, () => {
    const paths = [0, 1].map(() => {
      const p = createTestProject(tempDir("pp-sock-"));
      return operatorSocketPath({
        platform: process.platform,
        env: p.env,
        uid: process.getuid?.() ?? 0,
        projectId: p.projectId,
      });
    });
    expect(paths[0]).not.toBe(paths[1]);
    const shared = operatorSocketPath({
      platform: process.platform,
      env: {},
      uid: process.getuid?.() ?? 0,
      projectId: "t2",
    });
    for (const p of paths) expect(p).not.toBe(shared); // not the shared fallback
  });
});

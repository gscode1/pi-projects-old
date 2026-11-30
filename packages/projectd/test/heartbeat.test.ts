// M9-2 (T1): the heartbeat file of 04 §7.4 is created on the first tick and its mtime moves on later ones.

import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { touchHeartbeat } from "../src/heartbeat.ts";

it("creates the file, then moves its mtime to the given time", () => {
  const dir = mkdtempSync(join(tmpdir(), "pp-hb-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "heartbeat");
  touchHeartbeat(path, new Date(1_700_000_000_000));
  expect(statSync(path).mtimeMs).toBeCloseTo(1_700_000_000_000, -3);
  touchHeartbeat(path, new Date(1_700_000_090_000));
  expect(statSync(path).mtimeMs).toBeCloseTo(1_700_000_090_000, -3);
});

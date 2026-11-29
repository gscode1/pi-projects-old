// #90: the settle timeout counts from projectd's tick loop attaching, not from the write. A slow boot (a loaded
// machine) must not look like "acked 0 of N ticks".

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { realClock } from "../src/clock/index.ts";
import { ClockFileWriter, FileClock } from "../src/testing/clock-file.ts";

describe("ClockFileWriter.settled", () => {
  it("waits for a late tick loop instead of timing out from the write", { timeout: 10_000 }, async () => {
    const path = join(mkdtempSync(join(tmpdir(), "pp-t2-")), "clock.jsonl");
    const writer = new ClockFileWriter(path);
    const clock = new FileClock(path, realClock);
    writer.advance("1h");
    let stop = (): void => undefined;
    // The loop attaches 300 ms after the write, well past the 100 ms settle window.
    setTimeout(() => {
      stop = clock.ticks(30_000)(() => undefined);
    }, 300);
    try {
      await writer.settled(100);
      expect(writer.acked()).toBe(120);
    } finally {
      stop();
    }
  });

  it("a projectd that never attaches fails with a clear message", { timeout: 10_000 }, async () => {
    const path = join(mkdtempSync(join(tmpdir(), "pp-t2-")), "clock.jsonl");
    const writer = new ClockFileWriter(path);
    new FileClock(path, realClock);
    writer.advance("1m");
    await expect(writer.settled(50, 10, 50)).rejects.toThrow(/acked 0 of 2.*never attached/);
  });
});

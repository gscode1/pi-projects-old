// M2-5 T2 (D78): the script cursor lives outside the child, so a respawned child continues its owner's script. The
// first child hangs on step 0 and is killed (as the watchdog would); the second, in a fresh agent dir, gets step 1.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cursorPath } from "../src/placement.ts";
import { hang, text } from "../src/script.ts";
import { newRoot, PiChild, type Rec, writeScript } from "./helpers/pi-child.ts";

const root = newRoot(mkdtempSync(join(tmpdir(), "pp-faux-respawn-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function assistantTexts(log: Rec[]): string[] {
  return log
    .filter((r) => r.type === "message_end" && (r.message as Rec).role === "assistant")
    .flatMap((r) => ((r.message as Rec).content as { type: string; text?: string }[]).filter((c) => c.type === "text"))
    .map((c) => c.text ?? "");
}

describe("respawn continues the script (D78)", () => {
  it("a killed child's successor gets the next step, and the coordinator's cursor is separate", async () => {
    writeScript(root, "t1", { steps: [hang(), text("after respawn"), text("third")] });
    writeScript(root, "coordinator", { steps: [text("coordinator step 0")] });

    const first = new PiChild(root, "t1", "run-1");
    try {
      await first.call({ type: "prompt", message: "go" }, 30_000);
      // The assistant message starts once pp-faux has taken step 0 (hang): the provider call is in flight.
      await first.waitFor(
        (r) => r.type === "message_start" && (r.message as Rec).role === "assistant",
        10_000,
        "assistant message_start",
      );
      expect(first.providerCalls().map((c) => c.index)).toEqual([0]);
    } finally {
      await first.kill();
    }

    const second = new PiChild(root, "t1", "run-2");
    try {
      const from = second.log.length;
      await second.call({ type: "prompt", message: "go again" }, 30_000);
      await second.waitType("agent_settled", 20_000, from);
      expect(assistantTexts(second.log.slice(from))).toEqual(["after respawn"]);
      expect(second.providerCalls().map((c) => c.index)).toEqual([1]);
    } finally {
      await second.kill();
    }
    expect(readFileSync(cursorPath(join(root, "state"), "t1"), "utf8")).toBe("2");

    const coord = new PiChild(root, "coordinator", "run-3");
    try {
      const from = coord.log.length;
      await coord.call({ type: "prompt", message: "hello" }, 30_000);
      await coord.waitType("agent_settled", 20_000, from);
      expect(assistantTexts(coord.log.slice(from))).toEqual(["coordinator step 0"]);
    } finally {
      await coord.kill();
    }
  });
});

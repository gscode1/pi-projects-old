// S8d (T2, plan §2.1): the register-before-run gate prefix (03 §2.1 step 1) in the system shells. Only the exact
// line `go` opens it; EOF, a wrong line or `go` without its newline exits 125 and the command never runs.

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { GATE, GATE_CLOSED_EXIT, GATE_OPEN } from "../src/bash/gate.ts";

const SHELLS = ["/bin/sh", "/bin/bash"].filter((s) => existsSync(s));

function gated(shell: string, feed: (gate: Socket) => void) {
  const dir = mkdtempSync(join(tmpdir(), "pp-s8d-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const marker = join(dir, "marker");
  const child = spawn(shell, ["-c", `${GATE}touch ${marker}`], { stdio: ["ignore", "ignore", "ignore", "pipe"] });
  const gate = child.stdio[3] as Socket;
  gate.on("error", () => undefined);
  feed(gate);
  return new Promise<{ code: number | null; ran: boolean }>((resolve) =>
    child.once("exit", (code) => resolve({ code, ran: existsSync(marker) })),
  );
}

describe.each(SHELLS)("S8d: gate in %s", (shell) => {
  it.each([
    ["EOF", (g: Socket) => g.end()],
    ["a wrong line", (g: Socket) => g.end("xx\n")],
    ["go without its newline", (g: Socket) => g.end("go")],
    ["go with trailing text", (g: Socket) => g.end("go now\n")],
  ])("exits 125 on %s and the command never runs", { timeout: 10_000 }, async (_name, feed) => {
    for (let i = 0; i < 10; i++) {
      expect(await gated(shell, feed)).toEqual({ code: GATE_CLOSED_EXIT, ran: false });
    }
  });

  it("runs the command after go (control)", { timeout: 10_000 }, async () => {
    expect(await gated(shell, (g) => g.end(GATE_OPEN))).toEqual({ code: 0, ran: true });
  });
});

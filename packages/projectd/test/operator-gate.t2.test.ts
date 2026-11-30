// M6-3 (T2): the gate for the operator extension (03 §3.3, D90, D129). A real pi 1.7.0 `code` thread over pp-faux runs
// a second real pi through its bash tool; that pi loads the real operator extension (chat mode on through `--pp-chat`,
// then `/pp hello`). Both its send and its replies poll get `E_ANCESTRY`, the extension draws error entries, and no
// message row is written.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { text, tool } from "@pp/faux/script";
import { describe, expect, it } from "vitest";
import type { BackendEvent } from "../src/backend/types.ts";
import { piEntry, resolvePiRoot } from "../src/host/launch.ts";
import { opsockFixture } from "./opsock-harness.ts";
import { startChild } from "./t2-harness.ts";

const q = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

describe("operator extension under a thread's bash (T2)", () => {
  it("send and poll get E_ANCESTRY; the extension shows errors and writes no message", async () => {
    const f = await opsockFixture();
    const { build } = await import("esbuild");
    const ext = join(f.dir, "operator-gate-ext.mjs");
    await build({
      entryPoints: [new URL("./fixtures/operator-gate-ext.ts", import.meta.url).pathname],
      outfile: ext,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      external: ["@earendil-works/*"],
      define: { __PP_PKG_VERSION__: '"0.0.0"', __PP_TEST__: "true" },
      logLevel: "silent",
    });
    const agentDir = join(f.dir, "gate-agent");
    mkdirSync(agentDir);
    const log = join(f.dir, "gate.log");
    const done = join(f.dir, "gate.done");
    const runner = new URL("./fixtures/operator-gate-run.mjs", import.meta.url).pathname;
    const command =
      `GATE_LOG=${q(log)} GATE_DIR=${q(f.dir)} PP_SOCKET=${q(f.socketPath)} ` +
      `${q(process.execPath)} ${q(runner)} ${q(piEntry(resolvePiRoot()))} ${q(ext)} ${q(agentDir)} ${q(done)}`;
    const c = await startChild({ steps: [tool("bash", { command }, "b1"), text("done")] });
    f.live.current = {
      pids: new Set([c.res.identity.leaderPid]),
      pgids: new Set([c.res.identity.pgid]),
      shellPgids: new Set(),
    };
    expect(await c.backend.prompt("run the operator extension")).toEqual({ ok: true });
    await c.waitFor((e: BackendEvent) => e.type === "agent_settled", 60_000);
    expect(existsSync(done)).toBe(true);
    const entries = readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { customType: string; data: { text: string; level?: string } });
    const notes = entries.filter((e) => e.customType === "pp-note").map((e) => e.data.text);
    expect(notes.some((n) => /^not sent: E_ANCESTRY/.test(n))).toBe(true);
    expect(notes.some((n) => /^replies: E_ANCESTRY/.test(n))).toBe(true);
    expect(entries.some((e) => e.customType === "pp-post")).toBe(false);
    expect(f.db.prepare("SELECT count(*) AS n FROM messages").get()).toEqual({ n: 0 });
    await c.kill();
  });
});

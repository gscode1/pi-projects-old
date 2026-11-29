import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CrashRing, type LogRecord, Logger, safe, type SafeAttrs } from "../src/log/logger.ts";
import { DEBUG_MAX_CHARS, maskSecrets } from "../src/log/redact.ts";
import { FileSink, MemorySink } from "../src/log/sinks.ts";
import { FakeClock } from "../src/testing/clock.ts";
import { tempDir } from "./helpers.ts";
// @ts-expect-error -- plain ESM build script without type declarations
import { ROOT } from "../../../scripts/bundle.mjs";

function logger(level: "debug" | "info" = "debug") {
  const sink = new MemorySink();
  const clock = new FakeClock({ wallMs: 1_000 });
  const log = new Logger({ clock, level, sinks: [sink], pid: 42, bootId: "b", component: "test" });
  return { log, sink, clock };
}

const PROMPT = "please refactor the payment module and use key sk-abcdefghijklmnopqrstuvwxyz";

describe("logger (04 §7.2)", () => {
  it("records carry the stable correlation fields", () => {
    const { log, sink } = logger();
    log.child("rpc", { project_id: "p1", thread_id: "t3", run_id: "01RUN", run_gen: 4 }).info("settled", {
      turns: 3,
      op: safe("01OP"),
    });
    expect(sink.records[0]).toEqual({
      ts: 1_000,
      level: "info",
      msg: "settled",
      component: "rpc",
      project_id: "p1",
      thread_id: "t3",
      run_id: "01RUN",
      run_gen: 4,
      pid: 42,
      boot_id: "b",
      attrs: { turns: 3, op: "01OP" },
    });
  });

  it("content rule: info and above hold no args, prompt text or values; only ids, sizes, digests, codes", () => {
    const { log, sink } = logger();
    // A raw string reaches info only by defeating the types; at runtime it is reduced to its length.
    const leaked = { prompt: PROMPT, args: { text: PROMPT }, list: [PROMPT] } as unknown as SafeAttrs;
    log.info("tool call", leaked);
    log.warn("tool failed", leaked);
    log.error("tool failed", leaked);
    const text = JSON.stringify(sink.records);
    expect(text).not.toContain("refactor");
    expect(text).not.toContain("sk-");
    expect(sink.records[0]?.attrs).toEqual({
      prompt: { redacted: true, len: PROMPT.length },
      args: { redacted: true },
      list: [{ redacted: true, len: PROMPT.length }],
    });
  });

  it("content rule is also a compile-time rule", () => {
    const { log } = logger();
    const name: string = String(Math.random());
    // @ts-expect-error -- an info message must be a literal, not an interpolated string
    log.info(`hello ${name}`);
    // @ts-expect-error -- an info attribute must not be a bare string
    log.info("hello", { text: name });
    log.debug("debug may hold raw values", { text: name });
  });

  it("debug values are truncated to 200 chars and secret-masked", () => {
    const { log, sink } = logger();
    log.debug("args", { args: `${PROMPT} ${"x".repeat(500)}` });
    const v = sink.records[0]?.attrs?.["args"] as string;
    expect(v.length).toBe(DEBUG_MAX_CHARS + 1);
    expect(v).not.toContain("abcdefghijklmnop");
    expect(maskSecrets("token: abc123 and AKIAABCDEFGHIJKLMNOP")).toBe("[secret] and [secret]");
  });

  it("filters by level for sinks but keeps every level in the crash ring", () => {
    const { log, sink } = logger("info");
    log.debug("hidden", { n: 1 });
    log.info("shown");
    expect(sink.records.map((r) => r.msg)).toEqual(["shown"]);
    expect(log.ring.records().map((r) => r.msg)).toEqual(["hidden", "shown"]);
    const ring = new CrashRing(3);
    for (let i = 0; i < 5; i++) ring.push({ msg: String(i) } as LogRecord);
    expect(ring.records().map((r) => r.msg)).toEqual(["2", "3", "4"]);
  });

  it("the file sink rotates at max bytes and keeps N files", () => {
    const dir = tempDir();
    const path = join(dir, "projectd.jsonl");
    const sink = new FileSink(path, { maxBytes: 400, keep: 2 });
    const log = new Logger({
      clock: new FakeClock(),
      level: "info",
      sinks: [sink],
      pid: 1,
      bootId: "b",
      component: "c",
    });
    for (let i = 0; i < 20; i++) log.info("line", { i });
    expect(readdirSync(dir).sort()).toEqual(["projectd.jsonl", "projectd.jsonl.1", "projectd.jsonl.2"]);
    for (const f of readdirSync(dir)) expect(readFileSync(join(dir, f)).byteLength).toBeLessThanOrEqual(400);
  });

  it("an uncaught exception writes logs/crash-<ts>.jsonl from the ring and exits 70", async () => {
    const dir = tempDir();
    const { build } = await import("esbuild");
    const outfile = join(ROOT as string, "packages/projectd/node_modules/.cache/pp-test-build/crash-entry.js");
    await build({
      entryPoints: [new URL("./fixtures/crash-entry.ts", import.meta.url).pathname],
      outfile,
      bundle: true,
      platform: "node",
      format: "esm",
      logLevel: "silent",
    });
    const r = spawnSync(process.execPath, [outfile, dir], { encoding: "utf8", timeout: 8000 });
    expect(r.status).toBe(70);
    const crash = readdirSync(dir).filter((f) => /^crash-\d+\.jsonl$/.test(f));
    expect(crash).toHaveLength(1);
    const records = readFileSync(join(dir, crash[0] ?? ""), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as LogRecord);
    expect(records.map((x) => [x.level, x.msg])).toEqual([
      ["debug", "before crash"],
      ["info", "still fine"],
      ["fatal", "uncaught error"],
    ]);
    expect(records[2]?.err?.message).toBe("boom");
  });
});

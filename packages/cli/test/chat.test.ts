// M6-3 (T1): the `pp chat` launcher (D129): pi's argv, the empty temp agent dir, its removal, pi's exit code and the
// one-line error for a missing `pi`. A fake `pi` on PATH records what it was started with.

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { CliError, EXIT } from "../src/args.ts";
import { chatArgv, launchChat } from "../src/commands/chat.ts";
import type { Ctx } from "../src/context.ts";

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pp-chat-t1-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const FAKE_PI = `#!${process.execPath}
const fs = require("node:fs");
const argv = process.argv.slice(2);
const dir = argv[argv.indexOf("--agent-dir") + 1];
fs.writeFileSync(process.env.FAKE_PI_OUT, JSON.stringify({
  argv, cwd: process.cwd(), dir, files: fs.readdirSync(dir), stdio: [process.stdin.isTTY, process.stdout.isTTY],
}));
process.exit(Number(process.env.FAKE_PI_EXIT ?? 0));
`;

function ctxFor(env: Record<string, string>, cwd: string): Ctx {
  return {
    env,
    cwd,
    json: false,
    noStart: false,
    quiet: true,
    color: false,
    out: () => undefined,
    err: () => undefined,
    warn: () => undefined,
    confirm: () => Promise.resolve(false),
  };
}

function setup() {
  const dir = tempDir();
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const pi = join(bin, "pi");
  writeFileSync(pi, FAKE_PI);
  chmodSync(pi, 0o755);
  const ext = join(dir, "pi-operator.js");
  writeFileSync(ext, "export default () => {};\n");
  const out = join(dir, "out.json");
  const cwd = join(dir, "project");
  mkdirSync(cwd);
  const env = { PATH: bin, FAKE_PI_OUT: out };
  return { dir, ext, out, cwd, env, record: () => JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown> };
}

describe("pp chat launcher (D129)", () => {
  it("runs pi with exactly the documented argv, in the caller's cwd, over an empty agent dir that is removed after", async () => {
    const s = setup();
    const code = await launchChat(ctxFor(s.env, s.cwd), s.ext);
    expect(code).toBe(0);
    const rec = s.record();
    const argv = rec["argv"] as string[];
    const agentDir = argv[1] ?? "";
    expect(argv).toEqual([
      "--agent-dir",
      agentDir,
      "-ne",
      "-e",
      s.ext,
      "--pp-chat",
      "--no-tools",
      "--no-session",
      "--offline",
    ]);
    expect(argv).toEqual(chatArgv(agentDir, s.ext));
    expect(agentDir.startsWith(tmpdir()) || agentDir.startsWith(realpathSync(tmpdir()))).toBe(true);
    // No auth.json and nothing else: pi has no model to call.
    expect(rec["files"]).toEqual([]);
    expect(rec["cwd"]).toBe(s.cwd);
    expect(existsSync(agentDir)).toBe(false);
  });

  it("returns pi's exit code and still removes the agent dir", async () => {
    const s = setup();
    expect(await launchChat(ctxFor({ ...s.env, FAKE_PI_EXIT: "7" }, s.cwd), s.ext)).toBe(7);
    expect(existsSync((s.record()["argv"] as string[])[1] ?? "")).toBe(false);
  });

  it("each launch gets its own fresh dir", async () => {
    const s = setup();
    await launchChat(ctxFor(s.env, s.cwd), s.ext);
    const first = (s.record()["argv"] as string[])[1];
    await launchChat(ctxFor(s.env, s.cwd), s.ext);
    expect((s.record()["argv"] as string[])[1]).not.toBe(first);
    expect(readdirSync(tmpdir()).filter((n) => n === (first ?? "").split("/").pop())).toEqual([]);
  });

  it("a missing pi is the M6-1 exit-code error (4, E_TOOL_NOT_FOUND) and starts nothing", async () => {
    const s = setup();
    const err = await launchChat(ctxFor({ PATH: join(s.dir, "empty"), FAKE_PI_OUT: s.out }, s.cwd), s.ext).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(CliError);
    expect(err).toMatchObject({ exit: EXIT.notFound, code: "E_TOOL_NOT_FOUND", message: "pi not found on PATH" });
    expect(existsSync(s.out)).toBe(false);
  });

  it("a missing extension is an internal error, not a pi run", async () => {
    const s = setup();
    const err = await launchChat(ctxFor(s.env, s.cwd), join(s.dir, "nope.js")).catch((e: unknown) => e);
    expect(err).toMatchObject({ exit: EXIT.error, code: "E_INTERNAL" });
    expect(existsSync(s.out)).toBe(false);
  });
});

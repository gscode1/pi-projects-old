// M6-3 (T2): the operator extension in a real pi 1.7.0 over pp-faux against a real projectd (started on demand by the
// extension itself) with a real pp-faux coordinator, in a temp HOME and agent dir (never the operator's ~/.pi).
//   1. RPC: `prompt "/pp hi"` is handled, writes a messages(channel='cli') row, makes zero provider requests, and the next
//      normal prompt's request holds neither the `/pp` text nor the reply.
//   2. pty (dev-only node-pty): chat mode on, lines typed idle and during a faux stream reach the coordinator and no
//      model; after `/pp off` a line makes exactly one provider call.

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hang_after, terminal, text } from "@pp/faux/script";
import { piEntry, resolvePiRoot } from "@pp/projectd";
import Database from "better-sqlite3";
import { describe, expect, inject, it, onTestFinished } from "vitest";
import { ensureHelperExecutable, runPty } from "./pty.ts";
import { FAUX_INIT, git, type Sandbox, sandbox } from "./sandbox.ts";

const FAUX_ENTRY = fileURLToPath(import.meta.resolve("@pp/faux"));
/** The `messages` pp-faux records for a first prompt of one user line (pi 1.7.0). */
const BASELINE_MESSAGES = 2;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(what: string, fn: () => T | undefined | false, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

interface Operator {
  s: Sandbox;
  agentDir: string;
  sessions: string;
  env: Record<string, string>;
  /** The operator pi's own provider requests (pp-faux's call log). */
  calls(): { index: number; messages: number; lastUserText: string }[];
  rows(): { channel: string; author: string; text: string }[];
  sessionText(): string;
  args(extra?: string[]): string[];
}

/** A registered project, a faux coordinator that answers every operator message, and an operator pi agent dir. */
async function operator(operatorScript: { steps: unknown[] }): Promise<Operator> {
  const s = sandbox();
  await git(s.repo, "init", "-q");
  writeFileSync(
    join(s.fauxDir, "coordinator.json"),
    JSON.stringify({
      steps: Array.from({ length: 8 }, (_, i) =>
        terminal("reply", { event_ids: "$delivered", text: `hello operator ${i}`, kind: "info" }, `r${i}`),
      ),
    }),
  );
  const init = await s.pp(["--json", ...FAUX_INIT]);
  expect(init.code, init.stderr).toBe(0);
  const agentDir = join(s.dir, "operator-agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "auth.json"), "{}\n", { mode: 0o600 });
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ defaultProvider: "pp-faux", defaultModel: "faux-1" }),
  );
  writeFileSync(join(agentDir, "faux-script.json"), JSON.stringify(operatorScript));
  const sessions = join(s.dir, "operator-sessions");
  const env = { ...s.env, PI_CODING_AGENT_DIR: agentDir, TERM: "xterm-256color" };
  const db = () =>
    new Database(join(s.env["XDG_DATA_HOME"] ?? "", "pi-projects", "repo", "project.db"), { readonly: true });
  return {
    s,
    agentDir,
    sessions,
    env,
    calls: () => {
      const f = join(agentDir, "faux-calls.jsonl");
      return existsSync(f)
        ? readFileSync(f, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l) as { index: number; messages: number; lastUserText: string })
        : [];
    },
    rows: () => {
      if (!existsSync(join(s.env["XDG_DATA_HOME"] ?? "", "pi-projects", "repo", "project.db"))) return [];
      let d: ReturnType<typeof db>;
      try {
        d = db();
      } catch {
        return [];
      }
      try {
        return d.prepare("SELECT channel, author, text FROM messages WHERE dir = 'in' ORDER BY id").all() as {
          channel: string;
          author: string;
          text: string;
        }[];
      } catch {
        return []; // projectd is still creating the store (the file exists before its tables do)
      } finally {
        d.close();
      }
    },
    sessionText: () =>
      existsSync(sessions)
        ? readdirSync(sessions, { recursive: true, encoding: "utf8" })
            .filter((f) => f.endsWith(".jsonl"))
            .map((f) => readFileSync(join(sessions, f), "utf8"))
            .join("\n")
        : "",
    args: (extra = []) => [
      piEntry(resolvePiRoot()),
      "--agent-dir",
      agentDir,
      "-ne",
      "-e",
      inject("piOperatorEntry"),
      "-e",
      FAUX_ENTRY,
      "--session-dir",
      sessions,
      "--offline",
      ...extra,
    ],
  };
}

/** A pty over `file args` in the operator's env, drained continuously (pi blocks on stdout writes when nobody reads). */
async function openPty(file: string, args: string[], op: Operator, env: Record<string, string> = op.env) {
  const pty = await import("node-pty");
  ensureHelperExecutable();
  const term = pty.spawn(file, args, { cwd: op.s.repo, env, cols: 120, rows: 40, name: "xterm-256color" });
  onTestFinished(() => term.kill());
  let screen = "";
  term.onData((d) => (screen += d));
  // eslint-disable-next-line no-control-regex -- stripping terminal escapes is the point
  const plain = () => screen.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()][A-Z0-9]/g, "");
  const type = async (line: string) => {
    term.write(line);
    await sleep(150);
    term.write("\r");
    await sleep(150);
  };
  return { term, plain, type };
}

describe("operator extension in a real pi (T2)", () => {
  it(
    "RPC: /pp is handled with zero provider requests; the next prompt's request holds neither /pp nor the reply",
    { timeout: 90_000 },
    async () => {
      const op = await operator({ steps: [text("ok")] });
      const pi: ChildProcessWithoutNullStreams = spawn(process.execPath, op.args(["--mode", "rpc"]), {
        cwd: op.s.repo,
        env: op.env,
      });
      onTestFinished(() => void pi.kill("SIGKILL"));
      let out = "";
      let err = "";
      pi.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
      pi.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
      const events = () =>
        out
          .split("\n")
          .filter((l) => l.startsWith("{"))
          .map((l) => JSON.parse(l) as { type: string; id?: string; command?: string; success?: boolean });
      const rpc = async (id: string, message: string) => {
        pi.stdin.write(JSON.stringify({ id, type: "prompt", message }) + "\n");
        return until(`response ${id} (${err.slice(0, 200)})`, () =>
          events().find((e) => e.type === "response" && e.id === id),
        );
      };

      expect(await rpc("1", "/pp hi")).toMatchObject({ command: "prompt", success: true });
      await until("the messages row", () => op.rows().length > 0);
      expect(op.rows()).toEqual([{ channel: "cli", author: "operator", text: "hi" }]);
      // The coordinator's reply arrives by the extension's long-poll and is stored as an entry, not a message.
      // (pi writes a session file only from the first assistant message, so the cursor file, which the extension stores
      // after it has drawn a page, is the signal that the reply entry exists.)
      const cursor = join(op.s.env["XDG_STATE_HOME"] ?? "", "pi-projects", "repo", "cursor");
      await until("the reply entry", () => existsSync(cursor) && /^m:/.test(readFileSync(cursor, "utf8")));
      expect(events().some((e) => e.type === "agent_start")).toBe(false);
      expect(op.calls()).toEqual([]);

      expect(await rpc("2", "a normal prompt")).toMatchObject({ success: true });
      await until("the model call", () => op.calls().length > 0);
      await until("agent_end", () => events().find((e) => e.type === "agent_end"));
      // One request whose context is the new user message and nothing else: the same 2 messages pi sends for a first
      // prompt in a pi without the extension (the pty test pins that baseline), so there is none for /pp or the reply.
      const [call, ...more] = op.calls();
      expect(more).toEqual([]);
      expect(call).toMatchObject({ index: 0, messages: BASELINE_MESSAGES });
      expect(call?.lastUserText).toContain("a normal prompt");
      // The entries are in the session file, but as `custom` entries: no message, so no model context.
      await until("the session file", () => op.sessionText().includes('"customType":"pp-sent"'));
      expect(op.sessionText()).toMatch(/"customType":"pp-post".*hello operator 0/);
    },
  );

  it(
    "pty: chat mode routes typed lines (one during a stream) to the coordinator and none to the model",
    { timeout: 150_000 },
    async () => {
      const op = await operator({ steps: [hang_after(2), text("model answer")] });
      const { term, plain, type } = await openPty(process.execPath, op.args(), op);
      await until("pi's editor", () => plain().length > 200 && /faux-1|pp-faux/.test(plain()), 60_000);

      await type("model line");
      await until("the streaming call", () => op.calls().length === 1);
      await type("/pp on");
      await until("the chat status", () => plain().includes("pp chat: repo"));
      await type("typed while streaming");
      await until("the steer line at the coordinator", () => op.rows().length === 1);
      term.write("\x1b"); // escape: abort the hung stream
      await sleep(500);
      await type("idle line");
      await until("both lines at the coordinator", () => op.rows().length === 2);
      await until("a coordinator reply on screen", () => plain().includes("hello operator"));
      expect(op.rows().map((r) => [r.channel, r.text])).toEqual([
        ["cli", "typed while streaming"],
        ["cli", "idle line"],
      ]);
      expect(op.calls()).toHaveLength(1);

      await type("/pp off");
      await until("the status gone", () => /chat mode off/.test(plain()));
      await type("after off");
      await until("exactly one more call", () => op.calls().length === 2);
      await sleep(500);
      const calls = op.calls();
      expect(calls).toHaveLength(2);
      expect(calls[1]?.lastUserText).toContain("after off");
      // The chat lines and the replies are not in the request: the context is the first prompt, its aborted answer
      // and the new line.
      expect(calls[0]?.messages).toBe(BASELINE_MESSAGES);
      expect(calls[1]?.messages).toBe(BASELINE_MESSAGES + 2);
      expect(op.rows()).toHaveLength(2);
    },
  );

  it(
    "pp chat: the launcher starts pi over an empty agent dir in always-on chat mode; /pp off is refused",
    { timeout: 120_000 },
    async () => {
      const op = await operator({ steps: [text("never called")] });
      const bin = join(op.s.dir, "bin");
      mkdirSync(bin);
      writeFileSync(
        join(bin, "pi"),
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(piEntry(resolvePiRoot()))} "$@"\n`,
        { mode: 0o755 },
      );
      const run = runPty(["chat"], { ...op.env, PATH: `${bin}:${op.env["PATH"] ?? ""}` }, op.s.repo);
      const type = async (line: string) => {
        run.write(line);
        await sleep(150);
        run.write("\r");
      };
      // The pp chat footer replaces pi's (D272): project and coordinator model, not "no model" and a context meter.
      await run.waitFor(/repo · coordinator \S+/, 60_000);
      await type("hello from pp chat");
      await until("the line at the coordinator", () => op.rows().length === 1);
      // Raw pty output: colour codes sit between the author and the text.
      await run.waitFor(/hello operator 0/);
      await type("/pp threads");
      await run.waitFor("no live threads");
      await type("/pp off");
      await run.waitFor("cannot be turned off");
      await type("still the coordinator");
      await until("the second line", () => op.rows().length === 2);
      expect(op.rows().map((r) => [r.channel, r.text])).toEqual([
        ["cli", "hello from pp chat"],
        ["cli", "still the coordinator"],
      ]);
      // The temp agent dir has no model and no auth: nothing here could have called one.
      expect(op.calls()).toEqual([]);
    },
  );
});

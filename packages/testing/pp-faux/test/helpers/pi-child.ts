// T2 helper: one real `pi --mode rpc` child (pinned 1.7.0) over pp-faux, in a temp root with its own HOME, agent dir
// and session dir. It mirrors the 03 §1.2 launch flags that matter here; it is not LocalChildHost (M2-1) and does not
// stand in for it. No real credential exists anywhere under the temp root.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CALLS_FILE, type FauxOwner, stageFauxScript } from "../../src/placement.ts";
import type { Script } from "../../src/script.ts";

export type Rec = Record<string, unknown> & { type: string };

const here = dirname(fileURLToPath(import.meta.url));
const FAUX_EXT = join(here, "../../src/index.ts");
const STAND_IN_EXT = join(here, "../fixtures/stand-in-package.ts");
const TOOLS = ["read", "grep", "find", "ls", "edit", "write", "bash", "report"];

function piCli(): string {
  let dir = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
  while (!existsSync(join(dir, "package.json"))) dir = dirname(dir);
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name: string; version: string };
  if (pkg.version !== "1.7.0") throw new Error(`pi pin mismatch: ${pkg.name}@${pkg.version}`);
  return join(dir, "dist/bundle/cli.js");
}

/** A temp project root: HOME with an empty pi agent dir, a repo, and a faux dir holding one script per owner. */
export function newRoot(base: string): string {
  mkdirSync(join(base, "home/.pi/agent"), { recursive: true, mode: 0o700 });
  mkdirSync(join(base, "repo"), { recursive: true });
  writeFileSync(join(base, "repo/README.md"), "# t2 repo\n");
  mkdirSync(join(base, "faux"), { recursive: true });
  return base;
}

export function writeScript(root: string, owner: FauxOwner, script: Script): void {
  writeFileSync(join(root, "faux", `${owner}.json`), JSON.stringify(script));
}

export class PiChild {
  readonly log: Rec[] = [];
  readonly child: ChildProcess;
  readonly agentDir: string;
  private buf = "";
  private err = "";
  private nextId = 1;
  private waiters: { pred: (r: Rec) => boolean; resolve: (r: Rec) => void }[] = [];
  readonly exited: Promise<void>;

  constructor(root: string, owner: FauxOwner, run: string, opts: { nudge?: boolean } = {}) {
    const stateDir = join(root, "state");
    this.agentDir = join(stateDir, "agents", run);
    const sessionDir = join(stateDir, "sessions", owner);
    mkdirSync(this.agentDir, { recursive: true, mode: 0o700 });
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(this.agentDir, "settings.json"),
      JSON.stringify({
        defaultProvider: "pp-faux",
        defaultModel: "faux-1",
        retry: { enabled: true, maxRetries: 1, baseDelayMs: 20, maxAgentDelayMs: 200 },
      }),
    );
    if (opts.nudge) writeFileSync(join(this.agentDir, "stand-in-nudge"), "");
    stageFauxScript({ fauxDir: join(root, "faux"), stateDir, owner, agentDir: this.agentDir });

    const env: Record<string, string> = { HOME: join(root, "home"), TERM: "dumb", NO_COLOR: "1" };
    for (const k of ["PATH", "TMPDIR", "LANG"]) {
      const v = process.env[k];
      if (v !== undefined) env[k] = v;
    }
    // -ne: no discovered extensions, so nothing from a developer's ~/.pi can load; only the two named here.
    const argv = [
      piCli(),
      ...["--mode", "rpc", "--offline", "-ne", "-e", FAUX_EXT, "-e", STAND_IN_EXT, "--no-mcp", "-nc", "-ns", "-na"],
      ...["--agent-dir", this.agentDir, "--session-dir", sessionDir, "--tools", TOOLS.join(",")],
    ];
    this.child = spawn(process.execPath, argv, { cwd: join(root, "repo"), stdio: ["pipe", "pipe", "pipe"], env });
    this.exited = new Promise((r) => this.child.once("exit", () => r()));
    this.child.stderr?.setEncoding("utf8").on("data", (d: string) => {
      if (this.err.length < 100_000) this.err += d;
    });
    this.child.stdout?.setEncoding("utf8").on("data", (chunk: string) => this.onData(chunk));
    this.child.stdin?.on("error", () => {});
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, "");
      this.buf = this.buf.slice(i + 1);
      if (line === "") continue;
      let rec: Rec;
      try {
        rec = JSON.parse(line) as Rec;
      } catch {
        rec = { type: "unparsable", line };
      }
      this.log.push(rec);
      this.waiters = this.waiters.filter((w) => {
        if (!w.pred(rec)) return true;
        w.resolve(rec);
        return false;
      });
    }
  }

  stderr(): string {
    return this.err;
  }

  /** Resolves with the first record from `from` on (already logged or future) that matches. */
  waitFor(pred: (r: Rec) => boolean, timeoutMs: number, what: string, from = 0): Promise<Rec> {
    const seen = this.log.slice(from).find(pred);
    if (seen !== undefined) return Promise.resolve(seen);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(new Error(`timeout waiting for ${what}; stderr: ${this.err.slice(-500)}`));
      }, timeoutMs);
      const waiter = {
        pred,
        resolve: (r: Rec) => {
          clearTimeout(timer);
          resolve(r);
        },
      };
      this.waiters.push(waiter);
    });
  }

  waitType(type: string, timeoutMs: number, from = 0): Promise<Rec> {
    return this.waitFor((r) => r.type === type, timeoutMs, type, from);
  }

  call(cmd: Record<string, unknown>, timeoutMs = 15_000): Promise<Rec> {
    const id = `c${this.nextId++}`;
    this.child.stdin?.write(`${JSON.stringify({ id, ...cmd })}\n`);
    return this.waitFor((r) => r.type === "response" && r.id === id, timeoutMs, `response to ${String(cmd.type)}`);
  }

  /** The provider calls pp-faux served in this child (its call log in the agent dir). */
  providerCalls(): { index: number }[] {
    const p = join(this.agentDir, CALLS_FILE);
    if (!existsSync(p)) return [];
    return readFileSync(p, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { index: number });
  }

  async kill(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    this.child.kill("SIGKILL");
    await this.exited;
  }
}

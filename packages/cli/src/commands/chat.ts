// `pp chat` (04 §5, D129): a launcher for pi with the operator extension in always-on chat mode; it has no UI of its
// own. It runs `pi --agent-dir <tmp> -ne -e <dist/pi-operator.js> --pp-chat --no-tools --no-session --offline` in the
// caller's cwd (D115) with inherited stdio, over a fresh empty agent dir (no `auth.json`, no models), so a typed line
// can only go to the coordinator. The dir is removed on exit and pi's exit code is returned. No `pi` on PATH is exit 4
// (D170).

import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, mkdtempSync, rmSync } from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CliError, EXIT, toolMissing, usage } from "../args.ts";
import type { Ctx, Result } from "../context.ts";
import type { Command } from "./command.ts";

/** The first executable `name` on `env.PATH`, like a shell would find it. */
export function findOnPath(name: string, env: Ctx["env"]): string | undefined {
  for (const dir of (env["PATH"] ?? "").split(delimiter)) {
    if (dir === "") continue;
    const file = join(dir, name);
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // not here
    }
  }
  return undefined;
}

/** `dist/pi-operator.js` next to this bundle (04 §7.5); the test build puts its copy beside its `pp` the same way. */
export function operatorExtensionPath(): string {
  return fileURLToPath(new URL("./pi-operator.js", import.meta.url));
}

/** pi's argv after the program name; the test of the launcher pins it. */
export function chatArgv(agentDir: string, extension: string): string[] {
  return ["--agent-dir", agentDir, "-ne", "-e", extension, "--pp-chat", "--no-tools", "--no-session", "--offline"];
}

/** Runs pi until it exits; resolves with its exit code (128 + n when a signal ended it). */
export async function launchChat(ctx: Ctx, extension: string): Promise<number> {
  const pi = findOnPath("pi", ctx.env);
  if (pi === undefined) throw toolMissing("pi");
  if (!existsSync(extension))
    throw new CliError(EXIT.error, "E_INTERNAL", `operator extension not found at ${extension}`);
  const agentDir = mkdtempSync(join(tmpdir(), "pp-chat-"));
  // pi owns the terminal: Ctrl-C reaches both of us in the foreground group, and only pi may act on it.
  const ignore = (): void => undefined;
  process.on("SIGINT", ignore);
  try {
    return await new Promise<number>((resolve, reject) => {
      const child = spawn(pi, chatArgv(agentDir, extension), { cwd: ctx.cwd, env: { ...ctx.env }, stdio: "inherit" });
      child.once("error", reject);
      child.once("close", (code, signal) => resolve(code ?? (signal === null ? 1 : 128 + signalNumber(signal))));
    });
  } finally {
    process.off("SIGINT", ignore);
    rmSync(agentDir, { recursive: true, force: true });
  }
}

const signalNumber = (signal: NodeJS.Signals): number => osConstants.signals[signal] ?? 1;

async function run(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  if (argv.length > 0) throw usage("pp chat takes no arguments");
  const code = await launchChat(ctx, operatorExtensionPath());
  return { data: { exit: code }, lines: [], exit: code };
}

export const chat: Command = {
  name: "chat",
  summary: "chat with the coordinator in pi (launcher)",
  usage: ["chat"],
  run,
};

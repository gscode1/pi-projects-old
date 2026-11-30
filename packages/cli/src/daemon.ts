// Finding and starting projectd for a project (02 §6.1 "Start on demand", 04 §5). `pp` connects to the project's
// operator socket; when nothing listens and the command may start projectd, it spawns `projectd --project <id>`
// detached (its own session, no stdio) from the bundle that ships beside `pp` (`dist/projectd.js`, 04 §7.5), then
// retries the connection for up to 10 s. The instance lock makes concurrent starts safe: a loser exits 75 and the
// winner's socket answers. Service-manager units (systemd/launchd) arrive with the watchdog (M9).

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { OperatorClient, socketPathFor } from "@pp/cli/client";
import { PpError } from "@pp/protocol";
import { CliError, EXIT } from "./args.ts";
import type { Ctx } from "./context.ts";
import type { ResolvedProject } from "./project.ts";

export const START_BUDGET_MS = 10_000;
const RETRY_MS = 50;

/** `hello.client`: `pp/<version>`, or the extension's `pp-pi/<version>` (`Ctx.client`, D129). */
const clientName = (ctx: Ctx): string => ctx.client ?? `pp/${__PP_PKG_VERSION__}`;

/** `dist/projectd.js` next to this bundle; the test build puts its projectd beside its `pp` the same way. */
export function projectdBin(): string {
  return fileURLToPath(new URL("./projectd.js", import.meta.url));
}

function socketOverride(ctx: Ctx): string | undefined {
  if (ctx.socket !== undefined) return ctx.socket;
  const env = ctx.env["PP_SOCKET"];
  return env !== undefined && env !== "" ? env : undefined;
}

export function socketFor(ctx: Ctx, p: ResolvedProject): string {
  return socketPathFor(p.id, ctx.env, socketOverride(ctx));
}

async function tryConnect(ctx: Ctx, socketPath: string, timeoutMs: number): Promise<OperatorClient | undefined> {
  try {
    return await OperatorClient.connect({ socketPath, client: clientName(ctx), timeoutMs });
  } catch (e) {
    if (e instanceof PpError && e.code === "E_UNAVAILABLE") return undefined;
    if (e instanceof PpError && e.code === "E_TIMEOUT") throw new CliError(EXIT.unreachable, e.code, e.message);
    throw e;
  }
}

/** Connects without starting anything; undefined when projectd is not running. */
export function connectIfRunning(ctx: Ctx, p: ResolvedProject): Promise<OperatorClient | undefined> {
  return tryConnect(ctx, socketFor(ctx, p), START_BUDGET_MS);
}

/** Connects, starting projectd on demand unless `--no-start`. Exit 3 when it is unreachable or did not start in 10 s. */
export async function connectOrStart(ctx: Ctx, p: ResolvedProject): Promise<OperatorClient> {
  const socketPath = socketFor(ctx, p);
  const first = await tryConnect(ctx, socketPath, START_BUDGET_MS);
  if (first !== undefined) return first;
  if (ctx.noStart) {
    throw new CliError(EXIT.unreachable, "E_UNAVAILABLE", `projectd is not running for ${p.id} (--no-start)`);
  }
  const bin = projectdBin();
  if (!existsSync(bin)) throw new CliError(EXIT.unreachable, "E_UNAVAILABLE", `projectd not found at ${bin}`);
  const override = socketOverride(ctx);
  const child = spawn(process.execPath, [bin, "--project", p.id, ...(override ? ["--socket", override] : [])], {
    cwd: p.paths.stateDir,
    env: { ...ctx.env },
    detached: true,
    stdio: "ignore",
  });
  let exitCode: number | null | undefined;
  child.once("exit", (code) => (exitCode = code));
  child.once("error", () => (exitCode = -1));
  child.unref();
  const deadline = Date.now() + START_BUDGET_MS;
  while (Date.now() < deadline) {
    const c = await tryConnect(ctx, socketPath, Math.max(1, deadline - Date.now()));
    if (c !== undefined) return c;
    // 75: another start won the lock; its socket answers soon. Anything else is a failed start.
    if (exitCode !== undefined && exitCode !== 75) {
      const why =
        exitCode === 78
          ? `; config or state invalid (run \`projectd --project ${p.id}\` to see why)`
          : `; see ${p.paths.projectdLog}`;
      throw new CliError(EXIT.unreachable, "E_UNAVAILABLE", `projectd exited ${String(exitCode)}${why}`);
    }
    await new Promise((r) => setTimeout(r, RETRY_MS));
  }
  throw new CliError(EXIT.unreachable, "E_UNAVAILABLE", `projectd did not start within ${START_BUDGET_MS / 1000} s`);
}

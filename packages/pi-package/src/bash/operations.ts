// `ppBashOperations(toolCallId)` (03 §2.1): a re-implementation of pi's `createLocalShellOperations` (bash.ts:115-189)
// that registers every shell group with projectd before the command runs (D35). pi's `BashOperations.exec` carries no
// tool call id, so the override builds one of these per call (D81).
//
// Kept from pi's contract: a timeout rejects `Error("timeout:<s>")`, an abort `Error("aborted")`, a signal death
// resolves 128 + n, and the call resolves after the shell exits once both pipes end or stay quiet for 100 ms
// (child-process.ts:38-79), so a quiet `cmd &` does not hold the tool. Changed: the shell gets a gate on fd 3, the
// group is killed TERM → grace → KILL by the package (pi's `killProcessTree` SIGSTOPs first on macOS and never TERMs),
// and a shell that reads its command from stdin is refused, because the gate needs the command in argv.

import { spawn } from "node:child_process";
import type { Socket } from "node:net";
import { constants as osConstants } from "node:os";
import type { BashOperations, getShellConfig } from "@earendil-works/pi-coding-agent";
import type { ShellExitPayload, ShellStartParams, WelcomeLimits } from "@pp/protocol";
import type { PackageChannel } from "../channel.ts";
import { GATE, GATE_OPEN } from "./gate.ts";
import { type GroupKill, killGroup, type ShellGroups } from "./groups.ts";

export type ShellConfig = ReturnType<typeof getShellConfig>;

export const STDIN_TRANSPORT_REFUSED =
  "pi-projects: this shell reads its command from stdin, which the register-before-run gate cannot hold; " +
  "configure a POSIX shell that takes the command in argv";

/** How long the call waits for output after the shell exited (pi's `waitForChildProcess`). */
export const QUIET_MS = 100;

export interface BashOpsDeps {
  channel: Pick<PackageChannel, "request" | "event">;
  limits: Pick<WelcomeLimits, "gate_ack_timeout_ms" | "shell_kill_grace_ms">;
  groups: ShellGroups;
  shellConfig: () => ShellConfig;
  kill?: GroupKill;
}

export function ppBashOperations(deps: BashOpsDeps, toolCallId: string): BashOperations {
  const kill = deps.kill ?? killGroup;
  return {
    exec: (command, cwd, o) =>
      new Promise((resolve, reject) => {
        const sh = deps.shellConfig();
        if (sh.commandTransport === "stdin") return reject(new Error(STDIN_TRANSPORT_REFUSED));
        if (o.signal?.aborted) return reject(new Error("aborted"));
        // `detached`: the shell leads its own session and group (pgid == sid == pid). `stdio[3]` is a fresh pipe that
        // libuv dup2s onto fd 3, which also closes the inherited agent socket there (S15b).
        const child = spawn(sh.shell, [...sh.args, GATE + command], {
          cwd,
          detached: true,
          stdio: ["ignore", "pipe", "pipe", "pipe"],
          env: o.env,
        });
        const pgid = child.pid;
        if (pgid === undefined) {
          child.once("error", (err) => reject(new Error(`cannot start ${sh.shell}: ${err.message}`)));
          return;
        }
        child.on("error", () => undefined);
        const gate = child.stdio[3] as Socket;
        // EPIPE when the shell is already gone: its exit is reported by `exit`.
        gate.on("error", () => undefined);
        deps.groups.add(pgid);

        let failure: Error | undefined;
        let timedOut = false;
        let aborted = false;
        let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
        let termTimer: NodeJS.Timeout | undefined;
        let quietTimer: NodeJS.Timeout | undefined;
        let ended = 0;
        let done = false;

        const stopping = () => failure !== undefined || timedOut || aborted || exited !== undefined;
        const termThenKill = () => {
          kill(pgid, "SIGTERM");
          termTimer ??= setTimeout(() => kill(pgid, "SIGKILL"), deps.limits.shell_kill_grace_ms);
        };
        const timeoutTimer =
          o.timeout === undefined
            ? undefined
            : setTimeout(() => {
                timedOut = true;
                termThenKill();
              }, o.timeout * 1000);
        const onAbort = () => {
          aborted = true;
          termThenKill();
        };
        o.signal?.addEventListener("abort", onAbort, { once: true });

        const finish = () => {
          if (done || exited === undefined) return;
          done = true;
          clearTimeout(quietTimer);
          clearTimeout(timeoutTimer);
          clearTimeout(termTimer);
          o.signal?.removeEventListener("abort", onAbort);
          const exit: ShellExitPayload = { pgid, code: exited.code };
          if (exited.signal !== null) exit.signal = exited.signal;
          deps.channel.event("shell_exit", exit);
          deps.groups.prune();
          if (failure !== undefined) return reject(failure);
          if (aborted) return reject(new Error("aborted"));
          if (timedOut) return reject(new Error(`timeout:${o.timeout}`));
          const signo = exited.signal === null ? undefined : osConstants.signals[exited.signal];
          resolve({ exitCode: exited.code ?? (signo === undefined ? 1 : 128 + signo) });
        };
        const rearm = () => {
          if (exited === undefined) return;
          clearTimeout(quietTimer);
          quietTimer = setTimeout(finish, QUIET_MS);
        };
        for (const s of [child.stdout, child.stderr]) {
          s?.on("data", o.onData);
          s?.on("data", rearm);
          s?.on("end", () => ++ended === 2 && finish());
        }
        child.once("exit", (code, signal) => {
          exited = { code, signal };
          if (ended === 2) finish();
          else rearm();
        });

        // Register before run (D35): the shell is blocked on the gate, and harmless, until projectd has committed
        // its `child_pgids` row and acked. No ack within `gate_ack_timeout_ms` (projectd dead or stalled), a refusal
        // (`E_STATE` while a stop is pending, D70) or channel EOF: the group is killed and the command never runs.
        const start: ShellStartParams = { tool_call_id: toolCallId, pgid };
        void deps.channel.request("shell_start", start, deps.limits.gate_ack_timeout_ms).then((res) => {
          if (res.ok && !stopping()) {
            gate.end(GATE_OPEN);
            return;
          }
          if (!res.ok && failure === undefined) {
            failure =
              res.e.code === "E_UNAVAILABLE"
                ? new Error(`supervisor unavailable: ${res.e.message}`)
                : new Error(`${res.e.code}: ${res.e.message}`);
          }
          kill(pgid, "SIGKILL");
          gate.destroy();
        });
      }),
  };
}

/** 03 §2.1 timeout clamp: bash has no default timeout in pi (F7), so the package always sets one. */
export function clampTimeout(
  timeout: number | undefined,
  limits: Pick<WelcomeLimits, "bash_default_timeout_s" | "bash_max_timeout_s">,
): number {
  const t = timeout !== undefined && Number.isFinite(timeout) && timeout > 0 ? timeout : limits.bash_default_timeout_s;
  return Math.min(t, limits.bash_max_timeout_s);
}

// The pi package that runs inside every child (03 §2), loaded with `-e`. Its async factory runs the D60 handshake
// in a fixed order:
//   (1) open the agent channel and install the EOF handler, so a projectd that dies mid-handshake takes the child
//       down (S22: 4-12 ms);
//   (2) send `hello{proto, pkg_version, pi_version, build}`;
//   (3) await `welcome` for 5 s (fixed) or throw, which fails pi's extension load (03 §1.6 check 1);
//   (4) register the role tools, the bash override, the hooks and the prompt sections from `welcome`;
//   (5) send `ready{active_tools, tools}` from `session_start`, the first point where `getActiveTools` works.
// pi reads RPC stdin only after the factory resolves, so no prompt is accepted before `welcome` (S22).

import net from "node:net";
import type { Duplex } from "node:stream";
import { type ExtensionAPI, VERSION } from "@earendil-works/pi-coding-agent";
import {
  type HelloPayload,
  PROTOCOL_MAJOR,
  PROTOCOL_VERSION,
  type ReadyPayload,
  RunStartPayload,
  WelcomePayload,
} from "@pp/protocol";
import { Value } from "typebox/value";
import { installBash } from "./bash/index.ts";
import { PackageChannel } from "./channel.ts";
import type { PackageContext } from "./context.ts";
import { BatchState } from "./hooks/batch.ts";
import { installHooks } from "./hooks/index.ts";
import { ChannelLog } from "./log.ts";
import { installPrompt } from "./prompt.ts";
import { RunTracker } from "./run.ts";
import { registerRoleTools } from "./tools/index.ts";

/** 03 §2: fixed, not from `welcome.limits` (there are no limits before `welcome`). */
export const WELCOME_WAIT_MS = 5000;
/** Exit code after channel EOF (03 §3.1: the child is gone within 5 s). */
export const EOF_EXIT_CODE = 1;
const PRE_WELCOME_LOG_LIMITS = { log_max_per_run: 64, log_max_bytes: 4096 };

export const PKG_VERSION: string = __PP_PKG_VERSION__;
export const BUILD: HelloPayload["build"] = __PP_TEST__ ? "test" : "release";

export interface StartDeps {
  /** The local transport: the inherited socketpair on fd 3 (03 §3.1, S15). */
  openTransport(): Duplex;
  exit(code: number): void;
  /** T1 only shortens it; the package itself always uses `WELCOME_WAIT_MS`. */
  welcomeWaitMs?: number;
}

export function helloPayload(): HelloPayload {
  return { proto: PROTOCOL_VERSION, pkg_version: PKG_VERSION, pi_version: VERSION, build: BUILD };
}

const major = (proto: string): number => Number.parseInt(proto.split(".")[0] ?? "", 10);

export async function startPackage(pi: ExtensionAPI, deps: StartDeps): Promise<PackageContext> {
  // (1)
  const channel = new PackageChannel(deps.openTransport(), () => deps.exit(EOF_EXIT_CODE));
  const log = new ChannelLog(channel, PRE_WELCOME_LOG_LIMITS);
  const run = new RunTracker();
  const waitMs = deps.welcomeWaitMs ?? WELCOME_WAIT_MS;
  let welcome: WelcomePayload | undefined;
  const welcomed = new Promise<WelcomePayload>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`pi-projects: no welcome within ${waitMs} ms`)), waitMs);
    timer.unref();
    channel.on("welcome", (p) => {
      clearTimeout(timer);
      if (welcome !== undefined) return log.write("warn", "second welcome ignored");
      if (!Value.Check(WelcomePayload, p)) return reject(new Error("pi-projects: invalid welcome payload"));
      if (major(p.proto) !== PROTOCOL_MAJOR) {
        return reject(new Error(`pi-projects: welcome proto ${p.proto}, package speaks ${PROTOCOL_VERSION}`));
      }
      welcome = p;
      resolve(p);
    });
  });
  channel.on("run_start", (p) => {
    if (!Value.Check(RunStartPayload, p)) return log.write("error", "invalid run_start payload ignored");
    log.newRun();
    run.start(p);
  });

  // (2), (3)
  channel.event("hello", helloPayload());
  const w = await welcomed;
  log.setLimits(w.limits);

  // (4)
  const ctx: PackageContext = {
    pi,
    channel,
    welcome: w,
    run,
    batch: new BatchState(),
    log: (level, msg, attrs) => log.write(level, msg, attrs),
  };
  registerRoleTools(ctx);
  installBash(ctx);
  installHooks(ctx);
  installPrompt(ctx);

  // (5) Once: a later session_start (a new or switched session) is not a new handshake.
  let readySent = false;
  pi.on("session_start", () => {
    if (readySent) return;
    readySent = true;
    const ready: ReadyPayload = {
      active_tools: pi.getActiveTools(),
      tools: pi.getAllTools().map((t) => ({ name: t.name, source: t.sourceInfo.path })),
    };
    channel.event("ready", ready);
  });
  return ctx;
}

/** pi extension factory (`ExtensionFactory` may return a Promise; pi awaits it before reading RPC stdin). */
export default async function piProjects(pi: ExtensionAPI): Promise<void> {
  await startPackage(pi, {
    openTransport: () => new net.Socket({ fd: 3, readable: true, writable: true }),
    exit: (code) => process.exit(code),
  });
}

// `projectd` entry point (04 §5 `projectd` CLI; 02 §4 startup order). Exit codes: 0 clean, 70 internal fatal,
// 75 already running, 78 config invalid, unknown project, downgrade refused, a test hook in a release build, or an
// unsafe operator-socket dir.

import { existsSync } from "node:fs";
import { operatorSocketPath } from "@pp/protocol";
import { type Clock, realClock } from "./clock/index.ts";
import { gapWatcher, intervalTicks, type TickSource } from "./clock/tick.ts";
import { writeAudit } from "./audit/audit.ts";
import { ConfigError, defaultsSnapshot, type EffectiveConfig, loadConfig } from "./config/load.ts";
import { PI_CATALOG_PRICES } from "./config/pi-catalog.ts";
import { PiPinError, resolvePiRoot } from "./host/launch.ts";
import { installCrashHandlers } from "./log/crash.ts";
import { type Level, Logger, safe, type LogSink } from "./log/logger.ts";
import { FileSink, StderrSink, writeCrashFile } from "./log/sinks.ts";
import { createIdGen } from "./ids.ts";
import { coreMethods, liveChildren, OperatorSocket, OpSockSetupError, ownedDirsFor } from "./opsock/index.ts";
import { osBootId, processStartMs, systemProcessTable } from "./os/proc.ts";
import { type Db, openProjectDb, StoreOpenError } from "./store/db.ts";
import { dataRoot, ensureStateDirs, type Env, globalConfigFile, isProjectId, statePaths } from "./store/layout.ts";
import { acquireInstanceLock, releaseInstanceLock } from "./store/lock.ts";
import { readLockHolder, recordBoot, recordCleanStop } from "./startup.ts";
import { BUILD, PI_PIN, PKG_VERSION } from "./version.ts";

export const EXIT = { ok: 0, internal: 70, running: 75, config: 78 } as const;

/** Test hooks that a release build refuses instead of ignoring (04 §8.6, D53). */
export const TEST_HOOK_ENV = ["PP_CLOCK", "PP_FAULT", "PP_TEST_EXTENSIONS", "PP_TEST_FAUX_DIR", "PP_BOOT_ID"] as const;

interface Args {
  project?: string;
  printDefaults: boolean;
  buildInfo: boolean;
  logLevel?: string;
  socket?: string;
}

function parseArgs(argv: readonly string[]): Args | string {
  const args: Args = { printDefaults: false, buildInfo: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    const [flag, inline] =
      a.startsWith("--") && a.includes("=")
        ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)]
        : [a, undefined];
    const value = (): string | undefined => inline ?? argv[++i];
    switch (flag) {
      case "--print-defaults":
        args.printDefaults = true;
        break;
      case "--build-info":
        args.buildInfo = true;
        break;
      case "--project":
      case "--log-level":
      case "--socket": {
        const v = value();
        if (v === undefined || v === "") return `${flag} needs a value`;
        if (flag === "--project") args.project = v;
        else if (flag === "--log-level") args.logLevel = v;
        else args.socket = v;
        break;
      }
      default:
        return `unknown argument ${JSON.stringify(a)}`;
    }
  }
  return args;
}

const out = (text: string) => process.stdout.write(text + "\n");
const err = (text: string) => process.stderr.write(`projectd: ${text}\n`);

export async function main(argv: readonly string[], env: Env): Promise<number> {
  if (!__PP_TEST__) {
    const set = TEST_HOOK_ENV.filter((k) => env[k] !== undefined);
    if (set.length > 0) {
      err(`E_CONFIG: test hook set in a release build: ${set.join(", ")}`);
      return EXIT.config;
    }
  }
  let bootIdOverride: string | undefined;
  let clock: Clock = realClock;
  let testTicks: ((tickMs: number) => TickSource) | undefined;
  if (__PP_TEST__) {
    const { readTestHooks, TestHookError } = await import("./testing/hooks.ts");
    try {
      const hooks = readTestHooks(env);
      bootIdOverride = hooks.bootId;
      if (hooks.clockFile !== undefined) {
        const { FileClock } = await import("./testing/clock-file.ts");
        const fileClock = new FileClock(hooks.clockFile, realClock);
        clock = fileClock;
        testTicks = (tickMs) => fileClock.ticks(tickMs);
      }
    } catch (e) {
      if (e instanceof TestHookError) {
        err(`E_CONFIG: ${e.message}`);
        return EXIT.config;
      }
      throw e;
    }
  }

  const args = parseArgs(argv);
  if (typeof args === "string") {
    err(`${args}; usage: projectd --project <id> | --print-defaults | --build-info`);
    return EXIT.config;
  }
  if (args.buildInfo) {
    out(JSON.stringify({ build: BUILD, test_hooks: __PP_TEST__, pkg_version: PKG_VERSION, pi_version: PI_PIN }));
    return EXIT.ok;
  }
  if (args.printDefaults) {
    out(JSON.stringify(defaultsSnapshot(), null, 2));
    return EXIT.ok;
  }
  if (args.project === undefined || !isProjectId(args.project)) {
    err("--project <id> is required");
    return EXIT.config;
  }

  // 03 §1.1: refuse to start unless the bundled pi is the pin; children are spawned from this root.
  try {
    resolvePiRoot();
  } catch (e) {
    if (e instanceof PiPinError) {
      err(`pi: ${e.message}`);
      return EXIT.config;
    }
    throw e;
  }

  const paths = statePaths(dataRoot(env), args.project);
  if (!existsSync(paths.stateDir)) {
    err(`unknown project ${args.project}: no state dir ${paths.stateDir} (run pp init)`);
    return EXIT.config;
  }
  ensureStateDirs(paths);

  // Step 1: instance lock (02 §6.2).
  if (!acquireInstanceLock(paths.stateDir).ok) {
    const holder = readLockHolder(paths.projectDb);
    err(holder ? `already running (pid ${holder.pid}, started ${holder.startedAt})` : "already running");
    return EXIT.running;
  }

  // Step 2: open the store, migrate (backup first), refuse a downgrade.
  let db: Db;
  try {
    db = openProjectDb(paths.projectDb, paths.backups, clock).db;
  } catch (e) {
    if (e instanceof StoreOpenError) {
      err(`store: ${e.message}`);
      return e.kind === "downgrade" ? EXIT.config : EXIT.internal;
    }
    throw e;
  }

  let config: EffectiveConfig;
  try {
    const settings = db.prepare("SELECT key, value FROM settings").all() as { key: string; value: string }[];
    const flags = args.logLevel === undefined ? undefined : { "log.level": args.logLevel };
    config = loadConfig({
      globalFile: globalConfigFile(env),
      projectFile: paths.configToml,
      settings,
      env,
      ...(flags ? { flags } : {}),
      prices: PI_CATALOG_PRICES,
    });
  } catch (e) {
    if (e instanceof ConfigError) {
      for (const i of e.issues) err(`invalid config: ${i.where}: ${i.key}: ${i.reason}`);
      db.close();
      return EXIT.config;
    }
    throw e;
  }

  const bootId = bootIdOverride ?? osBootId();
  const sinks: LogSink[] = [
    new FileSink(paths.projectdLog, {
      maxBytes: config.sizeBytes("log.max_bytes"),
      keep: config.number("log.keep"),
    }),
  ];
  if (!process.stderr.isTTY) sinks.push(new StderrSink());
  const logger: Logger = new Logger({
    clock,
    level: config.string("log.level") as Level,
    sinks,
    pid: process.pid,
    bootId,
    component: "projectd",
    correlation: { project_id: args.project },
    onFatal: () => writeCrashFile(paths.logs, clock.wallMs(), logger.ring),
  });
  installCrashHandlers(logger);

  // Listen before the boot row is visible, so a SIGTERM right after `started` is a clean stop, never the default
  // signal action.
  const stopSignal = new Promise<NodeJS.Signals>((resolve) => {
    process.once("SIGTERM", resolve);
    process.once("SIGINT", resolve);
  });

  // Step 3: boot row; a crash start counts toward safe mode.
  const boot = recordBoot(
    db,
    clock,
    {
      pid: process.pid,
      pidStart: processStartMs(process.pid) ?? clock.wallMs(),
      osBootId: bootId,
      pkgVersion: PKG_VERSION,
      piVersion: PI_PIN,
    },
    { crashStarts: config.number("safe.crash_starts"), crashWindowMs: config.durationMs("safe.crash_window") },
  );
  logger.info("started", {
    boot: boot.bootId,
    crash_start: boot.crashStart,
    enter_safe: boot.enterSafe,
    build: safe(BUILD),
  });

  // The tick (01 §3.1, §6): for now it only detects gaps; rungs, timers and polls join it in later milestones. It
  // also holds the event loop open. Under PP_CLOCK the harness's lines drive it instead of real time (04 §8.1).
  const tickMs = config.durationMs("clock.tick");
  const onTick = gapWatcher(clock, { tickMs, thresholdMs: config.durationMs("clock.gap_threshold") }, (g) => {
    // `int.gap`: internal and audited, never an operator post (01 §5.1). Its handling lands with M5-7.
    writeAudit(db, clock, {
      actor: "projectd",
      action: "clock_gap",
      detail: { kind: g.gap, dm_ms: g.dmMs, dw_ms: g.dwMs },
    });
    logger.warn("int.gap", { kind: safe(g.gap ?? ""), dm_ms: g.dmMs, dw_ms: g.dwMs });
  });

  // Step 11: the operator socket (03 §3.3). An unsafe dir or socket is fatal; it never fixes itself, so the exit is
  // 78 and the service manager does not restart into the same failure (`pp doctor --fix-perms`).
  const socketPath =
    args.socket ??
    operatorSocketPath({ platform: process.platform, env, uid: process.getuid?.() ?? 0, projectId: args.project });
  const lastMessage = db.prepare("SELECT max(id) AS id FROM messages").get() as { id: string | null };
  const projectRow = db.prepare("SELECT root FROM project WHERE id = 1").get() as { root: string } | undefined;
  let opsock: OperatorSocket;
  try {
    opsock = await OperatorSocket.open({
      socketPath,
      ownedDirs: ownedDirsFor(socketPath, args.socket === undefined),
      deps: {
        db,
        clock,
        ids: createIdGen(clock, undefined, lastMessage.id === null ? {} : { after: lastMessage.id }),
        projectId: args.project,
      },
      methods: coreMethods(),
      server: { root: projectRow?.root ?? "", pkgVersion: PKG_VERSION, piVersion: PI_PIN, build: BUILD },
      procs: systemProcessTable,
      liveChildren: () => liveChildren(db),
      log: logger.child("opsock"),
    });
  } catch (e) {
    if (!(e instanceof OpSockSetupError)) throw e;
    logger.error("opsock.setup_failed", { path: safe(socketPath) }, e);
    err(`operator socket: ${e.message}`);
    recordCleanStop(db, clock, boot.bootId);
    db.close();
    releaseInstanceLock();
    return EXIT.config;
  }
  logger.info("opsock.listening", { path: safe(socketPath) });

  // A waiting `replies.pull` re-checks each tick too, so a writer that forgets `notifyOutbound` costs latency only.
  const stopTicks = (testTicks ?? intervalTicks)(tickMs)(() => {
    onTick();
    opsock.notifyOutbound();
  });

  const signal = await stopSignal;
  stopTicks();
  logger.info("stopping", { signal: safe(signal) });
  await opsock.close();
  recordCleanStop(db, clock, boot.bootId);
  db.close();
  releaseInstanceLock(); // last (04 §7.4)
  return EXIT.ok;
}

main(process.argv.slice(2), process.env).then(
  (code) => process.exit(code),
  (e: unknown) => {
    err(`fatal: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    process.exit(EXIT.internal);
  },
);

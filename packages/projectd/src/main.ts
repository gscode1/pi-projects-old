// `projectd` entry point (04 §5 `projectd` CLI; 02 §4 startup order). Exit codes: 0 clean, 70 internal fatal,
// 75 already running, 78 config invalid, unknown project, downgrade refused, a test hook in a release build, or an
// unsafe operator-socket dir.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DaemonStopParams, operatorSocketPath } from "@pp/protocol";
import { ShellRegistry } from "./agent/shells.ts";
import { type Clock, realClock } from "./clock/index.ts";
import { deferWaitExpiries, gapExcessMs } from "./watchdog/gap.ts";
import { gapWatcher, intervalTicks, type TickSource } from "./clock/tick.ts";
import { writeAudit } from "./audit/audit.ts";
import { ConfigError, defaultsSnapshot, type EffectiveConfig, loadConfig } from "./config/load.ts";
import { PI_CATALOG_PRICES } from "./config/pi-catalog.ts";
import { type EnvInput, operatorPiAgentDir, PiPinError, piEntry, resolvePiRoot } from "./host/launch.ts";
import { LocalChildHost } from "./host/local.ts";
import type { TestSpawnHooks } from "./host/spawn-spec.ts";
import type { SpawnResult } from "./host/types.ts";
import { addCardMethods } from "./cards/methods.ts";
import { addOperatorVerbMethods, type OperatorVerbEnv } from "./opverbs/index.ts";
import type { CardEnv } from "./cards/env.ts";
import { expireWaits } from "./cards/expiry.ts";
import { checkInstructions } from "./instructions/pin.ts";
import { deferCardReminders, remindCards } from "./cards/reminders.ts";
import { CoordinatorActor } from "./coord/actor.ts";
import { reconcileFilesPuts, sweepFilesTmp } from "./files/recover.ts";
import { touchHeartbeat } from "./heartbeat.ts";
import { postStartupNotice, recoverRuns } from "./recover/index.ts";
import { directNtfy, type NtfyTarget, sendDueOutbox } from "./outbox/index.ts";
import { SafeMode } from "./recover/safe.ts";
import { auditOrphanWorktrees, deferDueExpiries, reconcileOutbox, sweepAgentDirs } from "./recover/sweep.ts";
import { restartCard } from "./cards/thread-tools.ts";
import { reportRunEnd } from "./thread/report/outcomes.ts";
import { fireDueTimers } from "./timers/fire.ts";
import { costTick } from "./cost/index.ts";
import { ThreadScheduler } from "./thread/scheduler.ts";
import { threadWorkspaceHooks } from "./thread/workspace-hooks.ts";
import { type AddressPolicy, publicAddressesOnly } from "./webfetch/address.ts";
import { webFetchLimits } from "./webfetch/handler.ts";
import { LocalWorkspaceProvider } from "./workspace/local.ts";
import { worktreesDir } from "./workspace/names.ts";
import { WorkspaceService } from "./workspace/service.ts";
import { ensureProjectRow } from "./coord/recover.ts";
import { addAttachMethods } from "./attach/methods.ts";
import { AttachHub } from "./attach/hub.ts";
import { installCrashHandlers } from "./log/crash.ts";
import { type Level, Logger, safe, type LogSink } from "./log/logger.ts";
import { FileSink, StderrSink, writeCrashFile } from "./log/sinks.ts";
import { createIdGen } from "./ids.ts";
import {
  coreMethods,
  defineMethod,
  liveChildren,
  type MethodTable,
  OperatorSocket,
  OpSockSetupError,
  ownedDirsFor,
} from "./opsock/index.ts";
import { Operations } from "./ops/operations.ts";
import { osBootId, type ProcessTable, processStartMs, systemProcessTable } from "./os/proc.ts";
import { RpcBackend } from "./rpc/backend.ts";
import { type Db, openProjectDb, StoreOpenError } from "./store/db.ts";
import { dataRoot, ensureStateDirs, type Env, globalConfigFile, isProjectId, statePaths } from "./store/layout.ts";
import { acquireInstanceLock, releaseInstanceLock } from "./store/lock.ts";
import { Txns } from "./store/txn.ts";
import { readLockHolder, recordBoot, recordCleanStop } from "./startup.ts";
import { BUILD, PI_PIN, PKG_VERSION } from "./version.ts";

export const EXIT = { ok: 0, internal: 70, running: 75, config: 78 } as const;

/** Test hooks that a release build refuses instead of ignoring (04 §8.6, D53). */
export const TEST_HOOK_ENV = [
  "PP_CLOCK",
  "PP_FAULT",
  "PP_TEST_EXTENSIONS",
  "PP_TEST_FAUX_DIR",
  "PP_TEST_CHAOS_DIR",
  "PP_BOOT_ID",
  "PP_TEST_FETCH_LOOPBACK",
] as const;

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
  let testSpawn: TestSpawnHooks | undefined;
  let fetchPolicy: AddressPolicy | undefined;
  if (__PP_TEST__) {
    const { readTestHooks, TestHookError } = await import("./testing/hooks.ts");
    try {
      const hooks = readTestHooks(env);
      bootIdOverride = hooks.bootId;
      if (hooks.faultRules.length > 0) {
        const { installFaultDriver } = await import("./fault/index.ts");
        const { FaultDriver } = await import("./fault/driver.ts");
        installFaultDriver(new FaultDriver(hooks.faultRules));
      }
      testSpawn = { testExtensions: hooks.testExtensions, fauxDir: hooks.fauxDir, chaosDir: hooks.chaosDir };
      // D110: the policy is a constructor dependency; only this test-build hook widens it, and only to 127.0.0.1.
      if (hooks.fetchLoopback) fetchPolicy = (a) => a === "127.0.0.1" || publicAddressesOnly(a);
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
  let piRoot: string;
  try {
    piRoot = resolvePiRoot();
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
  // The same inputs at start and for `pp config set|reload` (D196); `settings` rows are read when called.
  const buildConfig = (settings: { key: string; value: string }[]): EffectiveConfig => {
    const flags = args.logLevel === undefined ? undefined : { "log.level": args.logLevel };
    return loadConfig({
      globalFile: globalConfigFile(env),
      projectFile: paths.configToml,
      settings,
      env,
      ...(flags ? { flags } : {}),
      prices: PI_CATALOG_PRICES,
    });
  };
  try {
    config = buildConfig(db.prepare("SELECT key, value FROM settings").all() as { key: string; value: string }[]);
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
  for (const w of config.warnings) logger.warn("config.removed_key", { detail: safe(w) });

  // Listen before the boot row is visible, so a SIGTERM right after `started` is a clean stop, never the default
  // signal action. `daemon.stop` (04 §3) takes the same path.
  let requestStop: (cause: string) => void = () => undefined;
  const stopSignal = new Promise<string>((resolve) => {
    requestStop = resolve;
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
  // Alive from the boot row on: `pp watchdog check` must not see a missing heartbeat before the first tick (D243).
  touchHeartbeat(paths.heartbeat, new Date(clock.wallMs()));
  logger.info("started", {
    boot: boot.bootId,
    crash_start: boot.crashStart,
    enter_safe: boot.enterSafe,
    build: safe(BUILD),
  });

  const txns = new Txns(db);
  // A test build records every signal the host sends, for the M-INV foreign-kill check (testing/kill-ledger.ts).
  let procs: ProcessTable | undefined;
  if (__PP_TEST__) {
    const { recordingProcessTable } = await import("./testing/kill-ledger.ts");
    procs = recordingProcessTable(systemProcessTable, {
      path: join(paths.logs, "kill-ledger.jsonl"),
      boot: () => bootId,
      now: () => clock.wallMs(),
    });
  }
  const host = new LocalChildHost({
    entry: piEntry(piRoot),
    clock,
    bootId: () => bootId,
    ...(procs === undefined ? {} : { procs }),
  });
  const shells = new ShellRegistry({ db, txns, clock, host });
  let coordinator: CoordinatorActor | undefined;
  let threads: ThreadScheduler | undefined;
  const attachHub = new AttachHub();
  /** `tm.retention` (01 T27): the auto-close sweep, at most one at a time; set once the workspace service exists. */
  let retention: (() => Promise<unknown>) | undefined;

  // The tick (01 §3.1, §6): gap detection, the shell-group poll (D70) and the coordinator's rungs and deliveries. It
  // also holds the event loop open. Under PP_CLOCK the harness's lines drive it instead of real time (04 §8.1).
  const tickMs = config.durationMs("clock.tick");
  const onTick = gapWatcher(clock, { tickMs, thresholdMs: config.durationMs("clock.gap_threshold") }, (g) => {
    // `int.gap`: internal and audited, never an operator post (01 §5.1). Due `wake_me` timers fire once per owner at
    // this tick's `fireDueTimers`; due wait expiries move out by 5 min (D163).
    writeAudit(db, clock, {
      actor: "projectd",
      action: "clock_gap",
      detail: { kind: g.gap, dm_ms: g.dmMs, dw_ms: g.dwMs },
    });
    logger.warn("int.gap", { kind: safe(g.gap ?? ""), dm_ms: g.dmMs, dw_ms: g.dwMs });
    shells.forgetObservations();
    const deferred = deferWaitExpiries(db, clock.wallMs());
    if (deferred > 0) logger.info("gap.waits_deferred", { count: deferred });
    deferCardReminders(db, clock.wallMs());
    coordinator?.gap(gapExcessMs(g.dmMs, tickMs));
    threads?.gap();
  });

  // Step 11: the operator socket (03 §3.3). An unsafe dir or socket is fatal; it never fixes itself, so the exit is
  // 78 and the service manager does not restart into the same failure (`pp doctor --fix-perms`).
  const socketPath =
    args.socket ??
    operatorSocketPath({ platform: process.platform, env, uid: process.getuid?.() ?? 0, projectId: args.project });
  const lastMessage = db.prepare("SELECT max(id) AS id FROM messages").get() as { id: string | null };
  const ids = createIdGen(clock, undefined, lastMessage.id === null ? {} : { after: lastMessage.id });
  // `safe` mode on a store failure (02 §4, D154): every `Txns` transaction answers `E_STORE` while it holds.
  const push = () => config.boolean("channels.ntfy.enabled");
  // One target for both senders of the one ntfy channel: the outbox loop and `safe` mode's direct push (D237).
  const ntfyTarget = (): NtfyTarget => ({
    enabled: config.boolean("channels.ntfy.enabled"),
    url: config.string("channels.ntfy.url"),
    topic: config.string("channels.ntfy.topic"),
    tokenFile: config.string("channels.ntfy.token_file"),
  });
  const opsockRef: { current?: OperatorSocket } = {};
  const safeMode = new SafeMode({
    db,
    clock,
    ids,
    push,
    retryMs: config.durationMs("safe.retry"),
    notify: directNtfy(ntfyTarget),
    stderr: err,
    onOutbound: () => opsockRef.current?.notifyOutbound(),
    onChange: (active, cause) => logger.error(active ? "safe.entered" : "safe.exited", { cause: safe(cause) }),
  });
  txns.setGuard(safeMode);
  // A registered project gets its `project` row on the first start; an unregistered one runs without a coordinator.
  const registered = ensureProjectRow(db, paths.indexDb, args.project, clock);
  const projectRow = db.prepare("SELECT root, vcs FROM project WHERE id = 1").get() as
    { root: string; vcs: "git" | "none" } | undefined;
  const ops = new Operations({ txns, clock, ids, push: () => config.boolean("channels.ntfy.enabled") });
  // Decision cards (D10, D65, D66): `decision.answer`, the coordinator's card tools and T18 on the tick.
  const cards: CardEnv = {
    db,
    txns,
    clock,
    ids,
    ops,
    config,
    onOutbound: () => opsock.notifyOutbound(),
    onReady: () => threads?.kick(),
  };
  /** The `pp` verbs' env (D194-D197): set once the workspace service and the scheduler exist. */
  const verbEnv: { current?: OperatorVerbEnv } = {};
  let opsock: OperatorSocket;
  try {
    opsock = await OperatorSocket.open({
      socketPath,
      ownedDirs: ownedDirsFor(socketPath, args.socket === undefined),
      deps: {
        db,
        clock,
        ids,
        projectId: args.project,
        safeActive: () => safeMode.active,
        catchUpSilenceMs: () => config.durationMs("catch_up.silence"),
        coordinatorModel: () => config.string("models.default.coordinator"),
      },
      methods: addOperatorVerbMethods(
        addAttachMethods(
          addCardMethods(
            withDaemonStop(
              withCoordinatorKick(coreMethods(), () => coordinator?.kick()),
              (cause) => requestStop(cause),
            ),
            () => cards,
          ),
          { hub: attachHub, kick: () => threads?.kick() },
        ),
        () => verbEnv.current,
      ),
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
  opsockRef.current = opsock;
  logger.info("opsock.listening", { path: safe(socketPath) });

  // Workspaces (02 §5, D68, D100): thread transitions reach the state machine through its hooks (D101). Built before
  // recovery so a `done`/`failed` report finalized there records its D67 snapshot operation (reconcile runs it, step 6).
  const workspace =
    registered && projectRow !== undefined
      ? new WorkspaceService({
          db,
          txns,
          ops,
          clock,
          ids,
          provider: new LocalWorkspaceProvider({
            root: projectRow.root,
            vcs: projectRow.vcs,
            worktreesDir: worktreesDir(dataRoot(env), args.project),
          }),
          hooks: threadWorkspaceHooks({
            clock,
            ids,
            config,
            onOutbound: () => opsock.notifyOutbound(),
            onReady: () => threads?.kick(),
          }),
          limits: () => ({
            snapshotMaxFiles: config.number("workspace.snapshot_max_files"),
            snapshotMaxBytes: config.sizeBytes("workspace.snapshot_max_bytes"),
          }),
          push: () => config.boolean("channels.ntfy.enabled"),
        })
      : undefined;

  verbEnv.current = {
    ...cards,
    config,
    workspace,
    threads: () => threads,
    paths,
    buildConfig,
    background: (what, task) =>
      task.catch((e: unknown) => logger.error("opverbs.background_failed", { task: safe(what) }, e)),
  };

  // 02 §4 steps 4, 5 and 9 (D152): every child the previous projectd left is reaped and its run closed, in safe mode
  // too. The socket is already open, so an operator message sent from here on is stored and answered (FS-15).
  const recovery = await recoverRuns({
    db,
    txns,
    clock,
    ids,
    host,
    deadAfterAttempts: config.number("events.dead_after_attempts"),
    graceMs: config.durationMs("stop.term_grace"),
    reapMs: config.durationMs("stop.reap_confirm"),
    confirmMs: config.durationMs("stop.unkillable_after"),
    agentsDir: paths.agents,
    push,
    onOutbound: () => opsock.notifyOutbound(),
    successor: {
      env: { db, txns, clock, ids, config, ops, onOutbound: () => opsock.notifyOutbound() },
      // With the workspace service, a finalized terminal report records its D67 snapshot op; `reconcile` runs it.
      runEnd: reportRunEnd({
        config,
        onOutbound: () => opsock.notifyOutbound(),
        ...(workspace === undefined ? {} : { workspace }),
      }),
      digest: { windowMs: config.durationMs("digest.window"), maxHints: config.number("digest.max_hints") },
    },
  });
  db.prepare("UPDATE project SET safe = ? WHERE id = 1").run(boot.enterSafe ? 1 : 0);
  logger.info("recovered", { ...recovery });

  // Steps 6-8. `safe` mode makes no external effects, so the file and workspace reconcilers wait for a normal start.
  if (!boot.enterSafe) {
    // `files_put` (D104): settle rows a crash left pending, then drop orphaned temp files.
    reconcileFilesPuts({ db, txns, clock, ops, filesDir: paths.files });
    sweepFilesTmp({ db, filesDir: paths.files });
  }
  reconcileOutbox(txns, clock);
  deferDueExpiries(txns, clock);
  sweepAgentDirs(db, clock, paths.agents);
  auditOrphanWorktrees(db, clock, worktreesDir(dataRoot(env), args.project));

  // The coordinator (01 §2): recovered `down`, then started by the first deliverable event. `safe` mode makes no
  // deliveries (02 §4 step 11), so it gets no coordinator.
  if (registered && projectRow !== undefined && workspace !== undefined && !boot.enterSafe) {
    const auth: EnvInput = {
      authSource: config.string("auth.source") === "env" ? "env" : "auth.json",
      authEnvKeys: config.get("auth.env_keys") as string[],
    };
    const spawn = {
      piAgentDir: operatorPiAgentDir(env),
      // 04 §7.5: the package ships next to this bundle, at `dist/package/`.
      ppPackage: fileURLToPath(new URL("./package/index.js", import.meta.url)),
      processEnv: env,
      auth,
      ...(testSpawn === undefined ? {} : { test: testSpawn }),
    };
    const makeBackend = (res: SpawnResult, runId: string) =>
      new RpcBackend({
        child: res,
        clock,
        rpcLog: join(paths.logs, `rpc-${runId}.jsonl`),
        stderrLog: {
          path: join(paths.logs, `child-${runId}.stderr`),
          maxBytes: config.sizeBytes("log.child_max_bytes"),
        },
      });
    const expect = { pkgVersion: PKG_VERSION, piVersion: PI_PIN, build: BUILD } as const;
    // A worktree add a crash left pending is finished before any thread can be admitted (02 §4 step 6).
    const reconciled = await workspace.reconcile();
    logger.info("workspace.reconciled", { ...reconciled });
    coordinator = new CoordinatorActor({
      db,
      txns,
      clock,
      ids,
      ops,
      config,
      host,
      paths,
      root: projectRow.root,
      bootId: boot.bootId,
      spawn,
      makeBackend,
      expect,
      onOutbound: () => opsock.notifyOutbound(),
      log: logger.child("coordinator"),
      threadTools: { workspace, threads: () => threads, restartCard: restartCard(cards) },
    });
    coordinator.kick();
    // Threads (01 §1): admitted on each tick and on every reap; tools and outcomes register into these seams (M4).
    threads = new ThreadScheduler({
      db,
      txns,
      clock,
      ids,
      config,
      host,
      paths,
      bootId: boot.bootId,
      spawn,
      makeBackend,
      expect,
      shells,
      ops,
      attach: attachHub,
      webFetch: { limits: webFetchLimits(() => config), ...(fetchPolicy === undefined ? {} : { policy: fetchPolicy }) },
      runEnd: reportRunEnd({
        config,
        onOutbound: () => opsock.notifyOutbound(),
        onCoordinatorEvent: () => coordinator?.kick(),
        workspace,
      }),
      onOutbound: () => opsock.notifyOutbound(),
      log: logger.child("threads"),
    });
    threads.kick();
    // D210: a thread that becomes admissible (start, wake, answer, successor) is admitted after the commit, not at the tick.
    txns.onAdmissible(() => threads?.kick());
    retention = () => workspace.sweepRetention(config.number("workspace.retention_days"));
  } else {
    logger.info("coordinator.disabled", { registered, safe: boot.enterSafe });
  }

  // Step 10 (G3): one post after an unclean stop, once every reconciler has run.
  postStartupNotice(
    db,
    clock,
    { db, clock, ids, push: push(), onOutbound: () => opsock.notifyOutbound() },
    {
      crashStart: boot.crashStart,
      enteredSafe: boot.enterSafe,
      recovery,
      uncertainOps: (
        db.prepare("SELECT count(*) AS n FROM operations WHERE status = 'uncertain'").get() as { n: number }
      ).n,
    },
  );

  let sweeping = false;
  // A waiting `replies.pull` re-checks each tick too, so a writer that forgets `notifyOutbound` costs latency only.
  const stopTicks = (testTicks ?? intervalTicks)(tickMs)(() => {
    // The heartbeat of 04 §7.4: first, and in safe mode too, because a live tick is what `pp watchdog check` looks for.
    try {
      touchHeartbeat(paths.heartbeat, new Date(clock.wallMs()));
    } catch (e) {
      logger.warn("heartbeat.touch_failed", {}, e);
    }
    onTick();
    // `safe` mode (02 §4 step 11): no ladder, no deliveries, no timers; only the shell poll and the store retry run.
    // The scheduler's tick polls the shell rows (D70) itself, so it is polled here only when that tick is skipped.
    if (safeMode.tick() || boot.enterSafe) {
      void shells.poll();
      opsock.notifyOutbound();
      return;
    }
    if (threads === undefined) void shells.poll();
    if (threads !== undefined) {
      try {
        // `tm.wake_due` before the actors' tick, so a woken thread or coordinator event goes out on this tick.
        fireDueTimers({
          db,
          txns,
          clock,
          ids,
          config,
          onReady: () => threads?.kick(),
          onCoordinatorEvent: () => coordinator?.kick(),
        });
      } catch (e) {
        logger.error("timers.fire_failed", {}, e);
      }
    }
    if (threads !== undefined) {
      try {
        costTick({ db, txns, clock, ids, config, onOutbound: () => opsock.notifyOutbound() });
      } catch (e) {
        logger.error("cost.tick_failed", {}, e);
      }
    }
    void sendDueOutbox({ db, txns, clock, target: ntfyTarget });
    coordinator?.tick();
    threads?.tick();
    if (threads !== undefined) {
      try {
        expireWaits(cards);
        remindCards(cards);
        checkInstructions({ ...cards, push: config.boolean("channels.ntfy.enabled") }, paths.instructions);
      } catch (e) {
        logger.error("cards.wait_expiry_failed", {}, e);
      }
    }
    if (retention !== undefined && !sweeping) {
      sweeping = true;
      void retention()
        .catch((e: unknown) => logger.error("workspace.retention_failed", {}, e))
        .finally(() => (sweeping = false));
    }
    opsock.notifyOutbound();
  });

  const signal = await stopSignal;
  stopTicks();
  logger.info("stopping", { signal: safe(signal) });
  await threads?.stop();
  await coordinator?.stop();
  await opsock.close();
  recordCleanStop(db, clock, boot.bootId);
  db.close();
  releaseInstanceLock(); // last (04 §7.4)
  return EXIT.ok;
}

/** `message.send` also kicks the coordinator, so a reply does not wait for the next tick. */
function withCoordinatorKick(methods: MethodTable, kick: () => void): MethodTable {
  const send = methods.get("message.send");
  if (send !== undefined) {
    methods.set("message.send", {
      ...send,
      handle: (ctx, p) => {
        const r = send.handle(ctx, p);
        kick();
        return r;
      },
    });
  }
  return methods;
}

/** `daemon.stop` (04 §3, ancestry): answers first, then stops as on SIGTERM (§7.4 clean shutdown). */
function withDaemonStop(methods: MethodTable, stop: (cause: string) => void): MethodTable {
  methods.set(
    "daemon.stop",
    defineMethod({
      gate: "ancestry",
      params: DaemonStopParams,
      handle: () => {
        setImmediate(() => stop("daemon.stop"));
        return { stopping: true };
      },
    }),
  );
  return methods;
}

main(process.argv.slice(2), process.env).then(
  (code) => process.exit(code),
  (e: unknown) => {
    err(`fatal: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    process.exit(EXIT.internal);
  },
);

// The coordinator actor (01 §2, §3.4, §4): one serialized mailbox that owns the coordinator child. Every input (RPC
// signals, agent-stream events, prompt results, ticks, kicks) runs in arrival order; nothing else writes to the
// child's stdin or kills it. Times come only from the injected clock: rungs fire on ticks, never on timers, so a test
// drives the whole machine with a fake or lockstep clock.
//
// M3 scope (plan §4 M3-7): K1 (spawn with a minimal handoff), K2, K3 (operator events coalesced, D62; one-event mode
// after a failure, D61/D87), K4, K4b, K6 (kill + rotate + redeliver only the unacked ids), K8 (provider/transport
// error stop, D64), the run-end contract (01 §4), K5 on an overflow, and project-fault probes (01 §2.3) for launch
// and auth failures. M8-3 adds K5 at 80 % context (D224), K7 and the resume of its session (D226). M8-4 adds
// degraded mode with its backoff and templates (D229) and moves the project-fault state to `mode/fault.ts` (D228).

import { type InstructionsEnv, pinnedInstructions } from "../instructions/pin.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseDuration, type Payload, ROLE_TOOLS, type ToolName } from "@pp/protocol";
import { fault } from "../fault/index.ts";
import { type ActionKind, claimAction, encodeAction } from "../actor/action.ts";
import { Mailbox } from "../actor/mailbox.ts";
import { AgentChannel } from "../agent/channel.ts";
import { isOverflowStop, rotationFor } from "../agent/compaction.ts";
import type { HandshakeExpect, HandshakeResult, WelcomeBody } from "../agent/handshake.ts";
import { type LaunchContract, launchContract, launchHandshake } from "../agent/launch-check.ts";
import { recordLabel } from "../agent/labels.ts";
import { promptCoordinator } from "../agent/run-start.ts";
import { welcomeLimits } from "../agent/welcome.ts";
import { writeAudit } from "../audit/audit.ts";
import { enterDegradedIfDue, exitDegraded, isDegraded, templateAnswerDegraded } from "../mode/degraded.ts";
import {
  clearProjectFault,
  faultClass,
  probeDue,
  repeatArmed,
  setProjectFault,
  takeProbe,
  useRepeat,
} from "../mode/fault.ts";
import { failingChildren } from "../restart/provider.ts";
import type { BackendEvent, ChildBackend, CommandResult } from "../backend/types.ts";
import type { Clock } from "../clock/index.ts";
import type { EffectiveConfig } from "../config/load.ts";
import type { EnvInput } from "../host/launch.ts";
import { prepareSpawn, type TestSpawnHooks } from "../host/spawn-spec.ts";
import type { ChildHost, ChildIdentity, ExitInfo, SpawnResult } from "../host/types.ts";
import type { IdGen } from "../ids.ts";
import { unackedIds } from "../inbox/acks.ts";
import { type DigestLimits, flushDigest, flushDue, startWaitExpiries } from "../inbox/digest.ts";
import {
  commitDispatch,
  type CommittedDispatch,
  coordinatorCapped,
  coordinatorDeliverable,
  selectCoordinatorEvents,
} from "../inbox/dispatch.ts";
import { createDigest, enqueueEvent, type InboxContext } from "../inbox/events.ts";
import { postOperator } from "../inbox/posts.ts";
import { type SettleCause, settleDispatch } from "../inbox/settle.ts";
import { type Logger, safe } from "../log/logger.ts";
import type { Operations } from "../ops/operations.ts";
import {
  capabilitiesHash,
  capabilityFacts,
  promptStamp,
  readRepoContext,
  renderCapabilities,
  renderHandoff,
  welcomeSections,
} from "../prompts/index.ts";
import { ChildSignals } from "../rpc/signals.ts";
import { watchdogLimits } from "../watchdog/limits.ts";
import { GapGrace } from "../watchdog/gap.ts";
import { selectRung } from "../watchdog/rungs.ts";
import type { Db } from "../store/db.ts";
import type { StatePaths } from "../store/layout.ts";
import type { Txns } from "../store/txn.ts";
import { auditRung, auditStateChange } from "../trace/schema.ts";
import { writeRunStamp } from "../trace/stamp.ts";
import { recordTurnUsage, type UsagePool } from "../trace/usage.ts";
import { costLimits, evaluateCostMode, reserveGuard, templateAnswerOperatorEvents } from "../cost/index.ts";
import { projectGuard } from "../thread/admission.ts";
import { assertSettled, unsettledRequests } from "../requests/store.ts";
import { loadHandoff, loadMemory } from "./context.ts";
import { loadPromptEvents, renderDispatchPrompt } from "./prompt.ts";
import { filesCoordinatorHandlers } from "../files/handlers.ts";
import { memoryCoordinatorHandlers } from "../memory/coordinator.ts";
import { cardCoordinatorHandlers } from "../cards/coordinator.ts";
import { timerCoordinatorHandlers } from "../timers/wake.ts";
import { threadCoordinatorHandlers, type ThreadToolsWiring } from "./thread-tools/index.ts";
import { CoordinatorTools, type ToolRun } from "./tools.ts";

export type CoordState =
  "down" | "launching" | "idle" | "dispatching" | "streaming" | "settled" | "stopping" | "backoff";

export interface CoordinatorDeps {
  db: Db;
  txns: Txns;
  clock: Clock;
  ids: IdGen;
  ops: Operations;
  config: EffectiveConfig;
  host: ChildHost;
  paths: StatePaths;
  /** The project root: the coordinator's cwd. */
  root: string;
  /** `daemon_boots.id` of this projectd. */
  bootId: number;
  spawn: {
    /** The operator's pi agent dir (`operatorPiAgentDir`). */
    piAgentDir: string;
    /** The pi package entry (`-e`). */
    ppPackage: string;
    processEnv: Readonly<Record<string, string | undefined>>;
    auth: EnvInput;
    /** Test builds only (`readTestHooks`). */
    test?: TestSpawnHooks;
  };
  /** `RpcBackend` over the spawned child (T1 passes a fake). */
  makeBackend: (res: SpawnResult, runId: string) => ChildBackend;
  expect: HandshakeExpect;
  /** `OperatorSocket.notifyOutbound`. */
  onOutbound: () => void;
  log: Logger;
  /** Waits for a child's exit during a clean stop; real time is fine here, the bound is `stop.stdin_close`. */
  sleep?: (ms: number) => Promise<void>;
  /** The workspace service and thread runtime the thread tools need; absent: they answer `E_UNAVAILABLE`. */
  threadTools?: ThreadToolsWiring;
}

interface Child {
  runId: string;
  identity: ChildIdentity;
  backend: ChildBackend;
  channel: AgentChannel;
  exited: Promise<ExitInfo>;
  spawnedMono: number;
  /** The grace window after `int.gap` (01 §6): per child, so a new child starts without one. */
  grace: GapGrace;
  handshake: AbortController;
  /** The K1 handoff, sent with the first dispatch of a rotated session only. */
  handoff?: string;
  /** The dispatch and pool of the child's latest run: a turn that ends after projectd owns the child is still spend (D236). */
  lastRun?: Pick<Run, "dispatchId" | "pool">;
  /** Set once projectd owns the child's end (a kill or a clean stop): its events are consumed, not acted on. */
  owned: boolean;
}

interface Run extends ToolRun {
  mode: "initial" | "nudge";
  dispatchedMono: number;
  signals: ChildSignals;
  turns: number;
  /** `rpc.tool_end` count: a run with one made progress (01 §3.6). */
  progress: number;
  lastStop: { stopReason: string | null; errorMessage: string | null } | null;
  rotate: "now" | "at_settle" | null;
  /** Monotonic ms of `int.gap` deltas that are not run time (D73); the run deadline excludes them. */
  gapExcludedMs: number;
  /** Which cost pool the run's turns are charged to (01 §7): `operator_reserve` once a cap hit leaves it on the reserve. */
  pool: UsagePool;
  /** K9: a cost guard failed at a `turn_end`; the run is aborted after the current turn and its events requeued. */
  capStop: boolean;
  abortSent?: boolean;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const ROLE_TOOL_NAMES = new Set<string>([...ROLE_TOOLS.coordinator, ...ROLE_TOOLS.readonly, ...ROLE_TOOLS.code]);
/** 01 §3.6: free-resume waits, also the K8 hold of the requeued events. */
const RESUME_WAITS_MS = [30_000, 120_000, 300_000] as const;
/** pi 1.7.0's only preflight class it reports by text (spike S5, 01 T5). */
const AUTH_FAILURE = /No API key found/i;

export class CoordinatorActor {
  private readonly d: CoordinatorDeps;
  private readonly tools: CoordinatorTools;
  private readonly mailbox: Mailbox;
  private child: Child | undefined;
  private run: Run | undefined;
  private stopped = false;
  /** Monotonic ms the coordinator last became idle (K7's clock); undefined while it is not idle. */
  private idleSince: number | undefined;
  /** `degraded` retry backoff (01 §2.2): the next K1 time and the step. In memory: a restart retries at once. */
  private retryAt = 0;
  /** Hash of the `<capabilities>` text the live child was welcomed with (D273); undefined while none is. */
  private capsHash: string | undefined;
  private backoffStep = 0;

  constructor(d: CoordinatorDeps) {
    this.d = d;
    this.mailbox = new Mailbox((what, err) => d.log.error("coord.input_failed", { input: safe(what) }, err));
    this.tools = new CoordinatorTools({
      db: d.db,
      txns: d.txns,
      clock: d.clock,
      ids: d.ids,
      ops: d.ops,
      push: () => d.config.boolean("channels.ntfy.enabled"),
      onOutbound: d.onOutbound,
      run: () => this.toolRun(),
      handlers: new Map([
        ...filesCoordinatorHandlers({
          ...d,
          filesDir: d.paths.files,
          quotaBytes: () => d.config.sizeBytes("files.quota_bytes"),
        }),
        ...memoryCoordinatorHandlers(d),
        ...cardCoordinatorHandlers(d),
        ...timerCoordinatorHandlers(d),
        ...(d.threadTools
          ? threadCoordinatorHandlers({ ...d, ...d.threadTools, currentRun: () => this.toolRun() })
          : []),
      ]),
    });
  }

  /** The coordinator tools this actor answers (D77: all of `ROLE_TOOLS.coordinator`, none `E_UNAVAILABLE`). */
  registeredTools(): ToolName[] {
    return this.tools.registered();
  }

  /** The run tool calls belong to: set from T-dispatch until the run settles (`E_STALE_RUN` otherwise). */
  private toolRun(): ToolRun | undefined {
    const s = this.state();
    return s === "dispatching" || s === "streaming" ? this.run : undefined;
  }

  /** A deliverable coordinator event may exist (an operator message came in): check now instead of at the tick. */
  kick(): void {
    void this.enqueue("kick", () => this.step());
  }

  /** The 01 §3.1 tick: rungs, then K1/K3 if an event is deliverable. */
  tick(): void {
    // The tick's own time: the mailbox may run it after the clock has moved on (a loaded host, a harness that writes
    // lines faster than the actor handles them), and a rung must see the time the tick stood for.
    const at = this.d.clock.monotonicMs();
    void this.enqueue("tick", () => this.onTick(at));
  }

  /**
   * `int.gap` (01 §6): reset the watchdog baselines, grant one idle window of grace and take the gap out of the run
   * time, so a suspend never fires R8 (D73). `excessMs` is `gapExcessMs` of the gap's monotonic delta.
   */
  gap(excessMs: number): void {
    const at = this.d.clock.monotonicMs();
    void this.enqueue("gap", () => {
      const child = this.child;
      if (child === undefined) return;
      const run = this.run;
      child.grace.open(at, watchdogLimits(this.d.config, "coordinator").idleMs, run?.signals);
      if (run !== undefined) run.gapExcludedMs += excessMs;
    });
  }

  /** Resolves when every input queued so far has been handled (tests, shutdown). */
  drain(): Promise<void> {
    return this.mailbox.drain();
  }

  /** projectd shutdown: a clean stop of the child; an open dispatch is settled as a restart (not counted, D61). */
  stop(): Promise<void> {
    return this.enqueue("stop", async () => {
      this.stopped = true;
      const child = this.child;
      if (child === undefined) return;
      this.d.txns.tx("run_end", (db) => {
        if (this.run !== undefined) this.settle(db, this.run.dispatchId, "restart");
        this.markOwned(db, child, "kill", "shutdown");
      });
      this.run = undefined;
      await this.endChild(child, "projectd_stop", { clean: true });
    });
  }

  state(): CoordState {
    const r = this.d.db.prepare("SELECT coord_state FROM project WHERE id = 1").get() as
      { coord_state: CoordState } | undefined;
    return r?.coord_state ?? "down";
  }

  // ---- mailbox ----

  private enqueue(what: string, fn: () => void | Promise<void>): Promise<void> {
    return this.mailbox.enqueue(what, fn);
  }

  private step(): Promise<void> | void {
    if (this.stopped) return;
    // 01 §5.3: due hints become the digest first, so a digest alone wakes the coordinator (K1) or is dispatched (K3).
    const limits = this.digestLimits();
    if (flushDue(this.d.db, this.d.clock.wallMs(), limits) !== null) {
      this.d.txns.tx("dispatch", (db) => flushDigest(this.ctx(db), limits));
    }
    this.capabilitiesNotice();
    this.degradedHold();
    const s = this.state();
    if ((s === "down" || s === "idle") && this.cappedHold()) return;
    if ((s === "down" || s === "backoff") && this.deliverable() && this.probeAllows() && this.retryDue())
      return this.k1();
    if (s === "idle" && this.child !== undefined && this.deliverable() && this.probeAllows()) {
      if (this.faultClass() !== null) this.d.txns.tx("dispatch", (db) => takeProbe(db, this.d.clock, this.d.config));
      this.k3(this.child);
    }
  }

  /**
   * D273: a live change to a key `<capabilities>` lists (`workspace.push_remote`, `threads.ssh_agent`, `threads.bash_env_passthrough`) reaches the live
   * coordinator as one `notice` carrying the new text; a new child is welcomed with it instead.
   */
  private capabilitiesNotice(): void {
    if (this.child === undefined || this.capsHash === undefined) return;
    const facts = capabilityFacts(this.d.config);
    const hash = capabilitiesHash("coordinator", facts);
    if (hash === this.capsHash) return;
    this.capsHash = hash;
    this.d.txns.tx("dispatch", (db) =>
      enqueueEvent(this.ctx(db), {
        kind: "notice",
        target: "coordinator",
        payload: {
          text: `projectd: your <capabilities> changed. They now read:\n${renderCapabilities("coordinator", facts)}`,
        },
        dedupeKey: `capabilities:${hash}`,
      }),
    );
  }

  /** `degraded` (01 §2.2): the backoff step has come. */
  private retryDue(): boolean {
    return !isDegraded(this.d.db) || this.d.clock.wallMs() >= this.retryAt;
  }

  /** While degraded every operator message gets the template at once, also when no retry is due (D63, D229). */
  private degradedHold(): void {
    const { db, txns } = this.d;
    if (!isDegraded(db)) return;
    const pending = db
      .prepare(
        `SELECT 1 FROM events WHERE target = 'coordinator' AND origin = 'operator' AND status = 'queued'
           AND auto_answered_at IS NULL LIMIT 1`,
      )
      .get();
    if (pending !== undefined) txns.tx("dispatch", (tx) => void templateAnswerDegraded(this.postCtx(tx), this.retryAt));
  }

  /** 01 §2.2: retries wait 1, 2, 5, 10, 10 … min (`coordinator.backoff`, the last step repeats). */
  private scheduleRetry(): void {
    const steps = (this.d.config.get("coordinator.backoff") as string[]).map(parseDuration);
    this.retryAt = this.d.clock.wallMs() + (steps[Math.min(this.backoffStep, steps.length - 1)] ?? 600_000);
    this.backoffStep++;
  }

  private deliverable(): boolean {
    return coordinatorDeliverable(this.d.db, this.d.clock.wallMs());
  }

  private digestLimits(): DigestLimits {
    return { windowMs: this.d.config.durationMs("digest.window"), maxHints: this.d.config.number("digest.max_hints") };
  }

  /** The pinned `instructions.md` (D202): a change on disk is observed here and stays unused until confirmed. */
  private instructionsEnv(): InstructionsEnv {
    const { db, txns, clock, ids, config, onOutbound } = this.d;
    return { db, txns, clock, ids, push: config.boolean("channels.ntfy.enabled"), onOutbound };
  }

  // ---- K1, K2: spawn and handshake ----

  private async k1(): Promise<void> {
    const { db, txns, clock, config, paths } = this.d;
    const model = config.string("models.default.coordinator");
    const runId = this.d.ids();
    const agentDir = join(paths.agents, runId);
    // K7 left the session file of an idle stop: K1 then resumes that session (same generation, no handoff, no
    // rotation). A file that is gone falls back to a normal K1 with the handoff.
    const idleFile = (
      db.prepare("SELECT coord_idle_session_file AS f FROM project WHERE id = 1").get() as { f: string | null }
    ).f;
    const resume = idleFile !== null && existsSync(idleFile) ? idleFile : undefined;
    const gen = txns.tx("admit", (db) => {
      db.prepare("UPDATE project SET coord_idle_session_file = NULL WHERE id = 1").run();
      const g = (
        db
          .prepare(
            `UPDATE project SET coord_session_gen = coord_session_gen + ? WHERE id = 1
             RETURNING coord_session_gen AS g`,
          )
          .get(resume === undefined ? 1 : 0) as {
          g: number;
        }
      ).g;
      db.prepare(
        `INSERT INTO thread_runs (id, role, run_state, proc_status, agent_dir, daemon_boot_id, started_at)
         VALUES (?, 'coordinator', 'launching', 'spawning', ?, ?, ?)`,
      ).run(runId, agentDir, this.d.bootId, clock.wallMs());
      auditStateChange(db, clock, { machine: "run", subject: runId, from: "none", to: "launching", cause: "k1" });
      this.setState(db, "launching", "k1");
      return g;
    });

    let res: SpawnResult;
    let contract: LaunchContract;
    try {
      const spec = await prepareSpawn(
        {
          runId,
          role: "coordinator",
          coordinatorGen: gen,
          cwd: this.d.root,
          paths,
          piAgentDir: this.d.spawn.piAgentDir,
          ppPackage: this.d.spawn.ppPackage,
          model,
          processEnv: this.d.spawn.processEnv,
          auth: this.d.spawn.auth,
          ...(resume === undefined ? {} : { sessionFile: resume }),
        },
        this.d.spawn.test,
      );
      contract = launchContract(spec, model);
      res = await this.d.host.spawn(spec);
    } catch (err) {
      // 02 §3 step 4: the run never started; 01 T4: a launch that cannot start is a project fault (config).
      const detail = err instanceof Error ? err.message : String(err);
      txns.tx("admit", (db) => {
        db.prepare(
          `UPDATE thread_runs SET run_state = 'ended', proc_status = 'never_started', end_cause = 'spawn_failed',
             ended_at = ? WHERE id = ?`,
        ).run(clock.wallMs(), runId);
        auditStateChange(db, clock, {
          machine: "run",
          subject: runId,
          from: "launching",
          to: "ended",
          cause: "spawn_failed",
        });
        writeAudit(db, clock, {
          actor: "projectd",
          action: "launch_rejected",
          subject: runId,
          detail: { reason: "spawn", detail },
        });
        this.setState(db, "down", "spawn_failed");
        this.faultSet(db, "config", `spawn: ${detail}`, { probeFailed: true });
      });
      return;
    }

    const limits = welcomeLimits(config);
    const stamp = promptStamp("coordinator");
    const caps = capabilityFacts(config);
    this.capsHash = capabilitiesHash("coordinator", caps);
    // One observation per spawn: the stamp's hash and the section's text come from the same pinned version (D213).
    const pinned = pinnedInstructions(this.instructionsEnv(), paths.instructions);
    const runGen = txns.tx("admit", (db) => {
      const id = res.identity;
      db.prepare(
        `UPDATE thread_runs SET pid = ?, pgid = ?, pid_start = ?, os_boot_id = ?, containment = ?, proc_status = 'alive'
         WHERE id = ?`,
      ).run(id.leaderPid, id.pgid, id.leaderStart, id.osBootId, id.containment, runId);
      const g = (db.prepare("SELECT coord_run_gen AS g FROM project WHERE id = 1").get() as { g: number }).g;
      writeRunStamp(db, clock, {
        runId,
        model,
        limits: { welcome: limits, coordinator: this.limitsSnapshot() },
        configRevision: (db.prepare("SELECT coalesce(max(revision), 0) AS r FROM settings").get() as { r: number }).r,
        thinking: config.string("models.thinking.coordinator"),
        rolePromptHash: stamp.rolePromptHash,
        instructionsHash: pinned.hash,
        capabilitiesHash: capabilitiesHash("coordinator", caps),
        promptHashes: stamp.promptHashes,
        runGen: g,
      });
      return g;
    });

    const backend = this.d.makeBackend(res, runId);
    const child: Child = {
      runId,
      identity: res.identity,
      backend,
      channel: new AgentChannel(res.agent),
      exited: res.exited,
      spawnedMono: clock.monotonicMs(),
      grace: new GapGrace(),
      handshake: new AbortController(),
      owned: false,
    };
    if (gen > 1 && resume === undefined)
      child.handoff = renderHandoff(loadHandoff(db, config.number("coordinator.handoff_messages")));
    this.child = child;
    backend.onEvent((e) => void this.enqueue(`rpc.${e.type}`, () => this.onBackendEvent(child, e)));
    child.channel.onEvent((m, p) => void this.enqueue(`agent.${m}`, () => this.onAgentEvent(child, m, p)));
    child.channel.setRequestHandler((req) => (child === this.child ? this.tools.handle(req) : staleRun()));
    void child.channel.closed.then(() => this.enqueue("agent.closed", () => this.onChannelClosed(child)));

    const welcome: WelcomeBody = {
      role: "coordinator",
      run_id: runId,
      run_gen: runGen,
      limits,
      sections: welcomeSections("coordinator", {
        instructions: pinned.text,
        instructionsPending: pinned.pending_hash,
        memory: loadMemory(db),
        repoContext: readRepoContext(this.d.root, this.d.root, config.sizeBytes("threads.repo_context_max")),
        nowMs: clock.wallMs(),
        capabilities: caps,
      }),
      tool_names: [...ROLE_TOOLS.coordinator],
    };
    // 03 §1.6 checks 1-5 in one call (M3-5): only an ok result lets K2 make the coordinator idle.
    void launchHandshake(child.channel, backend, this.d.expect, welcome, contract, {
      signal: child.handshake.signal,
    }).then((r) => this.enqueue("handshake", () => this.onHandshake(child, r)));
  }

  private onHandshake(child: Child, r: HandshakeResult): Promise<void> | void {
    if (child !== this.child || child.owned) return;
    if (!r.ok) {
      // A start window that ran out is R0 (K6); every other rejection is 03 §1.6 → T4, a config fault.
      if (r.reason === "no_hello" || r.reason === "no_ready") return this.k6("wd.R0", { rung: "R0" });
      return this.launchRejected(child, r.reason, r.detail);
    }
    this.d.txns.tx("admit", (db) => this.setState(db, "idle", "k2"));
    return this.step();
  }

  private async launchRejected(child: Child, reason: string, detail: string): Promise<void> {
    this.d.txns.tx("admit", (db) => {
      writeAudit(db, this.d.clock, {
        actor: "projectd",
        action: "launch_rejected",
        subject: child.runId,
        detail: { reason, detail },
      });
      this.markOwned(db, child, "kill", "launch_rejected");
      this.faultSet(db, "config", `launch: ${reason}: ${detail}`, { probeFailed: true });
    });
    await this.endChild(child, "launch_rejected", { clean: false });
  }

  // ---- K3: dispatch ----

  private k3(child: Child): void {
    let text = "";
    const committed = this.d.txns.tx("dispatch", (db) => {
      const ctx = this.ctx(db);
      const eventIds = selectCoordinatorEvents(ctx);
      if (eventIds.length === 0) return undefined;
      const c = commitDispatch(ctx, { owner: "coordinator", threadRunId: child.runId, mode: "initial", eventIds });
      startWaitExpiries(ctx, c.dispatchId, this.d.config.durationMs("waits.coordinator_expiry"));
      this.setState(db, "dispatching", "k3");
      text = renderDispatchPrompt({
        mode: "initial",
        runGen: c.runGen,
        events: loadPromptEvents(db, c.dispatchId),
        ...(child.handoff === undefined ? {} : { handoff: child.handoff }),
      });
      return c;
    });
    if (committed === undefined) return;
    delete child.handoff;
    this.beginRun(child, committed, "initial", text);
  }

  private beginRun(child: Child, c: CommittedDispatch, mode: Run["mode"], text: string): void {
    const now = this.d.clock.monotonicMs();
    const run: Run = {
      dispatchId: c.dispatchId,
      runGen: c.runGen,
      scope: c.scopeEventId,
      terminalAccepted: false,
      mode,
      dispatchedMono: now,
      signals: new ChildSignals(this.d.clock, ROLE_TOOL_NAMES),
      turns: 0,
      progress: 0,
      lastStop: null,
      rotate: null,
      gapExcludedMs: 0,
      // Dispatched under `capped`: only operator events were selected, and they are answered from the reserve (D72).
      pool: coordinatorCapped(this.d.db) && hasOperatorEvent(this.d.db, c.dispatchId) ? "operator_reserve" : "normal",
      capStop: false,
    };
    this.run = run;
    child.lastRun = run;
    // The prompt result is an input like any other: the mailbox never waits on the child.
    promptCoordinator(child.channel, child.backend, { runGen: c.runGen, delivered: c.delivered, text }).then(
      (res) => void this.enqueue("rpc.prompt", () => this.onPromptResult(child, run, res)),
      // A closed channel: the child is dying (03 §3.1); its exit or EOF is handled as such.
      () => undefined,
    );
    // The stdin write is issued: the 02 §7.1 "Dispatch" effect boundary (04 §8.2).
    if (__PP_TEST__) fault.at("dispatch:after_effect");
  }

  private onPromptResult(child: Child, run: Run, res: CommandResult): Promise<void> | void {
    if (child !== this.child || run !== this.run || child.owned || res.ok) return;
    // 01 T5 (coordinator): an auth preflight failure is a project fault, not a coordinator failure.
    if (AUTH_FAILURE.test(res.error)) {
      this.d.txns.tx("run_end", (db) => {
        this.settle(db, run.dispatchId, "prompt_rejected");
        this.markOwned(db, child, "kill", "prompt_rejected");
        this.faultSet(db, "auth", res.error, { probeFailed: true });
      });
      this.run = undefined;
      return this.endChild(child, "prompt_rejected", { clean: false });
    }
    return this.k6("rpc.prompt_failed");
  }

  // ---- inputs from the child ----

  private onBackendEvent(child: Child, e: BackendEvent): Promise<void> | void {
    // A turn that finishes while a stop, K5 or K6 owns the child is spend: recorded, no guard (D236).
    if (e.type === "turn_end" && child.owned && child.lastRun !== undefined) {
      const last = child.lastRun;
      this.d.txns.tx(
        "turn_end",
        (db) =>
          void recordTurnUsage(db, this.d.clock, { dispatchId: last.dispatchId, pool: last.pool, usage: e.usage }),
      );
      return;
    }
    if (child !== this.child || child.owned) return;
    const run = this.run;
    run?.signals.apply(e);
    switch (e.type) {
      case "agent_start":
        if (this.state() === "dispatching") {
          this.d.txns.tx("dispatch", (db) => {
            this.setRunState(db, child.runId, "dispatching", "streaming", "agent_start");
            this.setState(db, "streaming", "agent_start");
          });
        }
        return;
      case "tool_end":
        if (run !== undefined) run.progress++;
        return;
      case "message_end":
        if (run === undefined) return;
        run.lastStop = { stopReason: e.stopReason, errorMessage: e.errorMessage };
        if (rotationFor({ kind: "message_end", stopReason: e.stopReason, errorMessage: e.errorMessage }) === "now") {
          run.rotate = "now";
        }
        if (e.stopReason !== "error") this.faultClearOnProgress();
        return;
      case "turn_end": {
        if (run === undefined) return;
        this.d.txns.tx("turn_end", (db) => {
          recordTurnUsage(db, this.d.clock, { dispatchId: run.dispatchId, usage: e.usage, pool: run.pool });
          this.costGuard(db, run);
        });
        // K9 (01 §2.1): abort after the current turn; `agent_settled{aborted}` ends the run in place.
        if (run.capStop && !run.abortSent) {
          run.abortSent = true;
          void child.backend.abort().then(
            () => undefined,
            () => undefined,
          );
        }
        run.turns++;
        if (e.usage.input_tokens + e.usage.output_tokens > 0) this.faultClearOnProgress();
        // R7 turn cap (01 §3.3): a run past `limits.coordinator.turns` is a coordinator failure.
        if (run.turns > this.d.config.number("limits.coordinator.turns")) return this.k6("wd.R7", { rung: "R7" });
        return;
      }
      case "agent_settled":
        return this.onSettled(child, e.aborted);
      case "exit":
        // 01 K6: an exit nobody asked for. During the handshake the closed channel rejects the launch instead.
        if (this.state() === "launching") return;
        return this.k6("rpc.exit");
      default:
        return;
    }
  }

  private onAgentEvent(child: Child, m: string, p: Payload): Promise<void> | void {
    if (child !== this.child || child.owned) return;
    const run = this.run;
    if (m === "run_label" || m === "compaction_blocked") {
      recordLabel(
        {
          db: this.d.db,
          clock: this.d.clock,
          post: (text) => postOperator(this.postCtx(this.d.db), { kind: "notice", text }),
        },
        { runId: child.runId, runGen: run?.runGen ?? 0 },
        m,
        p,
      );
    }
    if (m !== "compaction_blocked" || run === undefined) return;
    const reason = typeof p["reason"] === "string" ? p["reason"] : "";
    const rotation = rotationFor({ kind: "compaction_blocked", reason });
    if (rotation === "now") return this.k5(child, "overflow");
    if (rotation === "at_settle") run.rotate = "at_settle";
  }

  private onChannelClosed(child: Child): Promise<void> | void {
    if (child !== this.child || child.owned) return;
    // The handshake reports a close while launching; later, the stream is the child's identity (03 §3.1): kill.
    if (this.state() === "launching") return;
    return this.k6("agent.eof");
  }

  // ---- run end (01 §4) ----

  private onSettled(child: Child, aborted: boolean): Promise<void> | void {
    const run = this.run;
    if (run === undefined) return;
    const unacked = unackedIds(this.d.db, run.dispatchId);
    // K9: the abort is ours. A run on the normal pool while the project is capped (a thread or a later turn hit the
    // cap) is not nudged either: its events go back to the queue and `step` delivers the operator ones on the reserve.
    const capStopped = run.capStop || (run.pool === "normal" && coordinatorCapped(this.d.db));
    if (capStopped && (aborted || unacked.length > 0)) return this.k9(child, run);
    // Nothing else of ours aborts a coordinator run: an abort is a failure of the run.
    if (aborted) return this.k6("aborted");
    const stop = run.lastStop;
    const errorStop = stop?.stopReason === "error";
    if (unacked.length === 0) {
      this.unsettledNotice(run);
      return this.pass(child, run);
    }
    if (run.rotate === "now" || (errorStop && stop !== null && isOverflowStop(stop))) return this.k5(child, "overflow");
    if (errorStop) return this.k8(run, stop?.errorMessage ?? null);
    const streak = (this.d.db.prepare("SELECT coord_miss_streak AS n FROM project WHERE id = 1").get() as { n: number })
      .n;
    if (streak === 0) return this.k4b(child, run);
    return this.k6("run_end_miss", { missed: true });
  }

  /**
   * D273: a run that acked everything without a terminal tool (a `thread_cancel` can) never met the terminal check.
   * An open request with nothing live on it becomes one `notice` per request, so the next run must settle it.
   */
  private unsettledNotice(run: Run): void {
    if (run.terminalAccepted) return;
    const first = unsettledRequests(this.d.db)[0];
    if (first === undefined) return;
    this.d.txns.tx("run_end", (db) => {
      let text = "";
      try {
        assertSettled(db);
      } catch (e) {
        text = e instanceof Error ? e.message : String(e);
      }
      enqueueEvent(this.ctx(db), {
        kind: "notice",
        target: "coordinator",
        payload: { text: `projectd: an operator request is open and nothing settles it.\n${text}` },
        dedupeKey: `unsettled:${first.event_id}:${run.dispatchId}`,
      });
    });
  }

  /** K4: D ⊆ A. Clears the miss streak and, with progress, the provider-error streak (D64). */
  private pass(child: Child, run: Run): Promise<void> | void {
    this.d.txns.tx("run_end", (db) => {
      this.settle(db, run.dispatchId, "passed");
      db.prepare("UPDATE project SET coord_miss_streak = 0 WHERE id = 1").run();
      if (run.progress > 0 && this.faultClass() === null) {
        db.prepare("UPDATE project SET coord_provider_error_streak = 0 WHERE id = 1").run();
      }
      this.setRunState(db, child.runId, null, "settled", "k4");
      this.setState(db, "idle", "k4");
      // 01 §2.2: one run that passes the run-end check ends `degraded` and clears the retry backoff.
      if (exitDegraded(this.postCtx(db), this.d.config)) {
        this.retryAt = 0;
        this.backoffStep = 0;
      }
    });
    this.run = undefined;
    if (run.rotate === "at_settle") return this.k5(child, "compaction");
    return this.rotateAtContextLimit(child);
  }

  /** K5 at `coordinator.rotate_context_pct` (D224): pi's own context estimate is read once per settled run. */
  private async rotateAtContextLimit(child: Child): Promise<void> {
    const limit = this.d.config.number("coordinator.rotate_context_pct");
    const usage = await child.backend.getContextUsage().catch(() => null);
    // The mailbox is serial but this await is not: a child replaced or owned meanwhile is not ours to rotate.
    if (child !== this.child || child.owned || this.run !== undefined) return this.step();
    if (usage?.percent != null && usage.percent >= limit) {
      this.d.txns.tx("run_end", (db) =>
        writeAudit(db, this.d.clock, {
          actor: "projectd",
          action: "coordinator_rotate",
          subject: child.runId,
          detail: { why: "context", percent: Math.round(usage.percent ?? 0), limit },
        }),
      );
      return this.k5(child, "context");
    }
    return this.step();
  }

  /** K4b: one in-place re-prompt redelivering only the unacked ids in nudge mode; not a failure (D16). */
  private k4b(child: Child, run: Run): void {
    let text = "";
    const committed = this.d.txns.tx("run_end", (db) => {
      const ctx = this.ctx(db);
      const s = this.settle(db, run.dispatchId, "run_end_miss");
      db.prepare("UPDATE project SET coord_miss_streak = 1 WHERE id = 1").run();
      this.setRunState(db, child.runId, null, "settled", "k4b");
      const again = this.redeliverable(ctx, s.requeued);
      if (again.length === 0) {
        this.setState(db, "idle", "k4b");
        return undefined;
      }
      const c = commitDispatch(ctx, {
        owner: "coordinator",
        threadRunId: child.runId,
        mode: "nudge",
        eventIds: again,
        continues: run.dispatchId,
      });
      this.setState(db, "dispatching", "k4b");
      text = renderDispatchPrompt({ mode: "nudge", runGen: c.runGen, events: loadPromptEvents(db, c.dispatchId) });
      return c;
    });
    this.run = undefined;
    if (committed === undefined) return void this.step();
    this.beginRun(child, committed, "nudge", text);
  }

  /** Requeued ids as a dispatch list: events stay, hints go back into one new digest (02 §1.2). */
  private redeliverable(ctx: InboxContext, requeued: readonly string[]): string[] {
    const kinds = ctx.db.prepare("SELECT kind FROM events WHERE id = ?");
    const hints: string[] = [];
    const out: string[] = [];
    for (const id of requeued) {
      if ((kinds.get(id) as { kind: string }).kind === "hint") hints.push(id);
      else out.push(id);
    }
    if (hints.length > 0) out.push(createDigest(ctx, hints));
    return out;
  }

  /**
   * K8 (D64): a provider/transport error stop is neither a miss nor a failure. The unacked events wait the
   * free-resume time; a second consecutive stop without progress sets `provider_down` (01 §2.3).
   */
  private k8(run: Run, errorMessage: string | null): Promise<void> | void {
    const { config } = this.d;
    // Repeat rule (D64, K6): a no-progress stop of the child whose lone fault another child's probe cleared is its own
    // failure, not a second fault. Read-only here; the failure path records its use.
    if (run.progress === 0 && this.faultClass() === null && repeatArmed(this.d.db, "coordinator")) {
      this.d.txns.tx("run_end", (db) => {
        useRepeat(db, this.d.clock, "coordinator");
        db.prepare("UPDATE project SET coord_provider_error_streak = 0 WHERE id = 1").run();
      });
      return this.k6("provider_repeat");
    }
    this.d.txns.tx("run_end", (db) => {
      const faulted = this.faultClass() !== null;
      let streak = (
        db.prepare("SELECT coord_provider_error_streak AS n FROM project WHERE id = 1").get() as { n: number }
      ).n;
      // Frozen while a fault is set; reset only by progress (01 §2.3).
      if (!faulted) streak = run.progress > 0 ? 0 : streak + 1;
      // A thread's `provider_down` rule counts the coordinator among the children that failed without progress (D150).
      writeAudit(db, this.d.clock, {
        actor: "projectd",
        action: "provider_error_stop",
        subject: "coordinator",
        detail: { progress: run.progress > 0, streak, faulted },
      });
      db.prepare("UPDATE project SET coord_provider_error_streak = ? WHERE id = 1").run(streak);
      const wait = RESUME_WAITS_MS[Math.min(Math.max(streak - 1, 0), RESUME_WAITS_MS.length - 1)] ?? 0;
      this.settle(db, run.dispatchId, "provider_error", this.d.clock.wallMs() + wait);
      const child = this.child;
      if (child !== undefined) this.setRunState(db, child.runId, null, "settled", "k8");
      this.setState(db, "idle", "k8");
      // D20: this child's second consecutive stop without progress, or two distinct children without progress in the window.
      const distinct = failingChildren(db, this.d.clock.wallMs() - config.durationMs("faults.window"));
      if (
        !faulted &&
        (streak >= config.number("faults.provider_down_consecutive") ||
          distinct >= config.number("faults.provider_down_children"))
      ) {
        this.providerDown(db, errorMessage ?? "provider error", distinct >= 2 ? null : "coordinator");
      }
    });
    this.run = undefined;
  }

  /**
   * K9 (01 §2.1, §7, D72): a cost guard stopped the run in place. Its unacked events go back to `queued`, not counted
   * and not a failure; the child lives on. Under `capped` the next `step` delivers only operator events, from the
   * reserve, or template-answers them when the reserve is exhausted.
   */
  private k9(child: Child, run: Run): Promise<void> | void {
    this.d.txns.tx("run_end", (db) => {
      auditRung(db, this.d.clock, {
        rung: "R7",
        subject: "coordinator",
        runGen: run.runGen,
        successor: "cap_stop",
        detail: { pool: run.pool },
      });
      this.settle(db, run.dispatchId, "cap_stop");
      this.setRunState(db, child.runId, null, "settled", "k9");
      this.setState(db, "idle", "k9");
    });
    this.run = undefined;
    return this.step();
  }

  /**
   * R7's cost half (01 §7, D72), in the `turn_end` transaction after the usage insert. A hit project cap leaves a run
   * that delivered an operator event on the reserve pool for its later turns; any other run stops (K9). The reserve
   * guard is re-read at every turn of a reserve run, and a failing one stops it the same way.
   */
  private costGuard(db: Db, run: Run): void {
    const l = costLimits(this.d.config);
    const now = this.d.clock.wallMs();
    if (run.pool === "normal") {
      evaluateCostMode(this.postCtx(db), l);
      if (!projectGuard(db, now, l)) {
        if (hasOperatorEvent(db, run.dispatchId)) run.pool = "operator_reserve";
        else run.capStop = true;
      }
    }
    if (run.pool === "operator_reserve" && !reserveGuard(db, now, l)) run.capStop = true;
  }

  /** Under `capped` with the reserve used up: every queued operator event gets the template, once (D63, §7). */
  private cappedHold(): boolean {
    const { db, config, txns } = this.d;
    if (!coordinatorCapped(db)) return false;
    const l = costLimits(config);
    if (reserveGuard(db, this.d.clock.wallMs(), l)) return false;
    const pending = db
      .prepare(
        `SELECT 1 FROM events WHERE target = 'coordinator' AND origin = 'operator' AND status = 'queued'
           AND auto_answered_at IS NULL LIMIT 1`,
      )
      .get();
    if (pending !== undefined) txns.tx("dispatch", (tx) => templateAnswerOperatorEvents(this.postCtx(tx), l));
    return true;
  }

  /** K5 (01 §2.1): a rotation; not a failure. An open dispatch is settled as `rotate` (nothing counted). */
  private async k5(child: Child, why: string): Promise<void> {
    const run = this.run;
    this.d.txns.tx("run_end", (db) => {
      if (run !== undefined) this.settle(db, run.dispatchId, "rotate");
      this.markOwned(db, child, "stop_run", `k5:${why}`);
    });
    this.run = undefined;
    await this.endChild(child, `k5_${why}`, { clean: true });
    return this.step();
  }

  /**
   * K6: a coordinator failure. Kill, record the failure (the one counter of 01 §2.2, which also puts K3 in one-event
   * mode, D62), settle the run so only its unacked ids are queued again, post the retry notice once per operator
   * event (D63), then rotate (K1 on the next step).
   */
  private async k6(cause: string, opts: { missed?: boolean; rung?: string } = {}): Promise<void> {
    const child = this.child;
    if (child === undefined || child.owned) return;
    const run = this.run;
    this.d.txns.tx("run_end", (db) => {
      if (opts.rung !== undefined) {
        auditRung(db, this.d.clock, {
          rung: opts.rung,
          subject: "coordinator",
          runGen: run?.runGen ?? 0,
          successor: "recover",
        });
      }
      let requeued: string[] = [];
      if (run !== undefined)
        requeued = this.settle(db, run.dispatchId, opts.missed === true ? "run_end_miss" : "coord_failure").requeued;
      db.prepare("INSERT INTO coord_failures (at, cause, dispatch_id) VALUES (?, ?, ?)").run(
        this.d.clock.wallMs(),
        cause,
        run?.dispatchId ?? null,
      );
      db.prepare("UPDATE project SET coord_miss_streak = 0 WHERE id = 1").run();
      this.retryNotices(db, requeued);
      // 01 §2.2: the second failure inside the window is `degraded` entry; every K6 while degraded backs off.
      enterDegradedIfDue(this.postCtx(db), this.d.config);
      if (isDegraded(db)) {
        this.scheduleRetry();
        templateAnswerDegraded(this.postCtx(db), this.retryAt);
      }
      this.markOwned(db, child, "stop_run", "recover");
    });
    this.run = undefined;
    await this.endChild(child, cause, { clean: false });
    if (isDegraded(this.d.db)) this.d.txns.tx("run_end", (db) => this.setState(db, "backoff", "k6"));
    return this.step();
  }

  /** 01 K6: "Your message (T) did not get an answer; retrying", once per operator event (`retry_notice_at`, D63). */
  private retryNotices(db: Db, requeued: readonly string[]): void {
    const now = this.d.clock.wallMs();
    const pick = db.prepare(
      `SELECT e.id, m.created_at FROM events e JOIN messages m ON m.id = e.message_id
       WHERE e.id = ? AND e.origin = 'operator' AND e.retry_notice_at IS NULL`,
    );
    for (const id of requeued) {
      const row = pick.get(id) as { id: string; created_at: number } | undefined;
      if (row === undefined) continue;
      postOperator(this.postCtx(db), {
        kind: "notice",
        eventId: row.id,
        text: `Your message (${stamp(row.created_at)}) did not get an answer; retrying.`,
      });
      db.prepare("UPDATE events SET retry_notice_at = ? WHERE id = ?").run(now, row.id);
    }
  }

  // ---- ticks: rungs (01 §3.3, coordinator column) ----

  private onTick(now: number): Promise<void> | void {
    const child = this.child;
    const run = this.run;
    const s = this.state();
    if (child !== undefined && !child.owned) {
      const runState = s === "launching" || s === "dispatching" || s === "streaming" ? s : ("idle" as const);
      const rung = selectRung({
        now,
        limits: watchdogLimits(this.d.config, "coordinator"),
        runState,
        // R1 is `rpc.exit` or the agent stream's EOF for the coordinator (K6), never the tick.
        pgidAlive: true,
        windowStartedAt: child.grace.windowStart(run === undefined ? child.spawnedMono : run.dispatchedMono),
        graceUntil: child.grace.until,
        // Gap-adjusted run time (D73): monotonic, without what `int.gap` found that no tick explains.
        elapsedMs: run === undefined ? 0 : now - run.dispatchedMono - run.gapExcludedMs,
        deadlineMs: this.d.config.durationMs("limits.coordinator.run_deadline"),
        // R7's turn cap is checked at `turn_end`.
        cap: null,
        oldestToolAt: run?.signals.oldestOpenTool()?.startedAt ?? null,
        spanAt: run?.signals.openSpan?.startedAt ?? null,
        lastEventAt: run?.signals.lastEventAt ?? now,
      });
      // R0 while launching: aborting the handshake resolves it as `no_hello`/`no_ready`, which is K6.
      if (rung === "R0" && s === "launching") child.handshake.abort();
      else if (rung !== null) return this.k6(`wd.${rung}`, { rung });
    }
    if (this.idleDue(now)) return this.k7();
    return this.step();
  }

  /** `tm.coord_idle` (01 K7): idle for `coordinator.idle_stop` with nothing deliverable. */
  private idleDue(now: number): boolean {
    const child = this.child;
    if (child === undefined || child.owned || this.state() !== "idle" || this.idleSince === undefined) return false;
    if (now - this.idleSince < this.d.config.durationMs("coordinator.idle_stop")) return false;
    return !this.deliverable();
  }

  /**
   * K7 (01 §2.1, D8): a clean stop of an idle coordinator, which is not a failure. The session file is kept so that
   * the next deliverable event resumes the same session (K1 with `--session`). Without a session file there is
   * nothing to resume, and the stop is an ordinary rotation.
   */
  private async k7(): Promise<void> {
    const child = this.child;
    if (child === undefined) return;
    const file = await child.backend.getState().then(
      (st) => st.sessionFile,
      () => null,
    );
    if (child !== this.child || child.owned || this.state() !== "idle" || this.deliverable()) return;
    this.d.txns.tx("run_end", (db) => {
      this.markOwned(db, child, "stop_run", "k7");
      db.prepare("UPDATE project SET coord_idle_session_file = ? WHERE id = 1").run(file);
      writeAudit(db, this.d.clock, {
        actor: "projectd",
        action: "coordinator_idle_stop",
        subject: child.runId,
        detail: { resumable: file !== null },
      });
    });
    await this.endChild(child, "k7_idle", { clean: true });
    return this.step();
  }

  private limitsSnapshot(): Record<string, string | number> {
    const { config } = this.d;
    const out: Record<string, string | number> = {};
    for (const k of ["start_window", "idle_base", "per_tool", "span", "run_deadline"]) {
      out[k] = config.string(`limits.coordinator.${k}`);
    }
    out["turns"] = config.number("limits.coordinator.turns");
    return out;
  }

  // ---- process end (01 §3.5 step 4, 03 §4.2) ----

  /** Takes the child out of the actor's hands in the same transaction as the decision that ends it. */
  private markOwned(db: Db, child: Child, kind: ActionKind, detail: string): void {
    child.owned = true;
    child.handshake.abort();
    // 01 §3.4: the claim is the persisted CAS; a child already held by another action cannot take a second one.
    claimAction(db, this.d.clock, child.runId, kind, detail);
    this.setState(db, "stopping", encodeAction(kind, detail));
  }

  /**
   * Ends the child and commits T-reap. A clean end closes stdin first and waits up to `stop.stdin_close` (03 §4.2);
   * then `killTree` and a confirmed reap. A reap that cannot be confirmed still ends the run row (the coordinator
   * holds no slot, and a new coordinator run needs it ended), as `unkillable` with an operator notice (02 §3).
   */
  private async endChild(child: Child, cause: string, o: { clean: boolean }): Promise<void> {
    const { config, host, txns, clock } = this.d;
    if (child === this.child) this.child = undefined;
    if (o.clean) {
      child.backend.closeStdin();
      await Promise.race([child.exited, (this.d.sleep ?? realSleep)(config.durationMs("stop.stdin_close"))]);
    }
    child.channel.close();
    // 02 §7.1 T-reap: Txn 1 records the intent, the kill and the confirmation are the effect, Txn 2 closes the run.
    txns.tx("reap", (db) =>
      writeAudit(db, clock, { actor: "projectd", action: "reap_start", subject: child.runId, detail: { cause } }),
    );
    await host.killTree(child.identity, [], { graceMs: config.durationMs("stop.term_grace") });
    const reap = await host.reap(child.identity, [], { timeoutMs: config.durationMs("stop.reap_confirm") });
    const exit = await Promise.race([child.exited, Promise.resolve(undefined)]);
    txns.afterEffect("reap");
    txns.txn2("reap", (db) => {
      db.prepare(
        `UPDATE thread_runs SET run_state = 'ended', proc_status = ?, pending_action = NULL, end_cause = ?, ended_at = ?,
           exit_code = ?, exit_signal = ? WHERE id = ?`,
      ).run(
        reap.confirmed ? "reaped" : "unkillable",
        cause,
        clock.wallMs(),
        exit?.code ?? null,
        exit?.signal ?? null,
        child.runId,
      );
      auditStateChange(db, clock, { machine: "run", subject: child.runId, from: "ending", to: "ended", cause });
      if (!reap.confirmed) {
        postOperator(this.postCtx(db), {
          kind: "notice",
          text: `The coordinator process (pgid ${child.identity.pgid}) survived SIGKILL; see \`pp doctor\`.`,
        });
      }
      this.setState(db, "down", cause);
    });
  }

  // ---- project faults (01 §2.3): the state machine is `mode/fault.ts`, shared with the threads (D228) ----

  private faultClass(): string | null {
    return faultClass(this.d.db);
  }

  /** Under a fault, one probe per backoff step (1, 2, 5, 10 min, then every 10 min). */
  private probeAllows(): boolean {
    return probeDue(this.d.db, this.d.clock.wallMs());
  }

  /** `int.fault_set`. `probeFailed`: a start that failed under a fault is a probe that did not reach K3's own. */
  private faultSet(db: Db, cls: string, detail: string, o: { probeFailed?: boolean } = {}): void {
    const set = setProjectFault(this.postCtx(db), this.d.config, {
      class: cls,
      by: "coordinator",
      detail: { detail },
      text: `Pi cannot start: ${cls}: ${detail.slice(0, 300)}; fix it (see \`pp status\`); projectd retries on its own.`,
    });
    if (!set && o.probeFailed === true) takeProbe(db, this.d.clock, this.d.config);
  }

  /** The coordinator's own `provider_down`; `alone` is it when no other child failed (the repeat rule's author). */
  private providerDown(db: Db, detail: string, alone: "coordinator" | null): void {
    setProjectFault(this.postCtx(db), this.d.config, {
      class: "provider_down",
      by: "coordinator",
      detail: { alone, detail },
      text:
        `The model provider keeps failing (the coordinator: ${detail.slice(0, 200)}); ` +
        "projectd waits and retries on its own, and posts when it works again.",
    });
  }

  /** A probe succeeded: a `turn_end` with usage or a `message_end` without error (01 §2.3). */
  private faultClearOnProgress(): void {
    if (this.faultClass() === null) return;
    this.d.txns.tx("turn_end", (db) => void clearProjectFault(this.postCtx(db), "coordinator"));
  }

  // ---- store helpers ----

  private ctx(db: Db): InboxContext {
    return { db, clock: this.d.clock, ids: this.d.ids, onOutbound: this.d.onOutbound };
  }

  private postCtx(db: Db): InboxContext {
    return { ...this.ctx(db), push: this.d.config.boolean("channels.ntfy.enabled") };
  }

  private settle(db: Db, dispatchId: string, cause: SettleCause, availableAt?: number) {
    return settleDispatch(this.postCtx(db), {
      dispatchId,
      cause,
      deadAfterAttempts: this.d.config.number("events.dead_after_attempts"),
      ...(availableAt === undefined ? {} : { availableAt }),
    });
  }

  /** `project.coord_state` with its `state.coordinator` audit (D84); a same-state write is not a transition. */
  private setState(db: Db, to: CoordState, cause: string): void {
    const from = (db.prepare("SELECT coord_state FROM project WHERE id = 1").get() as { coord_state: CoordState })
      .coord_state;
    if (from === to) return;
    db.prepare("UPDATE project SET coord_state = ? WHERE id = 1").run(to);
    this.idleSince = to === "idle" ? this.d.clock.monotonicMs() : undefined;
    const runGen = (db.prepare("SELECT coord_run_gen AS g FROM project WHERE id = 1").get() as { g: number }).g;
    auditStateChange(db, this.d.clock, { machine: "coordinator", subject: "coordinator", from, to, cause, runGen });
  }

  /** `thread_runs.run_state` with its `state.run` audit; `from` null means whatever it is. */
  private setRunState(db: Db, runId: string, from: string | null, to: string, cause: string): void {
    const cur = db.prepare("SELECT run_state FROM thread_runs WHERE id = ?").get(runId) as
      { run_state: string } | undefined;
    if (cur === undefined || cur.run_state === to || (from !== null && cur.run_state !== from)) return;
    db.prepare("UPDATE thread_runs SET run_state = ? WHERE id = ?").run(to, runId);
    auditStateChange(db, this.d.clock, { machine: "run", subject: runId, from: cur.run_state, to, cause });
  }
}

function staleRun() {
  return {
    ok: false as const,
    e: { code: "E_STALE_RUN" as const, message: "this child has been replaced", retryable: false },
  };
}

function stamp(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** The dispatch delivered an `origin=operator` event (a digest counts as itself, never as an operator event). */
function hasOperatorEvent(db: Db, dispatchId: string): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM deliveries d JOIN events e ON e.id = d.event_id
         WHERE d.dispatch_id = ? AND e.origin = 'operator' LIMIT 1`,
      )
      .get(dispatchId) !== undefined
  );
}

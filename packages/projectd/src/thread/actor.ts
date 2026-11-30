// The thread actor (01 §1.3, §3.4): one serialized mailbox that owns one thread child from admission (T2) until its
// reap. Every input (RPC signals, agent-stream frames, the prompt result, ticks) runs in arrival order; nothing else
// writes to the child's stdin or kills its group. Times come only from the injected clock: the start window fires on
// ticks, never on timers.
//
// M4-1 scope: T2 → spawn (02 §3 txn 2), T3 (launch handshake, then the first dispatch), T4 (launch rejected or spawn
// failed: config fault, `ready`, no budget), T5 (auth preflight failure: auth fault, `ready`), T6 and the two crash
// paths a child can take without a watchdog (R0 start window, R1 exit or agent-stream EOF) as one counted resume
// through `stalled` (T10/T6 → T13 `ready`, or T12 `failed` when the budget is spent), T7, and T9 through the run-end
// seam (`RunEndPolicy`, M4-4). The watchdog rungs R2-R8, in-place resumes, `stop_run` steps 2-3 and startup
// recovery are M5 (D97).

import { type InstructionsEnv, pinnedInstructions } from "../instructions/pin.ts";
import { type Payload, TOOLS } from "@pp/protocol";
import type { AttachHub } from "../attach/hub.ts";
import { createProjectdCard } from "../cards/create.ts";
import { fault } from "../fault/index.ts";
import {
  type ActionKind,
  claimAction,
  clearAction,
  encodeSuccessor,
  readAction,
  type StopSuccessor,
  swapToCancel,
  tryClaimAction,
  type WaitState,
} from "../actor/action.ts";
import { fenced } from "../actor/fence.ts";
import { Mailbox } from "../actor/mailbox.ts";
import { AgentChannel } from "../agent/channel.ts";
import type { HandshakeExpect, HandshakeResult, WelcomeBody } from "../agent/handshake.ts";
import { type LaunchContract, launchContract, launchHandshake } from "../agent/launch-check.ts";
import { recordLabel } from "../agent/labels.ts";
import type { ShellRegistry } from "../agent/shells.ts";
import { welcomeLimits } from "../agent/welcome.ts";
import { writeAudit } from "../audit/audit.ts";
import type { BackendEvent, ChildBackend, CommandResult } from "../backend/types.ts";
import type { Clock } from "../clock/index.ts";
import type { EffectiveConfig } from "../config/load.ts";
import { loadMemory } from "../coord/context.ts";
import { loadPromptEvents } from "../coord/prompt.ts";
import type { ToolRun } from "../coord/tools.ts";
import { type EnvInput, packageToolsFor } from "../host/launch.ts";
import { prepareSpawn, type TestSpawnHooks } from "../host/spawn-spec.ts";
import type { ChildHost, ChildIdentity, ExitInfo, SpawnResult } from "../host/types.ts";
import { setProjectFault } from "../mode/fault.ts";
import { clearFaultOnProgress, classifyProviderStop, faultClass, probeAt } from "../restart/provider.ts";
import { callsSinceCheckpoint, renderResumeCalls, threadRunIds } from "../restart/calls.ts";
import { applyResume, applyStopDecision, applyWait, type SuccessorEnv } from "../restart/successor.ts";
import { reapable, settleShellRows } from "../restart/shell-rows.ts";
import { FREE_RESUME_RUNGS, madeProgress, resumeIsFree, resumeWaitMs } from "../restart/waits.ts";
import type { Operations } from "../ops/operations.ts";
import type { IdGen } from "../ids.ts";
import { addHint, type DigestLimits } from "../inbox/digest.ts";
import { commitDispatch, type CommittedDispatch, type DispatchMode, selectThreadEvents } from "../inbox/dispatch.ts";
import { enqueueEvent, type InboxContext } from "../inbox/events.ts";
import { postOperator } from "../inbox/posts.ts";
import { type SettleCause, settleDispatch } from "../inbox/settle.ts";
import { type Logger, safe } from "../log/logger.ts";
import {
  capabilitiesHash,
  capabilityFacts,
  codeEnvOf,
  promptStamp,
  readRepoContext,
  welcomeSections,
} from "../prompts/index.ts";
import type { Db } from "../store/db.ts";
import type { StatePaths } from "../store/layout.ts";
import type { Txns } from "../store/txn.ts";
import { auditRung, auditStateChange } from "../trace/schema.ts";
import { evaluateCostMode } from "../cost/index.ts";
import { capFailure } from "../watchdog/caps.ts";
import { extensionMs, stuckLimits, watchdogLimits } from "../watchdog/limits.ts";
import { GapGrace } from "../watchdog/gap.ts";
import { type CapFailure, type Rung, selectRung } from "../watchdog/rungs.ts";
import { writeRunStamp } from "../trace/stamp.ts";
import { ChildSignals } from "../rpc/signals.ts";
import { recordTurnUsage } from "../trace/usage.ts";
import { type Admitted, admissionLimits } from "./admission.ts";
import { threadBriefSections } from "./brief.ts";
import { renderThreadPrompt } from "./prompt.ts";
import type { RunEndDecision, RunEndPolicy } from "./run-end.ts";
import { getThread, setRunState, transitionThread } from "./state.ts";
import { threadRequestHandler } from "./stream.ts";
import type { ThreadTools } from "./tools.ts";

export interface ThreadActorDeps {
  db: Db;
  txns: Txns;
  clock: Clock;
  ids: IdGen;
  config: EffectiveConfig;
  host: ChildHost;
  paths: StatePaths;
  bootId: number;
  spawn: {
    piAgentDir: string;
    ppPackage: string;
    processEnv: Readonly<Record<string, string | undefined>>;
    auth: EnvInput;
    /** Test builds only (`readTestHooks`). */
    test?: TestSpawnHooks;
  };
  makeBackend: (res: SpawnResult, runId: string) => ChildBackend;
  expect: HandshakeExpect;
  shells: ShellRegistry;
  /** The operation runner, for the projectd cards of `wait:waiting_operator(...)` and the repeat rule (D10, D150). */
  ops: Operations;
  tools: ThreadTools;
  runEnd: RunEndPolicy;
  onOutbound: () => void;
  /** The `pp attach` hub (04 §3): the child's live text goes in, sanitized there. Absent in tests that do not attach. */
  attach?: AttachHub;
  /** `int.reaped`: the slot is free (the scheduler admits the next thread). */
  onReaped: () => void;
  log: Logger;
  /** Waits for a child's exit during a clean stop; bounded by `stop.stdin_close`. */
  sleep?: (ms: number) => Promise<void>;
  /** The 03 §1.6 launch guard; T1 tests stand in for the child's side of it. */
  handshake?: typeof launchHandshake;
}

interface Child {
  identity: ChildIdentity;
  backend: ChildBackend;
  channel: AgentChannel;
  exited: Promise<ExitInfo>;
  spawnedMono: number;
  /** The grace window after `int.gap` (01 §6): per child, so a new child starts without one. */
  grace: GapGrace;
  handshake: AbortController;
  /** Set once projectd owns the child's end: its events are consumed, not acted on. */
  owned: boolean;
}

interface Run extends ToolRun {
  dispatchedMono: number;
  started: boolean;
  toolEnds: number;
  /** `rpc.tool_start` names by `toolCallId`: an end counts as built-in unless it is a role tool (O4, D1). */
  toolNames: Map<string, string>;
  builtinToolEnds: number;
  /** Assistant `message_end`s without an error stop: assistant text is progress (01 §3.6). */
  assistantMessages: number;
  lastStop: { stopReason: string | null; errorMessage: string | null } | null;
  /** 01 §3.1 signals of this dispatch, read by the tick (rungs R2, R4, R6). */
  signals: ChildSignals;
  /** ≥ 1 `rpc.tool_end` or an assistant message since the dispatch: a free resume is eligible (01 §3.6). */
  progress: boolean;
  /** A `turn_end` check found a cost or token cap failing (R7, 01 §7); the next tick request the stop. */
  cap: CapFailure | null;
}

/** `stop_run` steps 2-3 in progress (01 §3.5); the claim and the successor are in `pending_action`. */
interface StopAction {
  successor: StopSuccessor;
  /** `hold`: a free resume that waits no longer than one tick is taken in place (01 §3.6). */
  step: "clear_queue" | "abort" | "hold";
  /** Monotonic ms; a `clear_queue` or `abort` step past it falls back to step 4. */
  deadlineMono: number;
  /** `hold`: the monotonic time the resume dispatches. */
  holdUntilMono?: number;
  /** The aborted run: its dispatch is continued by a resume, and its accepted report is applied by `finalize`. */
  run: Run | undefined;
  /** A provider-error wait (D64): when the thread is `ready` again. */
  readyAt?: number;
}

/** What the reap commits for the thread (§3.5 step 5); the decision that stopped the child may have committed it. */
type Successor =
  | { kind: "none"; afterReap?: () => Promise<unknown> }
  | { kind: "resume"; rung: string; counted: boolean }
  | { kind: "wait"; state: WaitState; cause: string; readyAt?: number }
  | { kind: "finalize"; run: Run | undefined };

const MIN_MS = 60_000;
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** The R8c steer (01 §1.6): the run must end with a checkpoint report instead of starting new work. */
const CHECKPOINT_STEER =
  "pp: your deadline is near. Finish the current tool, end the run with report(kind = checkpoint), and start no new work.";
/** pi 1.7.0's only preflight class it reports by text (spike S5, 01 T5). */
const AUTH_FAILURE = /No API key found/i;
/** Role tools (04 §1.2) are projectd's; every other tool a thread runs is one of pi's built-ins. */
const ROLE_TOOL_NAMES: ReadonlySet<string> = new Set(Object.keys(TOOLS));

export type ActorPhase = "launching" | "live" | "ending" | "ended";

export class ThreadActor {
  readonly threadId: string;
  readonly runId: string;
  private readonly d: ThreadActorDeps;
  private readonly a: Admitted;
  private readonly mailbox: Mailbox;
  private child: Child | undefined;
  /** Retains the OS identity even if constructing or wiring the child fails. */
  private spawned: SpawnResult | undefined;
  private setupError: string | undefined;
  private run: Run | undefined;
  private phase: ActorPhase = "launching";
  /** `thread_cancel` came while the child was still being spawned: the launch ends it instead of dispatching. */
  private cancelRequested = false;
  /** The `stop_run` in progress (01 §3.5): it owns the child, so its events are consumed here, not acted on. */
  private action: StopAction | undefined;

  constructor(d: ThreadActorDeps, admitted: Admitted) {
    this.d = d;
    this.a = admitted;
    this.mailbox = new Mailbox((what, err) =>
      d.log.error("thread.input_failed", { thread: safe(admitted.threadId), input: safe(what) }, err),
    );
    this.threadId = admitted.threadId;
    this.runId = admitted.runId;
  }

  get ended(): boolean {
    return this.phase === "ended";
  }

  /** Spawns the admitted child (02 §3 steps 2-3) and runs the launch handshake. */
  start(): Promise<void> {
    return this.enqueue("spawn", () => this.launch());
  }

  /** The 01 §3.1 tick: the start window (R0) while launching or dispatching. */
  tick(): void {
    // The tick's own time: the mailbox may run it after the clock has moved on (a loaded host), and a rung must see the
    // time the tick stood for, or it fires early.
    const at = this.d.clock.monotonicMs();
    void this.enqueue("tick", () => this.onTick(at));
  }

  /** projectd shutdown: the child stops; the thread goes back to `ready`, not counted (01 §3.6). */
  stop(): Promise<void> {
    return this.enqueue("stop", () =>
      this.spawned !== undefined ? this.cleanupSpawn() : this.failure("projectd_stop", { counted: false }),
    );
  }

  drain(): Promise<void> {
    return this.mailbox.drain();
  }

  /**
   * `stop_run(successor)` (01 §3.5): claims the child's one action slot, then `clear_queue`, `abort`, and the successor
   * commit; any failed or late step falls back to ending the process. Resolves false, doing nothing, when another
   * action already holds the child: a second tick on the same condition is a no-op (FS-2, 01 §3.4).
   */
  stopRun(successor: StopSuccessor): Promise<boolean> {
    let began = false;
    return this.mailbox.enqueue("stop_run", () => void (began = this.beginStop(successor))).then(() => began);
  }

  /** The action in flight, as persisted (`pending_action`), or undefined. */
  pendingAction(): string | undefined {
    return (
      (
        this.d.db.prepare("SELECT pending_action AS p FROM thread_runs WHERE id = ?").get(this.runId) as {
          p: string | null;
        }
      ).p ?? undefined
    );
  }

  /**
   * T24 for a thread with a child, inside the cancel transaction (D117): projectd takes the child (its dispatch settles
   * as a stop, never counted) and the returned function ends it after the commit, resolving once it is reaped. A
   * child projectd already owns is ending on its own path (its successor sees the thread `cancelled`, D71); a spawn
   * in progress ends its child itself.
   */
  cancel(db: Db): () => Promise<void> {
    this.cancelRequested = true;
    const child = this.child;
    if (child !== undefined && !child.owned && this.action !== undefined) {
      // ABORT-OWNER (D71): the cancel replaces the pending successor and the action keeps the child; the cancel's own
      // transaction already made the thread terminal, so there is nothing left to wait for but the process end.
      swapToCancel(db, this.runId);
      this.action.successor = { kind: "cancel" };
      return () => this.mailbox.enqueue("cancel", () => this.escalate("cancel"));
    }
    if (child === undefined || child.owned) return () => this.drain();
    if (this.run !== undefined) this.settle(db, this.run.dispatchId, "operator_stop");
    this.run = undefined;
    this.markOwned(db, child, "stop_run", "cancel");
    return () => this.enqueue("cancel", () => this.endChild(child, "cancel", { clean: false }, { kind: "none" }));
  }

  /** The dispatch in progress (tool scope and fence), or undefined between runs and once projectd owns the child. */
  currentRun(): ToolRun | undefined {
    return this.child === undefined ? undefined : this.toolRun(this.child);
  }

  /** A run's tool calls are fenced off (`E_STALE_RUN`) once projectd owns the child or an action is stopping it. */
  /** The pinned `instructions.md` (D202): a change on disk is observed here and stays unused until confirmed. */
  private instructionsEnv(): InstructionsEnv {
    const { db, txns, clock, ids, config, onOutbound } = this.d;
    return { db, txns, clock, ids, push: config.boolean("channels.ntfy.enabled"), onOutbound };
  }

  private toolRun(child: Child): Run | undefined {
    return child.owned || this.action !== undefined ? undefined : this.run;
  }

  // ---- mailbox ----

  private enqueue(what: string, fn: () => void | Promise<void>): Promise<void> {
    return this.mailbox.enqueue(what, fn);
  }

  // ---- T2 spawn, T3/T4 handshake ----

  private async launch(): Promise<void> {
    const { db, txns, clock, config, paths } = this.d;
    const a = this.a;
    const model = a.model ?? config.string(`models.default.${a.type}`);
    const sessionFile = lastSessionFile(db, a.threadId, a.runId);
    let res: SpawnResult;
    let contract: LaunchContract;
    try {
      const spec = await prepareSpawn(
        {
          runId: a.runId,
          role: "thread",
          threadId: a.threadId,
          threadSeq: a.seq,
          threadType: a.type,
          cwd: a.cwd,
          paths,
          piAgentDir: this.d.spawn.piAgentDir,
          ppPackage: this.d.spawn.ppPackage,
          model,
          processEnv: this.d.spawn.processEnv,
          auth: this.d.spawn.auth,
          codeEnv: codeEnvOf(config),
          ...(sessionFile === undefined ? {} : { sessionFile }),
        },
        this.d.spawn.test,
      );
      contract = launchContract(spec, model);
      res = await this.d.host.spawn(spec);
    } catch (err) {
      // 02 §3 step 4 and 01 T4: the run never started (slot released); a launch that cannot start is a config fault.
      const detail = err instanceof Error ? err.message : String(err);
      txns.tx("admit", (db) => {
        db.prepare(
          `UPDATE thread_runs SET run_state = 'ended', proc_status = 'never_started', end_cause = 'spawn_failed',
             ended_at = ? WHERE id = ?`,
        ).run(clock.wallMs(), a.runId);
        setRunState(db, clock, a.runId, null, "ended", "spawn_failed");
        // A thread cancelled meanwhile stays cancelled; its failed spawn says nothing about the project.
        if (this.cancelRequested) return;
        writeAudit(db, clock, {
          actor: "projectd",
          action: "launch_rejected",
          subject: a.runId,
          detail: { reason: "spawn", detail },
        });
        this.faultSet(db, "config", `spawn: ${detail}`);
        transitionThread(db, clock, {
          threadId: a.threadId,
          row: "T4",
          to: "ready",
          cause: "config",
          readyAt: this.probeAt(),
        });
      });
      this.phase = "ended";
      this.d.onReaped();
      return;
    }

    this.spawned = res;
    try {
      // Record the OS identity before any of the remaining, fallible setup work.
      txns.tx("admit", (db) => {
        const id = res.identity;
        db.prepare(
          `UPDATE thread_runs SET pid = ?, pgid = ?, pid_start = ?, os_boot_id = ?, containment = ?, proc_status = 'alive' WHERE id = ?`,
        ).run(id.leaderPid, id.pgid, id.leaderStart, id.osBootId, id.containment, a.runId);
      });
      const limits = welcomeLimits(config);
      const stamp = promptStamp(a.type);
      const caps = capabilityFacts(config);
      // One observation per spawn: the stamp's hash and the section's text come from the same pinned version (D213).
      const pinned = pinnedInstructions(this.instructionsEnv(), paths.instructions);
      const runGen = txns.tx("admit", (db) => {
        const g = getThread(db, a.threadId)?.run_gen ?? 0;
        writeRunStamp(db, clock, {
          runId: a.runId,
          model,
          limits: { welcome: limits, thread: this.limitsSnapshot() },
          configRevision: (db.prepare("SELECT coalesce(max(revision), 0) AS r FROM settings").get() as { r: number }).r,
          thinking: config.string(`models.thinking.${a.type}`),
          rolePromptHash: stamp.rolePromptHash,
          instructionsHash: pinned.hash,
          capabilitiesHash: capabilitiesHash(a.type, caps),
          promptHashes: stamp.promptHashes,
          runGen: g,
        });
        return g;
      });

      const backend = this.d.makeBackend(res, a.runId);
      const child: Child = {
        identity: res.identity,
        backend,
        channel: new AgentChannel(res.agent),
        exited: res.exited,
        spawnedMono: clock.monotonicMs(),
        grace: new GapGrace(),
        handshake: new AbortController(),
        owned: false,
      };
      this.child = child;
      if (this.cancelRequested) {
        txns.tx("run_end", (db) => this.markOwned(db, child, "stop_run", "cancel"));
        await this.endChild(child, "cancel", { clean: false }, { kind: "none" });
        this.spawned = undefined;
        return;
      }
      backend.onEvent((e) => void this.enqueue(`rpc.${e.type}`, () => this.onBackendEvent(child, e)));
      this.wireAttach(a.threadId, backend);
      child.channel.onEvent((m, p) => void this.enqueue(`agent.${m}`, () => this.onAgentEvent(child, m, p)));
      child.channel.setRequestHandler(
        threadRequestHandler(
          { threadId: a.threadId, type: a.type, runId: a.runId, run: () => this.toolRun(child) },
          this.d.tools,
          this.d.shells,
        ),
      );
      void child.channel.closed.then(() => this.enqueue("agent.closed", () => this.onChannelClosed(child)));

      const welcome: WelcomeBody = {
        role: "thread",
        thread_type: a.type,
        run_id: a.runId,
        run_gen: runGen,
        limits,
        sections: welcomeSections(a.type, {
          instructions: pinned.text,
          instructionsPending: pinned.pending_hash,
          memory: loadMemory(db),
          repoContext: readRepoContext(a.cwd, a.cwd, config.sizeBytes("threads.repo_context_max")),
          ...threadBriefSections(db, a.threadId),
          nowMs: clock.wallMs(),
          capabilities: caps,
        }),
        tool_names: packageToolsFor(a.type),
        ...(a.type === "code" ? { bash_env_passthrough: [...codeEnvOf(config).bashPassthrough] } : {}),
      };
      const handshake = this.d.handshake ?? launchHandshake;
      void handshake(child.channel, backend, this.d.expect, welcome, contract, { signal: child.handshake.signal }).then(
        (r) => this.enqueue("handshake", () => this.onHandshake(child, r)),
      );
      this.spawned = undefined;
    } catch (err) {
      this.setupError = err instanceof Error ? err.message : String(err);
      await this.cleanupSpawn();
    }
  }

  /** A spawned process is never treated as never-started, even if setup or a store write fails. */
  private async cleanupSpawn(): Promise<void> {
    const res = this.spawned;
    if (res === undefined) return;
    const { txns, clock, host, config } = this.d;
    const detail = this.setupError ?? "projectd stopping during setup";
    let intentError: unknown;
    let alreadyEnded = false;
    try {
      txns.tx("admit", (db) => {
        const state = (
          db.prepare("SELECT run_state FROM thread_runs WHERE id = ?").get(this.runId) as { run_state: string }
        ).run_state;
        if (state === "ended") {
          alreadyEnded = true;
          return;
        }
        const id = res.identity;
        db.prepare(
          `UPDATE thread_runs SET pid = ?, pgid = ?, pid_start = ?, os_boot_id = ?, containment = ?,
        proc_status = 'alive' WHERE id = ?`,
        ).run(id.leaderPid, id.pgid, id.leaderStart, id.osBootId, id.containment, this.runId);
        if (state !== "ending") {
          claimAction(db, clock, this.runId, "kill", "setup_failed");
          setRunState(db, clock, this.runId, null, "ending", "kill:setup_failed");
          if (!this.cancelRequested) {
            this.faultSet(db, "config", `launch setup: ${detail}`);
            transitionThread(db, clock, {
              threadId: this.threadId,
              row: "T4",
              to: "ready",
              cause: "config",
              readyAt: this.probeAt(),
            });
          }
        }
      });
    } catch (err) {
      // Even a failed store must not leave a live child behind. Keep the handle for reconciliation on a later tick.
      intentError = err;
    }
    if (alreadyEnded) {
      this.spawned = undefined;
      this.child = undefined;
      this.phase = "ended";
      this.d.onReaped();
      return;
    }
    if (this.child !== undefined) {
      this.child.owned = true;
      this.child.handshake.abort();
      this.child.channel.close();
    }
    const shells = this.d.shells.groups(this.runId);
    const killed = await host.killTree(res.identity, shells, { graceMs: config.durationMs("stop.term_grace") });
    const reap = await host.reap(res.identity, reapable(shells, killed.shells), {
      timeoutMs: config.durationMs("stop.reap_confirm"),
    });
    if (intentError !== undefined) throw intentError;
    txns.txn2("reap", (db) => {
      db.prepare(
        "UPDATE thread_runs SET proc_status = ?, end_cause = ?, ended_at = ?, pending_action = NULL WHERE id = ?",
      ).run(reap.confirmed ? "reaped" : "unkillable", "setup_failed", clock.wallMs(), this.runId);
      for (const text of settleShellRows(db, clock, this.runId, killed.shells, reap)) {
        postOperator(this.postCtx(db), { kind: "notice", text: `t${this.a.seq}: ${text}` });
      }
      if (reap.confirmed) setRunState(db, clock, this.runId, "ending", "ended", "int.reaped");
      else
        postOperator(this.postCtx(db), {
          kind: "notice",
          text: `t${this.a.seq}: process group ${res.identity.pgid} survived SIGKILL; its slot stays held.`,
        });
    });
    this.spawned = undefined;
    this.child = undefined;
    this.phase = "ended";
    if (reap.confirmed) this.d.onReaped();
  }

  private async onHandshake(child: Child, r: HandshakeResult): Promise<void> {
    if (child !== this.child || child.owned) return;
    if (!r.ok) {
      // A start window that ran out is R0 (counted resume); every other rejection is 03 §1.6 → T4, a config fault.
      if (r.reason === "no_hello" || r.reason === "no_ready") return this.failure("R0", { counted: true });
      return this.launchRejected(child, r.reason, r.detail);
    }
    // The session file is where a later admission of this thread resumes (`--session`, 01 §3.5).
    const state = await child.backend.getState().catch(() => undefined);
    if (child !== this.child || child.owned) return;
    if (state?.sessionFile != null) {
      this.d.db.prepare("UPDATE thread_runs SET session_file = ? WHERE id = ?").run(state.sessionFile, this.runId);
    }
    this.phase = "live";
    // T3: the first dispatch: a respawn after an interrupted run is a resume of it (01 §3.5).
    const last = this.d.db
      .prepare("SELECT id, outcome FROM dispatches WHERE owner = ? ORDER BY run_gen DESC LIMIT 1")
      .get(this.threadId) as { id: string; outcome: string | null } | undefined;
    if (last !== undefined && (last.outcome === "aborted" || last.outcome === "interrupted")) {
      this.dispatch(child, "resume", { continues: last.id });
    } else {
      this.dispatch(child, "initial");
    }
  }

  /** The child's live text to the attach hub (sanitized there); its exit pokes the attachers to re-read the state. */
  private wireAttach(threadId: string, backend: ChildBackend): void {
    const hub = this.d.attach;
    if (hub === undefined) return;
    backend.onOutput?.((text) => hub.publish(threadId, text));
    backend.onEvent((e) => {
      if (e.type === "exit") hub.endRun(threadId);
    });
  }

  private launchRejected(child: Child, reason: string, detail: string): Promise<void> {
    const { clock } = this.d;
    this.d.txns.tx("admit", (db) => {
      writeAudit(db, clock, {
        actor: "projectd",
        action: "launch_rejected",
        subject: this.runId,
        detail: { reason, detail },
      });
      this.faultSet(db, "config", `launch: ${reason}: ${detail}`);
      transitionThread(db, clock, {
        threadId: this.threadId,
        row: "T4",
        to: "ready",
        cause: "config",
        readyAt: this.probeAt(),
      });
      this.markOwned(db, child, "kill", "launch_rejected");
    });
    return this.endChild(child, "launch_rejected", { clean: false }, { kind: "none" });
  }

  // ---- dispatch (T3, and O4 / O7 re-prompts chosen by the run-end policy) ----

  private dispatch(
    child: Child,
    mode: DispatchMode,
    opts: { eventIds?: readonly string[]; continues?: string; db?: Db; completesAction?: boolean } = {},
  ): () => void {
    let text = "";
    // A resume tells the model what already ran (01 §3.5); read from the RPC logs before the transaction.
    const resume = mode === "resume" ? this.resumeLines() : undefined;
    const commit = (db: Db): CommittedDispatch => {
      const ctx = this.ctx(db);
      let ids = opts.eventIds ?? selectThreadEvents(db, this.threadId, this.d.clock.wallMs());
      if (ids.length === 0) {
        // Nothing queued (a resume after a stop): "continue from your checkpoint" (01 O4).
        ids = [enqueueEvent(ctx, { kind: "continue", target: this.target(), payload: { text: "continue" } })];
        if (mode === "initial") mode = "continue";
      }
      const before = (
        db.prepare("SELECT run_state FROM thread_runs WHERE id = ?").get(this.runId) as { run_state: string }
      ).run_state;
      const c = commitDispatch(ctx, {
        owner: this.threadId,
        threadRunId: this.runId,
        mode,
        eventIds: ids,
        ...(opts.continues === undefined ? {} : { continues: opts.continues }),
        ...(opts.completesAction === true ? { completesAction: true } : {}),
      });
      auditStateChange(db, this.d.clock, {
        machine: "run",
        subject: this.runId,
        from: before,
        to: "dispatching",
        cause: "dispatch",
        runGen: c.runGen,
      });
      text = renderThreadPrompt({
        runGen: c.runGen,
        mode,
        events: loadPromptEvents(db, c.dispatchId),
        ...(resume === undefined ? {} : { resume }),
      });
      return c;
    };
    const c = opts.db !== undefined ? commit(opts.db) : this.d.txns.tx("dispatch", commit);
    const send = () => {
      const run: Run = {
        dispatchId: c.dispatchId,
        runGen: c.runGen,
        scope: c.scopeEventId,
        terminalAccepted: false,
        dispatchedMono: this.d.clock.monotonicMs(),
        started: false,
        toolEnds: 0,
        toolNames: new Map(),
        builtinToolEnds: 0,
        assistantMessages: 0,
        lastStop: null,
        signals: new ChildSignals(this.d.clock, ROLE_TOOL_NAMES),
        progress: false,
        cap: null,
      };
      this.run = run;
      // The prompt result is an input like any other: the mailbox never waits on the child.
      child.backend.prompt(text).then(
        (res) => void this.enqueue("rpc.prompt", () => this.onPromptResult(child, run, res)),
        () => undefined,
      );
      // The stdin write is issued: the 02 §7.1 "Dispatch" effect boundary (04 §8.2).
      if (__PP_TEST__) fault.at("dispatch:after_effect");
    };
    if (opts.db === undefined) send();
    return send;
  }

  /** The lines a resume prompt adds: the interrupted run and the calls completed since the last checkpoint. */
  private resumeLines(): string[] {
    const calls = callsSinceCheckpoint(this.d.paths.logs, threadRunIds(this.d.db, this.threadId));
    return [
      "pp: this run resumes work that was interrupted; your session continues where it stopped.",
      ...renderResumeCalls(calls),
    ];
  }

  private onPromptResult(child: Child, run: Run, res: CommandResult): Promise<void> | void {
    if (child !== this.child || run !== this.run || child.owned || res.ok) return;
    if (AUTH_FAILURE.test(res.error)) {
      // T5: a preflight failure of class `auth` is a project fault; the thread waits for the next probe, unharmed.
      const { clock } = this.d;
      this.d.txns.tx("run_end", (db) => {
        this.settle(db, run.dispatchId, "prompt_rejected");
        this.faultSet(db, "auth", res.error);
        transitionThread(db, clock, {
          threadId: this.threadId,
          row: "T5",
          to: "ready",
          cause: "auth",
          readyAt: this.probeAt(),
        });
        this.markOwned(db, child, "kill", "prompt_rejected");
      });
      this.run = undefined;
      return this.endChild(child, "prompt_rejected", { clean: false }, { kind: "none" });
    }
    // T6: busy or unknown → the R0 path, counted.
    return this.failure("R0", { counted: true, row: "T6" });
  }

  // ---- inputs from the child ----

  private onBackendEvent(child: Child, e: BackendEvent): Promise<void> | void {
    if (child !== this.child || child.owned) return;
    const run = this.run;
    run?.signals.apply(e);
    if (this.action !== undefined) return this.onActionEvent(child, this.action, e);
    switch (e.type) {
      case "agent_start":
        if (run === undefined) return;
        run.started = true;
        // T7: watchdog baselines are M5; the run state is the signal rungs branch on (01 §3.1).
        this.d.txns.tx("dispatch", (db) => {
          if (!fenced(db, this.d.clock, this.threadId, run.runGen, "agent_start")) {
            setRunState(db, this.d.clock, this.runId, "dispatching", "streaming", "T7");
          }
        });
        return;
      case "tool_start":
        if (run !== undefined) run.toolNames.set(e.toolCallId, e.toolName);
        return;
      case "tool_end": {
        if (run === undefined) return;
        run.toolEnds++;
        run.progress = true;
        const name = run.toolNames.get(e.toolCallId);
        if (name !== undefined && !ROLE_TOOL_NAMES.has(name)) run.builtinToolEnds++;
        return;
      }
      case "message_end":
        if (run !== undefined) {
          run.lastStop = { stopReason: e.stopReason, errorMessage: e.errorMessage };
          if (e.errorMessage === null) run.progress = true;
          if (e.stopReason !== "error") run.assistantMessages++;
        }
        // A `message_end` without an error is a probe success: a project fault clears (01 §2.3, D64).
        if (e.stopReason !== "error" && e.errorMessage === null) this.probeSucceeded();
        return;
      case "turn_end":
        if (run === undefined) return;
        this.d.txns.tx("turn_end", (db) => {
          if (!fenced(db, this.d.clock, this.threadId, run.runGen, "turn_end")) {
            recordTurnUsage(db, this.d.clock, { dispatchId: run.dispatchId, usage: e.usage });
            evaluateCostMode(this.postCtx(db), admissionLimits(this.d.config));
            // R7 (01 §7): the guards of admission, re-read after every `usage` insert. Threads have no turn cap (D1).
            run.cap = capFailure(db, this.d.clock, this.d.config, this.threadId);
          }
        });
        // The cap is checked at the turn, not at the next tick (01 §7); the child is alive, it just ended a turn.
        return run.cap === null ? undefined : this.evaluate(true);
      case "agent_settled":
        return this.onSettled(child, e.aborted);
      case "exit":
        // During the handshake the closed channel rejects the launch instead.
        if (this.phase === "launching") return;
        return this.failure("R1", { counted: true });
      default:
        return;
    }
  }

  private onAgentEvent(child: Child, m: string, p: Payload): Promise<void> | void {
    if (m === "shell_exit") return this.d.shells.shellExit(this.runId, p);
    if (m === "shell_output") return this.d.shells.shellOutput(this.runId, p);
    if (child !== this.child || child.owned) return;
    if (m === "run_label" || m === "compaction_blocked") {
      recordLabel(
        {
          db: this.d.db,
          clock: this.d.clock,
          post: (text) => postOperator(this.postCtx(this.d.db), { kind: "notice", text }),
        },
        { runId: this.runId, runGen: this.run?.runGen ?? 0, thread: { id: this.threadId, seq: this.a.seq } },
        m,
        p,
      );
    }
  }

  private onChannelClosed(child: Child): Promise<void> | void {
    if (child !== this.child || child.owned || this.phase === "launching") return;
    // The agent stream is the child's identity (03 §3.1): its EOF is a crash (R1).
    return this.failure("R1", { counted: true });
  }

  // ---- run end: T9 through the policy ----

  private onSettled(child: Child, aborted: boolean): Promise<void> | void {
    const run = this.run;
    if (run === undefined) return;
    // Nothing of ours aborts a thread run in M4-1 (steers and stops are M5): an abort is a failure of the run.
    if (aborted) return this.failure("R1", { counted: true });
    const { clock } = this.d;
    const next = this.d.txns.tx("run_end", (db) => {
      // A settle for a dispatch that is no longer current changes nothing (01 §3.4).
      if (fenced(db, clock, this.threadId, run.runGen, "agent_settled")) return "fenced" as const;
      setRunState(db, clock, this.runId, ["dispatching", "streaming"], "settled", "T9");
      const decision = this.decide(db, run);
      if (decision.next === "dispatch") {
        const send = this.dispatch(child, decision.mode, {
          db,
          ...(decision.eventIds === undefined ? {} : { eventIds: decision.eventIds }),
          ...(decision.continues === undefined ? {} : { continues: decision.continues }),
        });
        return { send } as const;
      }
      if (decision.to === "running") throw new RangeError("a stop decision cannot keep the thread running");
      transitionThread(db, clock, {
        threadId: this.threadId,
        row: decision.row,
        to: decision.to,
        cause: decision.cause,
        coordinatorExpiryMs: this.d.config.durationMs("waits.coordinator_expiry"),
        ...(decision.readyAt === undefined ? {} : { readyAt: decision.readyAt }),
      });
      if (decision.card !== undefined) this.waitCard(db, decision.card);
      this.markOwned(db, child, "reap", `T9:${decision.to}`, false);
      return decision.afterReap === undefined ? ({} as const) : { afterReap: decision.afterReap };
    });
    if (next !== "fenced") this.run = undefined;
    if (next !== "fenced" && "send" in next) {
      next.send();
      return;
    }
    // O1-O3, O5, O6 and O7 miss 2 are clean ends (03 §4.2): stdin closed first.
    if (next !== "fenced") {
      this.ownChild(child);
      return this.endChild(child, "run_end", { clean: true }, { kind: "none", ...next });
    }
  }

  /** The run-end policy's decision for a run (T9, and T14 for a run that was aborted with an accepted report). */
  private decide(db: Db, run: Run): RunEndDecision {
    return this.d.runEnd({
      db,
      clock: this.d.clock,
      ids: this.d.ids,
      threadId: this.threadId,
      runId: this.runId,
      dispatchId: run.dispatchId,
      runGen: run.runGen,
      toolEnds: run.toolEnds,
      builtinToolEnds: run.builtinToolEnds,
      progress: madeProgress(run),
      lastStop: run.lastStop,
      deadAfterAttempts: this.d.config.number("events.dead_after_attempts"),
      digest: this.digestLimits(),
      seq: this.a.seq,
    });
  }

  /** A probe succeeded on this child (a `message_end` without error): a project fault clears (01 §2.3). */
  private probeSucceeded(): void {
    if (faultClass(this.d.db) === null) return;
    this.d.txns.tx("turn_end", (db) => void clearFaultOnProgress(this.postCtx(db), this.threadId));
  }

  /** The projectd card of a `waiting_operator` entry (T13, T9 under the repeat rule); the thread is already there. */
  private waitCard(db: Db, cause: string): void {
    createProjectdCard(
      {
        db: this.d.db,
        txns: this.d.txns,
        clock: this.d.clock,
        ids: this.d.ids,
        ops: this.d.ops,
        config: this.d.config,
        onOutbound: this.d.onOutbound,
      },
      db,
      { threadId: this.threadId, cause, since: this.d.clock.wallMs() },
    );
  }

  // ---- failures: one counted resume through `stalled` (T6/T10 → T13 or T12) ----

  /**
   * The child failed under the thread (R0, R1, T6) or projectd stops it. The thread goes `stalled` while projectd owns
   * the child; after the reap it goes back to `ready` to be admitted again (a respawn with `--session`), or `failed`
   * when a counted resume has no budget left (T12).
   */
  private failure(rung: string, o: { counted: boolean; row?: "T6" | "T10" }): Promise<void> | void {
    const child = this.child;
    if (child === undefined || child.owned) return;
    // An action in flight owns the child and its successor (ABORT-OWNER): the failure only ends its wait.
    if (this.action !== undefined) return this.escalate(rung);
    const run = this.run;
    const { clock } = this.d;
    this.d.txns.tx("run_end", (db) => {
      if (o.counted) {
        auditRung(db, clock, { rung, subject: this.threadId, runGen: run?.runGen ?? 0, successor: "resume" });
      }
      if (run !== undefined && !fenced(db, clock, this.threadId, run.runGen, rung)) {
        this.settle(db, run.dispatchId, o.counted ? "thread_failure" : "restart");
      }
      const t = getThread(db, this.threadId);
      if (t?.state === "running") {
        transitionThread(db, clock, { threadId: this.threadId, row: o.row ?? "T10", to: "stalled", cause: rung });
      }
      this.markOwned(db, child, "stop_run", encodeSuccessor({ kind: "resume", rung, counted: o.counted }));
    });
    this.run = undefined;
    return this.endChild(child, rung, { clean: !o.counted }, { kind: "resume", rung, counted: o.counted });
  }

  /** 01 §3.1 tick: a stop step past its deadline, else the rungs on the signals as they stand. */
  private async onTick(at: number): Promise<void> {
    if (this.spawned !== undefined && this.setupError !== undefined) return this.cleanupSpawn();
    const child = this.child;
    if (child === undefined || child.owned) return;
    if (this.action !== undefined) {
      const action = this.action;
      if (action.step === "hold") {
        const s = action.successor;
        return s.kind === "resume" && at >= (action.holdUntilMono ?? 0)
          ? this.resumeInPlace(child, action, s)
          : undefined;
      }
      // A step that outlives its deadline falls back to step 4 (01 §3.5).
      if (at > action.deadlineMono) await this.escalate(`${action.step}_timeout`);
      return;
    }
    const alive = await this.d.host.isAlive(child.identity);
    // The await let nothing else run in this mailbox, but a stop may have been claimed from outside it.
    if (child !== this.child || child.owned || this.action !== undefined) return;
    await this.evaluate(alive, at);
  }

  /**
   * D278: the detector found the shell quiet. Audit `wd.shell_stuck` and tell the package to stop that group (its
   * TERM, grace, KILL) and fail the tool. The run continues; no restart is counted. If the package does not act, R2
   * fires a minute past the shell's `due_at`.
   */
  stopShell(pgid: number, quietS: number): Promise<void> {
    return this.enqueue("shell_stop", async () => {
      const child = this.child;
      if (child === undefined || child.owned || this.action !== undefined) return;
      // One DB-only audit row: the 02 §7.1 "DB tool call" shape, so `PP_FAULT` brackets it like any such write.
      this.d.txns.tx("tool_call", (db) => {
        auditRung(db, this.d.clock, {
          rung: "shell_stuck",
          subject: this.threadId,
          runGen: this.run?.runGen ?? 0,
          successor: "shell_stop",
          detail: { pgid, quiet_s: quietS },
        });
      });
      await child.channel.sendEvent("shell_stop", { pgid, reason: "stuck", quiet_s: quietS }).catch(() => undefined);
    });
  }

  /** `int.gap` (01 §6): baselines restart and one idle window of grace opens; active time adds only `dm` (D73). */
  gap(): void {
    const at = this.d.clock.monotonicMs();
    void this.enqueue("gap", () => {
      this.child?.grace.open(at, watchdogLimits(this.d.config, this.a.type).idleMs, this.run?.signals);
    });
  }

  /** The rungs of 01 §3.3, first match wins (`selectRung`); the tick and a failing `turn_end` check both land here. */
  private evaluate(pgidAlive: boolean, at?: number): Promise<void> | void {
    const child = this.child;
    if (child === undefined || child.owned || this.action !== undefined) return;
    const { clock, config, db } = this.d;
    const run = this.run;
    const now = at ?? clock.monotonicMs();
    const t = db
      .prepare("SELECT active_ms, deadline_ms, extensions, steer_sent_period FROM threads WHERE id = ?")
      .get(this.threadId) as {
      active_ms: number;
      deadline_ms: number;
      extensions: number;
      steer_sent_period: number | null;
    };
    const runState =
      this.phase === "launching" ? "launching" : run === undefined ? "idle" : run.started ? "streaming" : "dispatching";
    // D278: an open `bash` call with a registered shell is judged by its own `due_at`, not by the per-tool wall clock.
    const bashDue = this.d.shells.bashDue(this.runId, stuckLimits(config));
    const openBash = [...bashDue].filter(([id]) => run?.signals.openTools.has(id) === true).map(([, due]) => due);
    const rung = selectRung({
      now,
      limits: watchdogLimits(config, this.a.type),
      runState,
      pgidAlive,
      windowStartedAt: child.grace.windowStart(run === undefined ? child.spawnedMono : run.dispatchedMono),
      graceUntil: child.grace.until,
      elapsedMs: t.active_ms,
      deadlineMs: t.deadline_ms,
      steer: { extensions: t.extensions, sentPeriod: t.steer_sent_period },
      cap: run?.cap ?? null,
      oldestToolAt: run?.signals.oldestOpenTool()?.startedAt ?? null,
      perToolAt: run?.signals.oldestOpenTool((id) => bashDue.has(id))?.startedAt ?? null,
      bashDueAt: openBash.length === 0 ? null : Math.min(...openBash),
      spanAt: run?.signals.openSpan?.startedAt ?? null,
      lastEventAt: run?.signals.lastEventAt ?? now,
    });
    if (rung === null) return;
    return this.applyRung(rung, t.extensions);
  }

  /** The rung's successor is only requested here; the stop's steps and the restart count are `stopRun`'s. */
  private applyRung(rung: Rung, extensions: number): Promise<void> | void {
    const child = this.child;
    const run = this.run;
    if (child === undefined) return;
    switch (rung) {
      case "R1":
        return this.failure("R1", { counted: true });
      case "R0":
        // While launching, aborting the handshake resolves it as `no_hello`/`no_ready`, which is R0.
        if (this.phase === "launching") return void child.handshake.abort();
        return this.failure("R0", { counted: true });
      case "R8":
        if (extensions === 0) return this.extendInPlace();
        return void this.requestStop(rung, { kind: "wait", state: "waiting_operator", cause: "deadline" });
      case "R8c":
        return this.checkpointSteer(child);
      case "R7":
        return void this.requestStop(
          rung,
          run?.cap === "project"
            ? { kind: "wait", state: "ready", cause: "capped" }
            : { kind: "wait", state: "waiting_operator", cause: "thread_cost" },
        );
      case "R2":
        return void this.requestStop(rung, { kind: "resume", rung, counted: true });
      case "R6":
      case "R4": {
        // Free when the run made progress and the free resumes between valid reports are not used up (01 §3.6).
        const t = this.d.db.prepare("SELECT free_resumes FROM threads WHERE id = ?").get(this.threadId) as {
          free_resumes: number;
        };
        const free =
          run?.progress === true && t.free_resumes < this.d.config.number(`limits.${this.a.type}.free_resumes`);
        return void this.requestStop(rung, { kind: "resume", rung, counted: !free });
      }
    }
  }

  private requestStop(rung: Rung, successor: StopSuccessor): boolean {
    const run = this.run;
    if (!this.beginStop(successor)) return false;
    this.d.txns.tx("run_end", (db) => {
      auditRung(db, this.d.clock, {
        rung,
        subject: this.threadId,
        runGen: run?.runGen ?? 0,
        successor: encodeSuccessor(successor),
      });
    });
    return true;
  }

  /** R8, extension unused (D9, D66): `deadline_ms` raised in place; no action, no abort, audited. */
  private extendInPlace(): void {
    const { clock, config } = this.d;
    const ms = extensionMs(config, this.a.type);
    this.d.txns.tx("run_end", (db) => {
      db.prepare("UPDATE threads SET deadline_ms = deadline_ms + ?, extensions = extensions + 1 WHERE id = ?").run(
        ms,
        this.threadId,
      );
      auditRung(db, clock, {
        rung: "R8",
        subject: this.threadId,
        runGen: this.run?.runGen ?? 0,
        successor: "extend",
        detail: { extension_ms: ms },
      });
      // The coordinator learns of it at once (01 §5.3 `deadline_extended`) and the catch-up summary carries it on.
      addHint(
        this.ctx(db),
        {
          origin: "projectd",
          threadId: this.threadId,
          text: `t${this.a.seq} reached its deadline: extended in place by ${Math.round(ms / MIN_MS)} min (the one automatic extension).`,
          flush: "deadline_extended",
          data: { extension_ms: ms },
        },
        this.digestLimits(),
      );
    });
  }

  /** R8c (D76): one `checkpoint_steer` per deadline period, recorded before it is sent. It does not hold the child. */
  private checkpointSteer(child: Child): void {
    const run = this.run;
    if (run === undefined) return;
    const sent = this.d.txns.tx("run_end", (db) => {
      if (fenced(db, this.d.clock, this.threadId, run.runGen, "checkpoint_steer")) return false;
      db.prepare("UPDATE threads SET steer_sent_period = extensions WHERE id = ?").run(this.threadId);
      auditRung(db, this.d.clock, {
        rung: "R8c",
        subject: this.threadId,
        runGen: run.runGen,
        successor: "checkpoint_steer",
      });
      return true;
    });
    if (sent)
      child.backend.steer(CHECKPOINT_STEER).then(
        () => undefined,
        () => undefined,
      );
  }

  // ---- process end (01 §3.5 steps 4-5, 03 §4.2) ----

  /** Takes the child out of the actor's hands in the transaction that decides its end. */
  private markOwned(db: Db, child: Child, kind: ActionKind, detail: string, own = true): void {
    if (own) this.ownChild(child);
    // 01 §3.4: the claim is the persisted CAS; a child another action already holds cannot take a second one.
    claimAction(db, this.d.clock, this.runId, kind, detail);
    setRunState(db, this.d.clock, this.runId, null, "ending", `${kind}:${detail}`);
  }

  private ownChild(child: Child): void {
    child.owned = true;
    child.handshake.abort();
    this.phase = "ending";
  }

  // ---- stop_run (01 §3.5) ----

  /**
   * Step 1: commit the claim with the successor, the settled dispatch and `stalled`; then step 2. The requested
   * successor is refined first (all in the claim's transaction, so a lost claim changes nothing):
   * - a run with an accepted report is finalized, never resumed (§3.5, T14);
   * - a run whose last `message_end` was a provider/transport error stop is classified first (D64): never counted,
   *   it waits and frees the slot, or for a child that keeps failing alone the operator decides (D150);
   * - a free resume (R4, R6) is free only with progress and while the free budget lasts, else it is counted (§3.6).
   */
  private beginStop(requested: StopSuccessor): boolean {
    const child = this.child;
    if (child === undefined || child.owned || this.phase !== "live" || this.action !== undefined) return false;
    // `recover` is the coordinator's successor (K6); a thread has none.
    if (requested.kind === "recover") return false;
    const run = this.run;
    const { clock, config } = this.d;
    let successor: StopSuccessor = requested;
    let readyAt: number | undefined;
    const claimed = this.d.txns.tx("run_end", (db) => {
      if (run !== undefined && fenced(db, clock, this.threadId, run.runGen, "stop_run")) return false;
      if (readAction(db, this.runId) !== null) return false;
      let settleAs: SettleCause | undefined = "restart";
      if (run !== undefined && successor.kind !== "cancel" && hasAcceptedReport(db, run.dispatchId)) {
        successor = { kind: "finalize" };
        settleAs = undefined; // the run-end policy settles it with its report (T14)
      } else if (run !== undefined && successor.kind === "resume" && run.lastStop?.stopReason === "error") {
        const plan = classifyProviderStop(this.postCtx(db), config, {
          threadId: this.threadId,
          seq: this.a.seq,
          progress: madeProgress(run),
          detail: run.lastStop.errorMessage,
        });
        if (plan.to === "ready") {
          readyAt = plan.readyAt;
          successor = { kind: "wait", state: "ready", cause: "provider_error" };
        } else {
          successor = { kind: "wait", state: "waiting_operator", cause: plan.card };
        }
        settleAs = "provider_error";
      } else if (successor.kind === "resume" && !successor.counted && FREE_RESUME_RUNGS.includes(successor.rung)) {
        const used = (
          db.prepare("SELECT free_resumes AS n FROM threads WHERE id = ?").get(this.threadId) as { n: number }
        ).n;
        const free = resumeIsFree({
          wantsFree: true,
          progress: run !== undefined && madeProgress(run),
          freeUsed: used,
          freeLimit: config.number(`limits.${this.a.type}.free_resumes`),
        });
        successor = { ...successor, counted: !free };
        if (free) db.prepare("UPDATE threads SET free_resumes = free_resumes + 1 WHERE id = ?").run(this.threadId);
      }
      if (!tryClaimAction(db, clock, this.runId, "stop_run", encodeSuccessor(successor))) return false;
      if (run !== undefined && settleAs !== undefined) {
        if (settleAs === "provider_error") {
          settleDispatch(this.postCtx(db), {
            dispatchId: run.dispatchId,
            cause: "provider_error",
            deadAfterAttempts: config.number("events.dead_after_attempts"),
            availableAt: readyAt ?? clock.wallMs(),
          });
        } else {
          this.settle(
            db,
            run.dispatchId,
            successor.kind === "resume" && successor.counted ? "thread_failure" : "restart",
          );
        }
      }
      if (getThread(db, this.threadId)?.state === "running") {
        transitionThread(db, clock, {
          threadId: this.threadId,
          row: "T10",
          to: "stalled",
          cause: successor.kind === "resume" ? successor.rung : successor.kind,
        });
      }
      return true;
    });
    if (!claimed) return false;
    const action: StopAction = {
      successor,
      step: "clear_queue",
      deadlineMono: clock.monotonicMs() + config.durationMs("stop.clear_queue"),
      run,
      ...(readyAt === undefined ? {} : { readyAt }),
    };
    this.action = action;
    // The commands are inputs like any other: the mailbox never waits on the child.
    child.backend.clearQueue().then(
      (res) => void this.enqueue("rpc.clear_queue", () => this.onClearQueue(child, action, res)),
      () => undefined,
    );
    return true;
  }

  /**
   * Step 2 done: text pi dropped from its queues is kept (it was meant for the model) as a `notice` event, which the
   * successor prompt delivers with everything else; step 3, `abort`. A finalize or cancel has no later prompt.
   */
  private onClearQueue(child: Child, action: StopAction, res: CommandResult): Promise<void> | void {
    if (this.action !== action || child !== this.child) return;
    if (!res.ok) return this.escalate("clear_queue_failed");
    const kind = action.successor.kind;
    if (res.cleared !== undefined && res.cleared.length > 0 && (kind === "resume" || kind === "wait")) {
      const text = `Text queued for you when the run was stopped (cleared, not lost): ${res.cleared.join(" | ")}`;
      this.d.txns.tx("run_end", (db) => {
        enqueueEvent(this.ctx(db), { kind: "notice", target: this.target(), payload: { text } });
      });
    }
    action.step = "abort";
    action.deadlineMono = this.d.clock.monotonicMs() + this.d.config.durationMs("stop.abort");
    child.backend.abort().then(
      (r) =>
        void this.enqueue("rpc.abort", () =>
          r.ok || this.action !== action ? undefined : this.escalate("abort_failed"),
        ),
      () => undefined,
    );
  }

  /** Inputs while an action owns the child: the settle ends step 3, an exit ends the wait, the rest is bookkeeping. */
  private onActionEvent(child: Child, action: StopAction, e: BackendEvent): Promise<void> | void {
    switch (e.type) {
      case "agent_settled":
        return this.onActionSettled(child, action);
      case "exit":
        return this.escalate("exit");
      case "turn_end": {
        // A turn that finishes before the abort lands is still spend (D236): recorded, no guard re-read (the stop is under way).
        const run = this.run;
        if (run !== undefined) {
          this.d.txns.tx(
            "turn_end",
            (db) => void recordTurnUsage(db, this.d.clock, { dispatchId: run.dispatchId, usage: e.usage }),
          );
        }
        return;
      }
      default:
        return;
    }
  }

  /** `rpc.agent_settled` while a stop owns the child is consumed here and never reaches the run-end check (§3.5). */
  private onActionSettled(child: Child, action: StopAction): Promise<void> | void {
    const { clock, config } = this.d;
    const s = action.successor;
    switch (s.kind) {
      case "cancel":
        return this.escalate("cancel");
      case "recover":
        return this.escalate("settled");
      case "wait":
        // The child ends cleanly and the thread waits where the rung said (T13); the slot is freed at the reap.
        return this.escalate("settled", { clean: true });
      case "finalize":
        return this.finalizeInPlace(child, action);
      case "resume":
        break;
    }
    // Step 5, in place: the process lives and the budget allows it.
    const t = getThread(this.d.db, this.threadId);
    const budget = config.number(`limits.${this.a.type}.restart_budget`);
    if (t === undefined || t.state !== "stalled" || (s.counted && t.restarts_used >= budget)) {
      return this.escalate("settled");
    }
    if (!s.counted && FREE_RESUME_RUNGS.includes(s.rung)) {
      // A free resume waits 30 s, 2 min, 5 min (§3.6): within one tick it is held in place, a longer wait frees the slot.
      const used = (
        this.d.db.prepare("SELECT free_resumes AS n FROM threads WHERE id = ?").get(this.threadId) as { n: number }
      ).n;
      const wait = resumeWaitMs(used);
      if (wait > config.durationMs("clock.tick")) return this.escalate("settled", { clean: true });
      this.d.txns.tx("run_end", (db) =>
        setRunState(db, clock, this.runId, ["dispatching", "streaming"], "settled", "int.abort_settled"),
      );
      action.step = "hold";
      action.holdUntilMono = clock.monotonicMs() + wait;
      return;
    }
    return this.resumeInPlace(child, action, s);
  }

  /** T11: the resume prompt goes to the same child; the dispatch clears the claim (`int.action_done`). */
  private resumeInPlace(child: Child, action: StopAction, s: { rung: string; counted: boolean }): void {
    const { clock } = this.d;
    const send = this.d.txns.tx("dispatch", (db) => {
      setRunState(db, clock, this.runId, ["dispatching", "streaming"], "settled", "int.abort_settled");
      if (s.counted) db.prepare("UPDATE threads SET restarts_used = restarts_used + 1 WHERE id = ?").run(this.threadId);
      transitionThread(db, clock, { threadId: this.threadId, row: "T11", to: "running", cause: `resume:${s.rung}` });
      writeAudit(db, clock, {
        actor: "projectd",
        action: "action_done",
        subject: this.threadId,
        detail: { kind: "stop_run", successor: encodeSuccessor({ kind: "resume", ...s }), in_place: true },
      });
      return this.dispatch(child, "resume", {
        db,
        completesAction: true,
        ...(action.run === undefined ? {} : { continues: action.run.dispatchId }),
      });
    });
    this.action = undefined;
    send();
  }

  /**
   * T14 in place: the aborted run had an accepted report, so its outcome O1-O6 applies as if the run had settled by
   * itself (01 §3.5). The policy settles the dispatch with the report; a continuation (O4) dispatches in this child,
   * anything else ends it cleanly.
   */
  private finalizeInPlace(child: Child, action: StopAction): Promise<void> | void {
    const { clock } = this.d;
    const run = action.run;
    if (run === undefined) return this.escalate("settled");
    const result = this.d.txns.tx("run_end", (db) => {
      setRunState(db, clock, this.runId, ["dispatching", "streaming"], "settled", "int.abort_settled");
      const decision = this.decide(db, run);
      writeAudit(db, clock, {
        actor: "projectd",
        action: "action_done",
        subject: this.threadId,
        detail: { kind: "stop_run", successor: "finalize", in_place: true },
      });
      if (decision.next === "dispatch") {
        transitionThread(db, clock, { threadId: this.threadId, row: "T14", to: "running", cause: "finalize" });
        const send = this.dispatch(child, decision.mode, {
          db,
          completesAction: true,
          ...(decision.eventIds === undefined ? {} : { eventIds: decision.eventIds }),
          ...(decision.continues === undefined ? {} : { continues: decision.continues }),
        });
        return { send } as const;
      }
      this.applyStop(db, "T14", decision);
      clearAction(db, this.runId);
      this.markOwned(db, child, "reap", `T14:${decision.to}`, false);
      return decision.afterReap === undefined ? ({} as const) : { afterReap: decision.afterReap };
    });
    this.run = undefined;
    this.action = undefined;
    if ("send" in result) {
      result.send();
      return;
    }
    this.ownChild(child);
    return this.endChild(child, "run_end", { clean: true }, { kind: "none", ...result });
  }

  /** The thread's transition for a run-end decision to stop the child, with its card (T9, T14). */
  private applyStop(db: Db, row: "T9" | "T14", decision: Extract<RunEndDecision, { next: "stop" }>): void {
    applyStopDecision(this.successorEnv(), db, this.me, row, decision);
  }

  /** Step 4 for a stop: the process ends, then the successor commits at the reap (`int.action_done`). */
  private escalate(why: string, o: { clean?: boolean } = {}): Promise<void> | void {
    const action = this.action;
    const child = this.child;
    if (action === undefined || child === undefined) return;
    this.action = undefined;
    this.d.txns.tx("run_end", (db) => {
      child.owned = true;
      child.handshake.abort();
      this.phase = "ending";
      setRunState(db, this.d.clock, this.runId, null, "ending", `stop_run:${why}`);
    });
    this.run = undefined;
    const s = action.successor;
    let successor: Successor;
    switch (s.kind) {
      case "resume":
        successor = { kind: "resume", rung: s.rung, counted: s.counted };
        break;
      case "wait":
        successor = {
          kind: "wait",
          state: s.state,
          cause: s.cause,
          ...(action.readyAt === undefined ? {} : { readyAt: action.readyAt }),
        };
        break;
      case "finalize":
        successor = { kind: "finalize", run: action.run };
        break;
      default:
        successor = { kind: "none" };
    }
    return this.endChild(child, why, { clean: o.clean === true }, successor);
  }

  /**
   * Ends the child, then commits T-reap: the run `ended` (the slot is free) and the successor. A reap that cannot be
   * confirmed keeps the run `ending`, so the slot stays held (02 §3), and tells the operator. The bracket is the
   * 02 §7.1 external-effect shape: Txn 1 records the intent, `killTree` + `reap` are the effect, Txn 2 closes.
   */
  private async endChild(child: Child, cause: string, o: { clean: boolean }, successor: Successor): Promise<void> {
    const { config, host, txns, clock } = this.d;
    if (o.clean) {
      child.backend.closeStdin();
      await Promise.race([child.exited, (this.d.sleep ?? realSleep)(config.durationMs("stop.stdin_close"))]);
    }
    child.channel.close();
    const shells = this.d.shells.groups(this.runId);
    txns.tx("reap", (db) =>
      writeAudit(db, clock, {
        actor: "projectd",
        action: "reap_start",
        subject: this.runId,
        detail: { cause, pgid: child.identity.pgid, shells: shells.map((g) => g.pgid) },
      }),
    );
    const killed = await host.killTree(child.identity, shells, { graceMs: config.durationMs("stop.term_grace") });
    // A shell group that failed the D70 proofs was not signalled and is not waited for (its row ends `exited`).
    const reap = await host.reap(child.identity, reapable(shells, killed.shells), {
      timeoutMs: config.durationMs("stop.reap_confirm"),
    });
    const exit = await Promise.race([child.exited, Promise.resolve(undefined)]);
    txns.afterEffect("reap");
    let afterReap: (() => Promise<unknown>) | undefined = successor.kind === "none" ? successor.afterReap : undefined;
    txns.txn2("reap", (db) => {
      db.prepare(
        `UPDATE thread_runs SET proc_status = ?, pending_action = NULL, end_cause = ?, ended_at = ?, exit_code = ?,
           exit_signal = ? WHERE id = ?`,
      ).run(
        reap.confirmed ? "reaped" : "unkillable",
        cause,
        clock.wallMs(),
        exit?.code ?? null,
        exit?.signal ?? null,
        this.runId,
      );
      for (const text of settleShellRows(db, clock, this.runId, killed.shells, reap)) {
        postOperator(this.postCtx(db), { kind: "notice", text: `t${this.a.seq}: ${text}` });
      }
      if (reap.confirmed) {
        setRunState(db, clock, this.runId, "ending", "ended", "int.reaped");
      } else {
        postOperator(this.postCtx(db), {
          kind: "notice",
          text: `t${this.a.seq}'s process (pgid ${child.identity.pgid}) survived SIGKILL; its slot stays held. See \`pp doctor\`.`,
        });
      }
      switch (successor.kind) {
        case "resume":
          writeAudit(db, clock, {
            actor: "projectd",
            action: "action_done",
            subject: this.threadId,
            detail: { kind: "stop_run", successor: encodeSuccessor({ ...successor }), in_place: false },
          });
          this.resume(db, successor);
          break;
        case "wait":
          this.waitState(db, successor);
          break;
        case "finalize":
          afterReap = this.finalizeAtReap(db, successor.run);
          break;
        case "none":
          break;
      }
    });
    if (child === this.child) this.child = undefined;
    this.phase = "ended";
    if (!reap.confirmed) return;
    this.d.onReaped();
    if (afterReap !== undefined) {
      // D67: the terminal snapshot needs the reap; it records its own outcome, so a failure is only logged here.
      await afterReap().catch((err: unknown) => {
        this.d.log.error("thread.after_reap_failed", { thread: safe(this.threadId) }, err);
      });
    }
  }

  private successorEnv(): SuccessorEnv {
    const { db, txns, clock, ids, config, ops, onOutbound } = this.d;
    return { db, txns, clock, ids, config, ops, onOutbound };
  }

  private get me() {
    return { id: this.threadId, seq: this.a.seq, type: this.a.type };
  }

  private resume(db: Db, s: { rung: string; counted: boolean }): void {
    applyResume(this.successorEnv(), db, this.me, s);
  }

  private waitState(db: Db, s: { state: WaitState; cause: string; readyAt?: number }): void {
    applyWait(this.successorEnv(), db, this.me, s);
  }

  /**
   * T14 at the reap: the child had to be killed, so a continuation (O4) cannot dispatch in it; the thread is `ready`
   * and the next admission resumes it. Any other outcome applies as it would have. Returns the D67 follow-up.
   */
  private finalizeAtReap(db: Db, run: Run | undefined): (() => Promise<unknown>) | undefined {
    if (getThread(db, this.threadId)?.state !== "stalled" || run === undefined) return undefined;
    const decision = this.decide(db, run);
    writeAudit(db, this.d.clock, {
      actor: "projectd",
      action: "action_done",
      subject: this.threadId,
      detail: { kind: "stop_run", successor: "finalize", in_place: false },
    });
    if (decision.next === "dispatch") {
      transitionThread(db, this.d.clock, { threadId: this.threadId, row: "T14", to: "ready", cause: "finalize" });
      return undefined;
    }
    this.applyStop(db, "T14", decision);
    return decision.afterReap;
  }

  // ---- project faults (01 §2.3) ----

  /** `int.fault_set`: one operator post on set; probes clear it (D64, D228). */
  private faultSet(db: Db, cls: string, detail: string): void {
    setProjectFault(this.postCtx(db), this.d.config, {
      class: cls,
      by: this.threadId,
      detail: { detail },
      text: `Pi cannot start: ${cls}: ${detail.slice(0, 300)}; fix it (see \`pp status\`); projectd retries on its own.`,
    });
  }

  /** D64: a thread stopped by a fault is `ready` again at the next probe (the ladder's next step). */
  private probeAt(): number {
    return probeAt(this.d.db, this.d.clock);
  }

  // ---- helpers ----

  private target(): `t${number}` {
    return `t${this.a.seq}`;
  }

  private ctx(db: Db): InboxContext {
    return { db, clock: this.d.clock, ids: this.d.ids, onOutbound: this.d.onOutbound };
  }

  private postCtx(db: Db): InboxContext {
    return { ...this.ctx(db), push: this.d.config.boolean("channels.ntfy.enabled") };
  }

  private settle(db: Db, dispatchId: string, cause: SettleCause) {
    return settleDispatch(this.postCtx(db), {
      dispatchId,
      cause,
      deadAfterAttempts: this.d.config.number("events.dead_after_attempts"),
    });
  }

  private digestLimits(): DigestLimits {
    return {
      windowMs: this.d.config.durationMs("digest.window"),
      maxHints: this.d.config.number("digest.max_hints"),
    };
  }

  private limitsSnapshot(): Record<string, string | number> {
    const { config } = this.d;
    const t = this.a.type;
    const out: Record<string, string | number> = {};
    for (const k of ["start_window", "idle_base", "per_tool", "span", "deadline", "checkpoint_lead"]) {
      out[k] = config.string(`limits.${t}.${k}`);
    }
    out["restart_budget"] = config.number(`limits.${t}.restart_budget`);
    out["free_resumes"] = config.number(`limits.${t}.free_resumes`);
    return out;
  }
}

/** The newest session file of the thread's earlier child runs: a respawn continues that pi session (01 §3.5). */
function lastSessionFile(db: Db, threadId: string, exceptRunId: string): string | undefined {
  const r = db
    .prepare(
      `SELECT session_file FROM thread_runs WHERE thread_id = ? AND id <> ? AND session_file IS NOT NULL
       ORDER BY started_at DESC, id DESC LIMIT 1`,
    )
    .get(threadId, exceptRunId) as { session_file: string } | undefined;
  return r?.session_file;
}

/** An accepted report (T-report linked it to the dispatch, D122): the aborted run's outcome applies (§3.5). */
function hasAcceptedReport(db: Db, dispatchId: string): boolean {
  return (
    db
      .prepare(`SELECT 1 FROM dispatches d JOIN reports r ON r.id = d.report_id WHERE d.id = ? AND r.accepted = 1`)
      .get(dispatchId) !== undefined
  );
}

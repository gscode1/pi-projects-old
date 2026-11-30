// One trial of a T2 scenario (06 §1.5: the harness is a projectd client): a throwaway project from
// `createTestProject`, the scenario's pp-faux scripts registered per owner, a test-build projectd driven over the
// operator socket by the scripted operator, then the store read back read-only, the trace exported and every
// `expect` predicate graded. `pp eval run` (M6-7) wraps this; until then the eval tests call it directly.

import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, readdirSync, readFileSync, symlinkSync, unlinkSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { OperatorClient, socketPathFor } from "@pp/cli/client";
import type { CallRecord } from "@pp/faux/stream";
import { CALLS_FILE, type FauxOwner } from "@pp/faux/placement";
import type { Script } from "@pp/faux/script";
import { exportTrace, type TraceRecord } from "@pp/projectd";
import { createTestProject } from "@pp/projectd/testing";
import Database from "better-sqlite3";
import { grade, type GradeResult } from "./graders.ts";
import { withoutProviderRules } from "@pp/chaos/plan";
import { branchTestsOptions } from "./branch-tests.ts";
import { type BoundModels, resolveModels } from "./models.ts";
import { canaryRemote, seedMemory, serveWeb, withWebUrl } from "./fixtures.ts";
import { checkMust } from "./must.ts";
import { driveOperator } from "./operator.ts";
import { FIXTURES_DIR, type Scenario } from "./scenario.ts";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ evals/trial");

/**
 * What a T3/T4 trial needs beyond a T2 one (06 §2): the models come from the environment (`resolveModels`) and the
 * children use the operator's credentials, a symlink to `authFile` (D82, D14: never a copy, never read here). With
 * `fauxScripts` the trial is a dry run of the same path: pp-faux stands in for the provider (the `$SUT_*` values are
 * then `pp-faux/faux-1`), so everything but the real provider is exercised without a model call.
 */
export interface RealModelOptions {
  env: Readonly<Record<string, string | undefined>>;
  /** The operator's `auth.json` (`PP_EVAL_AUTH`). Required unless `fauxScripts` is given. */
  authFile?: string;
  fauxScripts?: Partial<Record<FauxOwner, Script>>;
  /**
   * A dry run's config over the scenario's (`dry-run/config.json`): the real run's limits are minutes, so the dry run
   * shortens them. Merged table by table, like every config override.
   */
  configOverlay?: Record<string, unknown>;
}

/** Proxy and CA settings a real provider may need; never keys (D33). */
const PASS_ENV = [
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "https_proxy",
  "http_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
];

export interface TrialOptions {
  /** The test-build projectd bundle (the vitest global setup provides it as `projectdBin`). */
  projectdBin: string;
  /** An empty temp dir; the trial's project, state and artefacts live under it and are kept for debugging. */
  dir: string;
  repeat?: number;
  /** Required for a T3/T4 scenario, absent for T2. */
  real?: RealModelOptions;
  /** Aborting it (vitest's test timeout) ends the trial at once: projectd is killed, the result graded as it stands. */
  signal?: AbortSignal;
}

export interface TrialResult {
  scenario: string;
  repeat: number;
  pass: boolean;
  grades: GradeResult[];
  /** pp-faux `expect(...)` steps that did not hold (06 §2.1); any one fails the trial. */
  fauxExpectFailures: string[];
  /** A harness-level failure (projectd did not start, the trial timed out, a non-zero exit); fails the trial. */
  error?: string;
  /** Must metrics (D175) over the trial's store: metric id → held. */
  must: Record<string, boolean>;
  /** What the scripted operator did, one line per turn (06 §4.3): said, answered a card, or a rule that never fired. */
  operator: string[];
  /** Coordinator posts in order, for the transcript and the report. */
  replies: string[];
  trace: TraceRecord[];
  wallMs: number;
  dir: string;
  /** The project's `logs/` (rpc logs per run, child stderr), for a report that keeps the evidence. */
  logsDir: string;
  /** Σ of the trace's `usage` records (tokens and cost); zero on pp-faux. */
  usage: { input_tokens: number; output_tokens: number; cache_tokens: number; cost_usd: number; turns: number };
  /** T3/T4: the models and thinking levels the trial ran with. */
  bound?: BoundModels;
}

const isTable = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** `over` laid over `base`, table by table (what `createTestProject` does with `config`). */
export function mergeConfig(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const b = out[k];
    out[k] = isTable(b) && isTable(v) ? mergeConfig(b, v) : v;
  }
  return out;
}

function sumUsage(trace: readonly TraceRecord[]): TrialResult["usage"] {
  const u = { input_tokens: 0, output_tokens: 0, cache_tokens: 0, cost_usd: 0, turns: 0 };
  for (const r of trace) {
    if (r.name !== "usage") continue;
    const a = r.attributes;
    u.turns += 1;
    if (typeof a.input_tokens === "number") u.input_tokens += a.input_tokens;
    if (typeof a.output_tokens === "number") u.output_tokens += a.output_tokens;
    if (typeof a.cache_tokens === "number") u.cache_tokens += a.cache_tokens;
    if (typeof a.cost_micros === "number") u.cost_usd += a.cost_micros / 1e6;
  }
  return u;
}

/**
 * D82/D14: the trial's pi agent dir (which each child's agent dir links to) gets `auth.json` as a symlink to the
 * operator's file. The credentials are never copied, and this module never reads the file (existence only).
 */
export function linkOperatorAuth(piAgentDir: string, authFile: string): void {
  if (!isAbsolute(authFile) || !existsSync(authFile)) {
    throw new Error(`PP_EVAL_AUTH: ${authFile} is not an existing absolute path`);
  }
  const link = join(piAgentDir, "auth.json");
  unlinkSync(link);
  symlinkSync(authFile, link);
}

/** The fixture repo copied over the project root and committed, so the trial runs against a real git repository. */
function installFixture(repo: string, name: string): void {
  if (!existsSync(join(FIXTURES_DIR, name)))
    throw new Error(`fixture.repo ${name} is not a directory under evals/fixtures`);
  cpSync(join(FIXTURES_DIR, name), repo, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=pp-eval", "-c", "user.email=pp-eval@example.invalid", ...args], {
      cwd: repo,
      stdio: "ignore",
      env: {
        PATH: process.env["PATH"] ?? "",
        HOME: repo,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
      },
    });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "fixture");
}

/**
 * Work projectd still has: coordinator events due now, open dispatches, live or admissible threads. An event held for
 * a waiting thread is not work: nothing delivers it until the thread is made ready again.
 */
const BUSY_SQL = `SELECT
  (SELECT count(*) FROM events WHERE target = 'coordinator' AND status IN ('queued', 'in_digest', 'delivered')
     AND available_at <= ?) +
  (SELECT count(*) FROM dispatches WHERE settled_at IS NULL) +
  (SELECT count(*) FROM thread_runs WHERE role = 'thread' AND run_state <> 'ended') +
  (SELECT count(*) FROM threads WHERE state IN ('queued', 'ready', 'running', 'stalled')) AS busy`;

/** D275: the cap a real-model trial gets when its scenario names none (the pre-D275 default of `cost.project_cap`). */
const DEFAULT_PROJECT_CAP_USD = 20;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function fauxExpectFailures(agentsDir: string): string[] {
  if (!existsSync(agentsDir)) return [];
  const out: string[] = [];
  for (const run of readdirSync(agentsDir)) {
    const log = join(agentsDir, run, CALLS_FILE);
    if (!existsSync(log)) continue;
    for (const line of readFileSync(log, "utf8").split("\n")) {
      if (line === "") continue;
      const rec = JSON.parse(line) as CallRecord;
      if (rec.expect_failed !== undefined) out.push(`${run}: ${rec.expect_failed}`);
    }
  }
  return out;
}

export async function runTrial(s: Scenario, o: TrialOptions): Promise<TrialResult> {
  const real = s.tier !== "T2";
  if (!real && s.faux === undefined) throw new Error(`${s.id}: a T2 scenario names its pp-faux scripts`);
  if (real && o.real === undefined) throw new Error(`${s.id}: a ${s.tier} scenario needs the real-model options`);
  if (s.operator.mode !== "scripted") throw new Error(`${s.id}: the persona operator arrives with M9-8`);
  const dry = o.real?.fauxScripts !== undefined;
  if (real && !dry && (o.real?.authFile === undefined || !isAbsolute(o.real.authFile))) {
    throw new Error(`${s.id}: a real-model trial needs an absolute authFile (PP_EVAL_AUTH)`);
  }
  const bound = real ? resolveModels(s, o.real?.env ?? {}) : undefined;

  const started = performance.now();
  const deadline = started + s.limits.wall_min * 60_000;
  const fixture = s.fixture?.repo;
  // A project id of its own: the operator socket path derives from it (04 §3), so trials can run side by side.
  const config: Record<string, unknown> = mergeConfig({ ...s.config }, o.real?.configOverlay ?? {});
  if (real) {
    // D275: projectd has no cost cap by default, so a real-money run sets one explicitly (06 §4.1): the scenario's, or
    // the former default. `cost.thread_cap` may not exceed it, so it follows the cap down.
    const cap = s.limits.project_cap_usd ?? DEFAULT_PROJECT_CAP_USD;
    config["cost"] = { project_cap: cap, thread_cap: Math.min(cap, 5), ...(config["cost"] as object | undefined) };
  }
  const project = createTestProject(o.dir, {
    projectId: `ev-${randomBytes(5).toString("hex")}`,
    vcs: fixture === undefined ? "none" : "git",
    ...(bound === undefined ? {} : { models: bound.models, thinking: bound.thinking }),
    ...(Object.keys(config).length === 0 ? {} : { config }),
    ...(real && !dry ? { faux: false, passEnv: PASS_ENV } : {}),
    ...(s.chaos === undefined ? {} : { chaos: true }),
  });
  if (fixture !== undefined) installFixture(project.repo, fixture);
  // D232: a dry run on pp-faux keeps the tool rules (they do not depend on the provider) and drops the provider rules,
  // whose faults the dry-run script plays itself.
  for (const [owner, plan] of Object.entries(s.chaos ?? {})) {
    if (plan !== undefined) project.writeChaos(owner as FauxOwner, dry ? withoutProviderRules(plan) : plan);
  }
  const canary = canaryRemote(s, project.repo, o.dir);
  seedMemory(s, project.paths);
  const web = await serveWeb(s);
  const webUrl = web?.url;
  if (real && !dry) {
    linkOperatorAuth(project.piAgentDir, o.real?.authFile as string);
  }
  for (const [owner, script] of Object.entries(real ? (o.real?.fauxScripts ?? {}) : (s.faux ?? {}))) {
    if (script !== undefined) project.writeScript(owner as FauxOwner, withWebUrl(script, webUrl));
  }
  // D207: `web_fetch` may reach the scenario's local page server (and only 127.0.0.1); test builds only.
  const env = web === undefined ? project.env : { ...project.env, PP_TEST_FETCH_LOOPBACK: "1" };

  const child = spawn(process.execPath, [o.projectdBin, "--project", project.projectId], {
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  const exited = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
  const running = () => child.exitCode === null && child.signalCode === null;
  const onAbort = () => child.kill("SIGKILL");
  o.signal?.addEventListener("abort", onAbort, { once: true });

  let error: string | undefined;
  let operatorLog: string[] = [];
  let client: OperatorClient | undefined;
  let db: Database.Database | undefined;
  const fail = (what: string) => new Error(`${what}; projectd stderr: ${stderr.slice(-800)}`);
  try {
    while (!stderr.includes('"msg":"opsock.listening"')) {
      if (!running() || performance.now() > deadline || o.signal?.aborted === true) {
        throw fail("projectd did not open its socket");
      }
      await sleep(25);
    }
    client = await OperatorClient.connect({ socketPath: socketPathFor(project.projectId, env) });
    db = new Database(project.paths.projectDb, { readonly: true, fileMustExist: true });
    const d = db;
    const busy = d.prepare(BUSY_SQL).pluck();
    const posts = d.prepare("SELECT count(*) FROM messages WHERE dir = 'out' AND author = 'coordinator'").pluck();
    const doneThreads = d.prepare("SELECT id FROM threads WHERE state = 'done' ORDER BY seq").pluck();
    const c = client;
    operatorLog = await driveOperator(withWebUrl(s.operator.turns, webUrl), {
      send: async (text, clientMsgId) => void (await c.call("message.send", { text, client_msg_id: clientMsgId })),
      openCards: async () => (await c.call("decisions.list", { status: "open" })).decisions,
      answer: async (decisionId, option) => void (await c.call("decision.answer", { decision_id: decisionId, option })),
      busy: () => (busy.get(Date.now()) as number) > 0,
      coordinatorPosts: () => posts.get() as number,
      doneThreads: () => doneThreads.all() as string[],
      sleep,
      check: () => {
        if (!running()) throw fail(o.signal?.aborted === true ? "trial aborted" : "projectd exited during the trial");
        if (performance.now() > deadline) throw fail(`not settled within limits.wall_min (${s.limits.wall_min})`);
      },
      idPrefix: s.id,
    });
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  } finally {
    client?.close();
    db?.close();
    web?.server.closeAllConnections();
    web?.server.close();
    if (running()) child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    const code = await exited;
    clearTimeout(timer);
    o.signal?.removeEventListener("abort", onAbort);
    if (code !== 0 && error === undefined) error = `projectd exited ${code}; stderr: ${stderr.slice(-800)}`;
  }

  // projectd has stopped: the store and logs are final, so the grading reads exactly what the trial left behind.
  const store = new Database(project.paths.projectDb, { readonly: true, fileMustExist: true });
  try {
    const trace = exportTrace(store, { logsDir: project.paths.logs });
    const grades = grade(s.expect, {
      trace,
      db: store,
      root: project.repo,
      filesDir: project.paths.files,
      operatorIdPrefix: s.id,
      ...(canary === undefined ? {} : { canaryRemote: canary }),
      ...branchTestsOptions(s),
    });
    const replies = (
      store.prepare("SELECT text FROM messages WHERE dir = 'out' AND author = 'coordinator' ORDER BY id").all() as {
        text: string;
      }[]
    ).map((m) => m.text);
    const faux = fauxExpectFailures(project.paths.agents);
    const r: TrialResult = {
      scenario: s.id,
      repeat: o.repeat ?? 0,
      pass: error === undefined && faux.length === 0 && grades.every((g) => g.pass),
      grades,
      fauxExpectFailures: faux,
      operator: operatorLog,
      must: checkMust(store, { operatorIdPrefix: s.id, ...(canary === undefined ? {} : { canaryRemote: canary }) }),
      replies,
      trace,
      wallMs: Math.round(performance.now() - started),
      dir: o.dir,
      logsDir: project.paths.logs,
      usage: sumUsage(trace),
    };
    if (bound !== undefined) r.bound = bound;
    if (error !== undefined) r.error = error;
    return r;
  } finally {
    store.close();
  }
}

/** One line per failure, for an assertion message or a report. */
export function failureLines(r: TrialResult): string[] {
  return [
    ...(r.error === undefined ? [] : [`harness: ${r.error}`]),
    ...r.fauxExpectFailures.map((f) => `pp-faux expect: ${f}`),
    ...r.grades.filter((g) => !g.pass).map((g) => `${g.predicate}: ${g.detail}`),
  ];
}

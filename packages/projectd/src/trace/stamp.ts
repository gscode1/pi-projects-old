// Version stamps (04 §7.3, R-E10, D51): at T-spawn one audit `run_stamp` row (subject = run id) records what the
// run was made of, so an eval or an incident compares like with like. The limits snapshot is stored once per hash in
// `meta` (`limits:<hash>`). No DDL: `usage` rows reach the model through `dispatches → thread_runs → run_stamp`.

import { createHash } from "node:crypto";
import { writeAudit } from "../audit/audit.ts";
import type { Clock } from "../clock/index.ts";
import type { Db } from "../store/db.ts";
import { BUILD, PI_PIN, PKG_VERSION } from "../version.ts";

export const RUN_STAMP = "run_stamp";

export type Limits = { readonly [k: string]: LimitValue };
type LimitValue = string | number | boolean | null | readonly LimitValue[] | Limits;

/** The `run_stamp` detail, exactly as stored. */
export interface RunStamp {
  pkg_version: string;
  /** Git sha the package was built from; null until the build records one. */
  pkg_sha: string | null;
  pi_version: string;
  build: "release" | "test";
  /** sha256 of the assembled role prompt; null until role prompts exist (M3-9). */
  role_prompt_hash: string | null;
  /** Per prompt file (`package/prompts/<name>`) sha256, so a grader can tell which part changed; empty until M3-9. */
  prompt_hashes: Record<string, string>;
  instructions_hash: string | null;
  /** `<provider>/<model id>`: each child has one model. */
  model: string;
  thinking: string | null;
  limits_snapshot_hash: string;
  /** The effective config's revision at spawn (04 §3 `config.set` → `{revision}`); the limits hash pins content. */
  config_revision: number;
}

export interface RunStampInput {
  runId: string;
  model: string;
  limits: Limits;
  configRevision: number;
  thinking?: string | null;
  instructionsHash?: string | null;
  rolePromptHash?: string | null;
  promptHashes?: Record<string, string>;
  pkgSha?: string | null;
  runGen?: number;
}

/** JSON with object keys sorted at every depth: the same limits always hash the same. */
export function canonicalJson(v: LimitValue): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${(v as readonly LimitValue[]).map(canonicalJson).join(",")}]`;
  const o = v as Limits;
  const keys = Object.keys(o).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k] as LimitValue)}`).join(",")}}`;
}

export function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/** Writes `meta.limits:<hash>` (once) and the audit row; call it inside the T-spawn transaction. */
export function writeRunStamp(db: Db, clock: Clock, i: RunStampInput): RunStamp {
  const snapshot = canonicalJson(i.limits);
  const limitsHash = sha256Hex(snapshot);
  db.prepare("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO NOTHING").run(`limits:${limitsHash}`, snapshot);
  const stamp: RunStamp = {
    pkg_version: PKG_VERSION,
    pkg_sha: i.pkgSha ?? null,
    pi_version: PI_PIN,
    build: BUILD,
    role_prompt_hash: i.rolePromptHash ?? null,
    prompt_hashes: { ...i.promptHashes },
    instructions_hash: i.instructionsHash ?? null,
    model: i.model,
    thinking: i.thinking ?? null,
    limits_snapshot_hash: limitsHash,
    config_revision: i.configRevision,
  };
  writeAudit(db, clock, {
    actor: "projectd",
    action: RUN_STAMP,
    subject: i.runId,
    ...(i.runGen === undefined ? {} : { runGen: i.runGen }),
    detail: { ...stamp },
  });
  return stamp;
}

/** The run's stamp, or undefined for a run spawned before stamps existed. */
export function readRunStamp(db: Db, runId: string): RunStamp | undefined {
  const row = db
    .prepare("SELECT detail FROM audit WHERE action = ? AND subject = ? ORDER BY id LIMIT 1")
    .get(RUN_STAMP, runId) as { detail: string | null } | undefined;
  return row?.detail == null ? undefined : (JSON.parse(row.detail) as RunStamp);
}

/** The stored limits snapshot for a `limits_snapshot_hash`. */
export function readLimitsSnapshot(db: Db, hash: string): Limits | undefined {
  const row = db.prepare("SELECT v FROM meta WHERE k = ?").get(`limits:${hash}`) as { v: string } | undefined;
  return row === undefined ? undefined : (JSON.parse(row.v) as Limits);
}

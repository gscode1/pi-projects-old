// The one project-fault state machine (01 §2.3, D20, D64; M8-4, D228). `project.fault_class` is the state; the
// coordinator actor, every thread actor and the provider-error classifier all set and clear it through the functions
// here, so a fault has exactly one set post, one clear post, one probe schedule and one set of side effects.
// Transaction-body functions: the caller owns the transaction.

import { parseDuration } from "@pp/protocol";
import { writeAudit } from "../audit/audit.ts";
import type { Clock } from "../clock/index.ts";
import type { EffectiveConfig } from "../config/load.ts";
import type { InboxContext } from "../inbox/events.ts";
import { postOperator } from "../inbox/posts.ts";
import type { Db } from "../store/db.ts";

/** The probe schedule is project-wide, not per actor: a coordinator probe and a thread probe share one ladder. */
const NEXT_PROBE = "fault_next_probe_at";
const PROBE_STEP = "fault_probe_step";

export function faultClass(db: Db): string | null {
  return (
    (db.prepare("SELECT fault_class FROM project WHERE id = 1").get() as { fault_class: string | null } | undefined)
      ?.fault_class ?? null
  );
}

function metaNumber(db: Db, k: string): number {
  const r = db.prepare("SELECT v FROM meta WHERE k = ?").get(k) as { v: string } | undefined;
  return r === undefined ? 0 : Number(r.v);
}

function setMeta(db: Db, k: string, v: number): void {
  db.prepare("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").run(k, String(v));
}

/** The next probe time under a fault (0: probe now). */
export function nextProbeAt(db: Db): number {
  return metaNumber(db, NEXT_PROBE);
}

/** No fault, or the ladder's next step has come (01 §2.3: "the end of an outage is noticed within 10 min"). */
export function probeDue(db: Db, now: number): boolean {
  return faultClass(db) === null || now >= nextProbeAt(db);
}

/**
 * A probe starts now (a coordinator K3 or a thread admission under a fault): the next one is one ladder step later
 * (1, 2, 5, 10 min, then every 10 min: the last step repeats, D64). Taken at the start, so a probe that fails has
 * already moved the ladder on.
 */
export function takeProbe(db: Db, clock: Clock, config: EffectiveConfig): void {
  const steps = (config.get("faults.probe_backoff") as string[]).map(parseDuration);
  const step = metaNumber(db, PROBE_STEP);
  setMeta(db, NEXT_PROBE, clock.wallMs() + (steps[Math.min(step, steps.length - 1)] ?? 600_000));
  setMeta(db, PROBE_STEP, step + 1);
}

function resetProbe(db: Db): void {
  db.prepare("DELETE FROM meta WHERE k IN (?, ?)").run(NEXT_PROBE, PROBE_STEP);
}

/**
 * Entries already in `waiting_coordinator` when a mode that delivers no digests starts (`capped`, a project fault)
 * get `wait_expires_at` = start + `waits.coordinator_expiry` if unset, so T18 still creates their card (D72, D231).
 */
export function stampWaitExpiries(db: Db, now: number, expiryMs: number): void {
  db.prepare(
    "UPDATE threads SET wait_expires_at = ? WHERE state = 'waiting_coordinator' AND wait_expires_at IS NULL",
  ).run(now + expiryMs);
}

export interface FaultSet {
  class: string;
  /** The text of the one operator post. */
  text: string;
  /** Audit detail (class and the text are added). */
  detail: Record<string, unknown>;
  /** The child whose failure set it: `coordinator` or a thread id. */
  by: string;
}

/**
 * `int.fault_set`: false when a fault is already set (a second cause adds no post). The ladder starts at its first
 * step; a thread that stopped on the fault waits for that probe time.
 */
export function setProjectFault(ctx: InboxContext, config: EffectiveConfig, f: FaultSet): boolean {
  const { db, clock } = ctx;
  if (faultClass(db) !== null) return false;
  db.prepare("UPDATE project SET fault_class = ? WHERE id = 1").run(f.class);
  writeAudit(db, clock, {
    actor: "projectd",
    action: "fault_set",
    subject: "project",
    detail: { class: f.class, thread: f.by === "coordinator" ? undefined : f.by, ...f.detail },
  });
  postOperator(ctx, { kind: "notice", text: f.text });
  resetProbe(db);
  takeProbe(db, clock, config);
  stampWaitExpiries(db, clock.wallMs(), config.durationMs("waits.coordinator_expiry"));
  return true;
}

function lastId(db: Db, action: string, subject: string): number {
  return (
    (
      db.prepare("SELECT max(id) AS id FROM audit WHERE action = ? AND subject = ?").get(action, subject) as {
        id: number | null;
      }
    ).id ?? 0
  );
}

/** The repeat rule (D64) is armed for the child: a clear by another child came after the fault it alone set. */
export function repeatArmed(db: Db, child: string): boolean {
  return lastId(db, "provider_repeat_armed", child) > lastId(db, "provider_repeat_used", child);
}

/** Records that the armed repeat rule was used for the child. */
export function useRepeat(db: Db, clock: Clock, child: string): void {
  writeAudit(db, clock, { actor: "projectd", action: "provider_repeat_used", subject: child });
}

/**
 * A `provider_down` set by one child alone and cleared by a different child arms the repeat rule for that child (D64):
 * its next no-progress stop is that child's own failure (a thread's card, the coordinator's K6) and not a fault.
 */
export function armRepeatRule(db: Db, clock: Clock, clearedClass: string, by: string): void {
  if (clearedClass !== "provider_down") return;
  const set = db
    .prepare("SELECT detail FROM audit WHERE action = 'fault_set' AND subject = 'project' ORDER BY id DESC LIMIT 1")
    .get() as { detail: string | null } | undefined;
  const alone = set?.detail == null ? null : ((JSON.parse(set.detail) as { alone?: string | null }).alone ?? null);
  if (alone === null || alone === by) return;
  writeAudit(db, clock, {
    actor: "projectd",
    action: "provider_repeat_armed",
    subject: alone,
    detail: { cleared_by: by },
  });
}

/**
 * A probe succeeded on `child` (a `turn_end` with usage or a `message_end` without error, 01 §2.3): the fault clears
 * with one post, the coordinator's provider-error streak is reset and the ladder starts over. Returns the class that
 * was cleared, or null when no fault was set.
 */
export function clearProjectFault(ctx: InboxContext, child: string): string | null {
  const { db, clock } = ctx;
  const cls = faultClass(db);
  if (cls === null) return null;
  db.prepare("UPDATE project SET fault_class = NULL, coord_provider_error_streak = 0 WHERE id = 1").run();
  writeAudit(db, clock, {
    actor: "projectd",
    action: "fault_clear",
    subject: "project",
    detail: { class: cls, by: child },
  });
  armRepeatRule(db, clock, cls, child);
  postOperator(ctx, { kind: "notice", text: `Pi works again: the ${cls} problem is resolved.` });
  resetProbe(db);
  return cls;
}

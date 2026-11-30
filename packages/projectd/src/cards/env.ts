// What the card core needs (D10, D65, D66): the store, the operation runner and a few live config values. One env
// serves the coordinator's card tools, the operator socket's `decision.answer` and the T18 tick.

import { CONFIG_KEYS, parseDuration } from "@pp/protocol";
import type { Clock } from "../clock/index.ts";
import type { EffectiveConfig } from "../config/load.ts";
import type { IdGen } from "../ids.ts";
import type { DigestLimits } from "../inbox/digest.ts";
import type { InboxContext } from "../inbox/events.ts";
import type { Operations } from "../ops/operations.ts";
import type { Db } from "../store/db.ts";
import type { Txns } from "../store/txn.ts";

export interface CardEnv {
  /** Reads outside transactions (projectd is the single writer); every write goes through `txns`. */
  db: Db;
  txns: Txns;
  clock: Clock;
  ids: IdGen;
  ops: Operations;
  /** Live keys (`channels.ntfy.enabled`, `digest.*`, `limits.<type>.deadline`, …); protocol defaults without one. */
  config?: EffectiveConfig | undefined;
  /** Wakes `replies.pull` long polls after a post. */
  onOutbound?: (() => void) | undefined;
  /** A thread became `ready`: admission may take it now instead of at the next tick. */
  onReady?: (() => void) | undefined;
  /**
   * T24's workspace step inside the cancel transaction (D67: `WorkspaceService.terminal`, snapshot after reap). Unset
   * until the workspace service is wired into projectd.
   */
  onTerminal?: ((db: Db, threadId: string) => void) | undefined;
}

/** The inbox/post context of a transaction body. */
export function inboxCtx(env: CardEnv, db: Db): InboxContext {
  return {
    db,
    clock: env.clock,
    ids: env.ids,
    push: env.config?.boolean("channels.ntfy.enabled") ?? false,
    ...(env.onOutbound === undefined ? {} : { onOutbound: env.onOutbound }),
  };
}

const defaultOf = (key: string): string => String(CONFIG_KEYS[key]?.default);

export function digestLimits(env: CardEnv): DigestLimits {
  const c = env.config;
  return c === undefined
    ? { windowMs: parseDuration(defaultOf("digest.window")), maxHints: Number(defaultOf("digest.max_hints")) }
    : { windowMs: c.durationMs("digest.window"), maxHints: c.number("digest.max_hints") };
}

/** `limits.<type>.deadline × limits.deadline_extension_pct`: one "extend" step (01 §1.6, D66). */
export function extensionMs(env: CardEnv, type: "readonly" | "code"): number {
  const c = env.config;
  const deadline =
    c === undefined ? parseDuration(defaultOf(`limits.${type}.deadline`)) : c.durationMs(`limits.${type}.deadline`);
  const pct =
    c === undefined ? Number(defaultOf("limits.deadline_extension_pct")) : c.number("limits.deadline_extension_pct");
  return Math.round((deadline * pct) / 100);
}

/** `waits.reminders` as offsets from card creation, in ms. */
export function reminderOffsets(env: Pick<CardEnv, "config">): number[] {
  const live = env.config?.get("waits.reminders");
  const def = CONFIG_KEYS["waits.reminders"]?.default;
  const list = Array.isArray(live) ? live : Array.isArray(def) ? def : [];
  return list.map((d) => parseDuration(d));
}

/** `decisions.next_reminder_at` of a card created at `createdAt`; null when no reminder is configured. */
export function firstReminderAt(env: Pick<CardEnv, "config">, createdAt: number): number | null {
  const first = reminderOffsets(env)[0];
  return first === undefined ? null : createdAt + first;
}

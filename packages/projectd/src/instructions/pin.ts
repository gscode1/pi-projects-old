// The pinned `instructions.md` (PRD §3.5, F5, D202-D205). Children are given the PINNED text, not the file: a change
// made on disk by anything (an editor, a thread's shell, a repo hook) is unused until the operator confirms it with
// `pp instructions confirm` (`instructions.confirm`, ancestry-gated).
//
// API for the section render (M7-3), all synchronous:
//   pinnedInstructions(env, path)  observe the file, then return { text, hash, pending_hash } of the PINNED version;
//                                  `text` is what `welcome.sections.project_instructions` carries, `hash` is the
//                                  run stamp's `instructions_hash`, `pending_hash` is non-null while an unconfirmed
//                                  change exists (the section may say so; it never shows the pending text).
//   checkInstructions(env, path)   the observation alone: the tick and `instructions.show` call it.
//   unconfirmedInstructions(db, path?)  the pending hash for `status`, from the store (and the file when given).
//
// Store: `instruction_versions` keeps every version seen (hash, text, seen_at, confirmed_at, confirming command);
// `meta` keys `instructions:pinned` and `instructions:pending` say which hash is in use and which awaits the operator.
// The first version ever seen is pinned without a confirm (trust on first use, the file `pp init` wrote), recorded in
// the audit as `instructions_pinned`. Later hashes are never pinned except by `confirmInstructions`.

import { existsSync, readFileSync } from "node:fs";
import { PpError } from "@pp/protocol";
import { writeAudit } from "../audit/audit.ts";
import { sha256Hex } from "../canonical.ts";
import type { Clock } from "../clock/index.ts";
import { postOperator } from "../inbox/posts.ts";
import type { IdGen } from "../ids.ts";
import type { Db } from "../store/db.ts";
import type { Txns } from "../store/txn.ts";

/** Largest `instructions.md` that can be confirmed: it goes into every child's prompt (03 §1.5). */
export const INSTRUCTIONS_MAX_BYTES = 64 * 1024;

const PINNED = "instructions:pinned";
const PENDING = "instructions:pending";

export interface InstructionsEnv {
  db: Db;
  txns: Txns;
  clock: Clock;
  ids: IdGen;
  /** `channels.ntfy.enabled`: the unconfirmed-change notice also queues a content-free push. */
  push?: boolean | undefined;
  onOutbound?: (() => void) | undefined;
}

export interface PinnedInstructions {
  /** The confirmed text; empty before the first version is pinned. */
  text: string;
  /** Its sha256, or null before the first version is pinned. */
  hash: string | null;
  /** The hash on disk while it differs from `hash` and awaits `confirm`, else null. */
  pending_hash: string | null;
}

export interface InstructionsFile {
  text: string;
  hash: string;
}

/** The file as it is now; a missing file is the empty text (deleting the file is a change like any other). */
export function readInstructionsFile(path: string): InstructionsFile {
  const bytes = existsSync(path) ? readFileSync(path) : Buffer.alloc(0);
  return { text: bytes.toString("utf8"), hash: sha256Hex(bytes) };
}

const metaGet = (db: Db, k: string): string | null =>
  (db.prepare("SELECT v FROM meta WHERE k = ?").get(k) as { v: string } | undefined)?.v ?? null;
const metaSet = (db: Db, k: string, v: string): void => {
  db.prepare("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").run(k, v);
};

const textOf = (db: Db, hash: string | null): string =>
  hash === null
    ? ""
    : ((
        db.prepare("SELECT text FROM instruction_versions WHERE hash = ?").get(hash) as
          { text: string | null } | undefined
      )?.text ?? "");

/** Transaction body of the observation. */
function observe(env: InstructionsEnv, db: Db, file: InstructionsFile): void {
  const now = env.clock.wallMs();
  const pinned = metaGet(db, PINNED);
  const record = (confirmed: boolean): void => {
    db.prepare(
      `INSERT INTO instruction_versions (hash, seen_at, confirmed_at, text) VALUES (?, ?, ?, ?)
       ON CONFLICT (hash) DO NOTHING`,
    ).run(file.hash, now, confirmed ? now : null, file.text);
  };
  if (pinned === null) {
    record(true);
    metaSet(db, PINNED, file.hash);
    writeAudit(db, env.clock, {
      actor: "projectd",
      action: "instructions_pinned",
      subject: file.hash,
      detail: { hash: file.hash, basis: "first_seen" },
    });
    return;
  }
  const pending = metaGet(db, PENDING);
  if (file.hash === pinned) {
    // The file went back to the pinned text: nothing is waiting any more.
    if (pending !== null) db.prepare("DELETE FROM meta WHERE k = ?").run(PENDING);
    return;
  }
  if (pending === file.hash) return;
  record(false);
  metaSet(db, PENDING, file.hash);
  writeAudit(db, env.clock, {
    actor: "projectd",
    action: "instructions_changed",
    subject: file.hash,
    detail: { hash: file.hash, pinned_hash: pinned },
  });
  postOperator(
    {
      db,
      clock: env.clock,
      ids: env.ids,
      push: env.push ?? false,
      ...(env.onOutbound ? { onOutbound: env.onOutbound } : {}),
    },
    {
      kind: "notice",
      text:
        `instructions.md changed (${file.hash.slice(0, 12)}). It is not in use: the last confirmed version stays in ` +
        "effect until you run `pp instructions confirm`. `pp instructions show` prints both.",
    },
  );
}

/** Reads the file and records a change; one transaction, and none when nothing changed. */
export function checkInstructions(env: InstructionsEnv, path: string): InstructionsFile {
  const file = readInstructionsFile(path);
  const pinned = metaGet(env.db, PINNED);
  const pending = metaGet(env.db, PENDING);
  const quiet = pinned === file.hash ? pending === null : pending === file.hash;
  if (!quiet) env.txns.tx("tool_call", (db) => observe(env, db, file));
  return file;
}

export function pinnedInstructions(env: InstructionsEnv, path: string): PinnedInstructions {
  checkInstructions(env, path);
  const hash = metaGet(env.db, PINNED);
  return { text: textOf(env.db, hash), hash, pending_hash: metaGet(env.db, PENDING) };
}

/**
 * The hash of an unconfirmed change, for `status`. With `path` the file is compared too, so `pp status` with projectd
 * down still reports an edit nobody has observed yet.
 */
export function unconfirmedInstructions(db: Db, path?: string): string | null {
  const pinned = metaGet(db, PINNED);
  if (pinned === null) return null;
  if (path !== undefined) {
    const h = readInstructionsFile(path).hash;
    return h === pinned ? null : h;
  }
  return metaGet(db, PENDING);
}

export interface InstructionsView {
  file: InstructionsFile;
  pinned: PinnedInstructions;
  versions: { hash: string; seen_at: number; confirmed_at: number | null }[];
}

/** `instructions.show`: observes first so the answer and `status` agree. */
export function showInstructions(env: InstructionsEnv, path: string): InstructionsView {
  const file = checkInstructions(env, path);
  const hash = metaGet(env.db, PINNED);
  return {
    file,
    pinned: { text: textOf(env.db, hash), hash, pending_hash: metaGet(env.db, PENDING) },
    versions: env.db
      .prepare(
        "SELECT hash, seen_at, confirmed_at FROM instruction_versions ORDER BY seen_at DESC, rowid DESC LIMIT 20",
      )
      .all() as InstructionsView["versions"],
  };
}

/**
 * `instructions.confirm`: pins the version on disk when its hash is `hash` (a unique prefix of 8+ hex digits is
 * enough). A file that changed since the operator looked is `E_CONFLICT`, so a confirm never pins text the operator
 * did not see. The command row and the audit row are written with the pin, in one transaction.
 */
export function confirmInstructions(
  env: InstructionsEnv,
  path: string,
  hash: string,
): { hash: string; confirmed_at: number; changed: boolean } {
  const file = readInstructionsFile(path);
  const want = hash.toLowerCase();
  if (!/^[0-9a-f]{8,64}$/.test(want) || !file.hash.startsWith(want)) {
    throw new PpError(
      "E_CONFLICT",
      `instructions.md is ${file.hash.slice(0, 12)} now, not ${hash}; run pp instructions show and confirm again`,
    );
  }
  if (Buffer.byteLength(file.text) > INSTRUCTIONS_MAX_BYTES) {
    throw new PpError("E_TOO_LARGE", `instructions.md is over ${INSTRUCTIONS_MAX_BYTES} bytes`);
  }
  return env.txns.tx("tool_call", (db) => {
    const now = env.clock.wallMs();
    if (metaGet(db, PINNED) === file.hash) {
      db.prepare("DELETE FROM meta WHERE k = ?").run(PENDING);
      return { hash: file.hash, confirmed_at: now, changed: false };
    }
    const messageId = env.ids();
    db.prepare(
      `INSERT INTO messages (id, dir, channel, author, kind, text, created_at)
       VALUES (?, 'in', 'cli', 'operator', 'command', ?, ?)`,
    ).run(messageId, `pp instructions confirm ${file.hash.slice(0, 12)}`, now);
    db.prepare(
      `INSERT INTO instruction_versions (hash, seen_at, confirmed_at, confirmed_by_message_id, text)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (hash) DO UPDATE SET confirmed_at = excluded.confirmed_at,
         confirmed_by_message_id = excluded.confirmed_by_message_id, text = excluded.text`,
    ).run(file.hash, now, now, messageId, file.text);
    const previous = metaGet(db, PINNED);
    metaSet(db, PINNED, file.hash);
    db.prepare("DELETE FROM meta WHERE k = ?").run(PENDING);
    writeAudit(db, env.clock, {
      actor: "operator",
      origin: "cli",
      action: "instructions_confirmed",
      subject: file.hash,
      detail: { hash: file.hash, previous_hash: previous, message_id: messageId },
    });
    return { hash: file.hash, confirmed_at: now, changed: true };
  });
}

// The client's reply cursor (04 §3, D26). It is written only after the caller has handled a page, and atomically
// (temp file + rename), so a crash at any point re-reads a page at worst and never skips one.

import { mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { CURSOR_PATTERN, type MessageView, type RepliesPullParams } from "@pp/protocol";
import type { OperatorClient } from "./connection.ts";

const CURSOR = new RegExp(CURSOR_PATTERN);

/** The stored cursor, or undefined when there is none (or it is unreadable: the server then starts at the oldest unseen). */
export function readCursor(file: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8").trim();
  } catch {
    return undefined;
  }
  return CURSOR.test(text) ? text : undefined;
}

/** Serialize read/compare/rename across processes. An abandoned lock fails closed rather than risking a rewind. */
export function writeCursor(file: string, cursor: string): void {
  if (!CURSOR.test(cursor)) throw new Error("invalid reply cursor");
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || Date.now() >= deadline) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    const current = readCursor(file);
    // projectd orders the fixed-width, uppercase ULID IDs lexicographically.
    if (current !== undefined && current >= cursor) return;
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, cursor + "\n", { mode: 0o600 });
    renameSync(tmp, file);
  } finally {
    rmdirSync(lock);
  }
}

export interface PullOptions extends Omit<RepliesPullParams, "cursor"> {
  /** Socket-call timeout; defaults to `wait_ms` + 10 s. */
  timeoutMs?: number;
  /** Reject a page before handling or committing it when its owning operation is obsolete. */
  checkCurrent?: () => void;
}

/**
 * One `replies.pull` from the stored cursor. `onItems` runs before the new cursor is stored, so an item is handled
 * at least once and, with a cursor that survives, at most once.
 */
export async function pullFromCursor(
  client: OperatorClient,
  cursorFile: string,
  opts: PullOptions,
  onItems: (items: MessageView[]) => void | Promise<void>,
): Promise<{ items: MessageView[]; unseen: number; cursor: string | null }> {
  const { timeoutMs, checkCurrent, ...rest } = opts;
  const params: RepliesPullParams = { ...rest };
  const cursor = readCursor(cursorFile);
  if (cursor !== undefined) params.cursor = cursor;
  const res = await client.call("replies.pull", params, { timeoutMs: timeoutMs ?? (opts.wait_ms ?? 0) + 10_000 });
  checkCurrent?.();
  if (res.items.length > 0) await onItems(res.items);
  checkCurrent?.();
  if (res.cursor !== null && res.cursor !== cursor) writeCursor(cursorFile, res.cursor);
  return res;
}

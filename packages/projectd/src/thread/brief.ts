// A thread's pinned brief (D300) and a follow-up's parent context (D301). The brief event delivers the brief once, in
// the first prompt; pi compaction can summarise that prompt away and a `--session` respawn starts from the compacted
// history, so projectd also renders the brief into `welcome.sections.brief`, which the package places on every run.
// A follow-up (`thread_start` with `follows`) also gets its parent's brief, last report and state of record, frozen
// at start in the brief event's payload so every run of the follow-up sees the same text.

import type { Db } from "../store/db.ts";
import { threadRecord } from "../requests/record.ts";
import { capUtf8 } from "../webfetch/text.ts";

/** Byte caps per part of the parent context: the brief's own bound, the report summary's (02 `reports`), a line. */
const PARENT_BRIEF_MAX = 8192;
const SUMMARY_MAX = 1024;
const RECORD_MAX = 1024;

export type ParentFacts = {
  thread_id: string;
  title: string;
  brief: string;
  report?: { kind: string; summary: string; next?: string };
  record?: string;
};

/** The brief event's payload: `text` is what the first prompt shows; the rest is for the pinned sections. */
export type BriefPayload = {
  text: string;
  outcomes?: readonly string[];
  parent?: ParentFacts;
};

const capped = (s: string, max: number): string => {
  const c = capUtf8(s, max);
  return c.cut ? `${c.text} [cut]` : c.text;
};

/** The parent's facts at follow-up start (call inside `thread_start`'s transaction, before its worktree is closed). */
export function parentFacts(db: Db, parentId: string): ParentFacts {
  const t = db.prepare("SELECT title, brief FROM threads WHERE id = ?").get(parentId) as
    { title: string; brief: string } | undefined;
  const report = db
    .prepare(
      `SELECT kind, summary, next FROM reports WHERE thread_id = ? AND accepted = 1
       ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .get(parentId) as { kind: string; summary: string; next: string | null } | undefined;
  const record = threadRecord(db, parentId);
  return {
    thread_id: parentId,
    title: t?.title ?? "",
    brief: capped(t?.brief ?? "", PARENT_BRIEF_MAX),
    ...(report === undefined
      ? {}
      : {
          report: {
            kind: report.kind,
            summary: capped(report.summary, SUMMARY_MAX),
            ...(report.next === null ? {} : { next: report.next }),
          },
        }),
    ...(record === undefined ? {} : { record: capped(record, RECORD_MAX) }),
  };
}

export function renderBrief(p: BriefPayload): string {
  const outcomes = p.outcomes ?? [];
  if (outcomes.length === 0) return p.text;
  const items = outcomes.map((o, i) => `${i + 1}. ${o}`).join("\n");
  return `${p.text.trimEnd()}\n\nThe operator's stated outcomes (part of the definition of done):\n${items}`;
}

export function renderParent(p: ParentFacts | undefined): string {
  if (p === undefined) return "";
  const lines = [`This thread follows ${p.thread_id} ("${p.title}").`];
  if (p.record !== undefined) lines.push(`State of record (projectd, from the store): ${p.record}`);
  if (p.report === undefined) lines.push("Last report: none.");
  else {
    lines.push(`Last report (${p.report.kind}):\n${p.report.summary}`);
    if (p.report.next !== undefined) lines.push(`Next: ${p.report.next}`);
  }
  lines.push(`Its brief:\n${p.brief}`);
  return lines.join("\n\n");
}

function parsePayload(raw: string): BriefPayload | undefined {
  try {
    const p = JSON.parse(raw) as Partial<BriefPayload> | null;
    return typeof p?.text === "string" ? (p as BriefPayload) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The texts of `welcome.sections.brief` and `parent_thread` for a thread's spawn: from its first brief event, or the
 * stored brief alone for a thread started before D300.
 */
export function threadBriefSections(db: Db, threadId: string): { brief: string; parentThread: string } {
  const row = db
    .prepare("SELECT payload FROM events WHERE kind = 'brief' AND target = ? ORDER BY created_at, rowid LIMIT 1")
    .get(threadId) as { payload: string } | undefined;
  const payload = row === undefined ? undefined : parsePayload(row.payload);
  if (payload !== undefined) return { brief: renderBrief(payload), parentThread: renderParent(payload.parent) };
  const t = db.prepare("SELECT brief FROM threads WHERE id = ?").get(threadId) as { brief: string } | undefined;
  return { brief: t?.brief ?? "", parentThread: "" };
}

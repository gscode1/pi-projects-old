// The state of record of a thread (D273): one line built from store facts only, appended by projectd to an outcome
// reply (for each thread it names) and carried by the terminal hint. It claims nothing beyond the store: a pull
// request, a check result or anything outside this machine is not here, so the coordinator cites and labels it.

import type { Db } from "../store/db.ts";

interface ThreadFacts {
  id: string;
  type: string;
  state: string;
}
interface WorkspaceFacts {
  kind: string;
  branch: string | null;
  head_sha: string | null;
  snapshot_sha: string | null;
  push_remote: string | null;
  pushed_sha: string | null;
}

const short = (sha: string): string => sha.slice(0, 10);

export function threadRecord(db: Db, threadId: string): string | undefined {
  const t = db.prepare("SELECT id, type, state FROM threads WHERE id = ?").get(threadId) as ThreadFacts | undefined;
  if (t === undefined) return undefined;
  const report = db
    .prepare("SELECT kind FROM reports WHERE thread_id = ? AND accepted = 1 ORDER BY created_at DESC, id DESC LIMIT 1")
    .get(threadId) as { kind: string } | undefined;
  const parts = [`${t.id} (${t.type}) ${t.state}`, `last report: ${report?.kind ?? "none"}`];
  const ws = db
    .prepare("SELECT kind, branch, head_sha, snapshot_sha, push_remote, pushed_sha FROM workspaces WHERE thread_id = ?")
    .get(threadId) as WorkspaceFacts | undefined;
  if (ws !== undefined && ws.kind === "worktree" && ws.branch !== null) {
    const head = ws.snapshot_sha ?? ws.head_sha;
    const where =
      ws.pushed_sha === null
        ? "not seen on the remote"
        : `on ${ws.push_remote ?? "the remote"} at ${short(ws.pushed_sha)} (seen by projectd)`;
    parts.push(`branch ${ws.branch}${head === null ? "" : ` head ${short(head)}`}, ${where}`);
  }
  const files = (
    db
      .prepare(
        "SELECT args FROM operations WHERE actor = ? AND tool = 'files_put' AND status = 'done' ORDER BY created_at",
      )
      .all(threadId) as { args: string }[]
  ).flatMap((r) => {
    try {
      const p = (JSON.parse(r.args) as Record<string, unknown>)["path"];
      return typeof p === "string" ? [p] : [];
    } catch {
      return [];
    }
  });
  parts.push(files.length === 0 ? "no files saved" : `files: ${[...new Set(files)].join(", ")}`);
  return parts.join("; ");
}

/** The footer of an outcome reply: one line per named thread. */
export function recordFooter(db: Db, threadIds: readonly string[]): string {
  const lines = [...new Set(threadIds)].flatMap((id) => {
    const l = threadRecord(db, id);
    return l === undefined ? [] : [`- ${l}`];
  });
  return lines.length === 0 ? "" : `\n\nState of record (projectd, from the store):\n${lines.join("\n")}`;
}

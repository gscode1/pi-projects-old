// Deterministic workspace names (02 §5): they make every provider method idempotent per op id (04 §4), and the
// `workspaces` row of `thread_start` can name its path before the worktree exists (D68).

import { join } from "node:path";

const SLUG_MAX = 30;

/** `[a-z0-9-]`, at most 30 characters, from the thread title; `thread` when nothing is left. */
export function slugOf(title: string): string {
  const slug = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+/u, "")
    .slice(0, SLUG_MAX)
    .replace(/-+$/u, "");
  return slug === "" ? "thread" : slug;
}

/** `$XDG_DATA_HOME/pi-projects/worktrees/<project-id>/`, outside the project tree and the state dir. */
export function worktreesDir(dataRoot: string, projectId: string): string {
  return join(dataRoot, "worktrees", projectId);
}

export interface WorktreeNames {
  slug: string;
  /** `<worktreesDir>/<tid>-<slug>` */
  path: string;
  /** `pp/<tid>-<slug>` */
  branch: string;
}

export function worktreeNames(dir: string, threadId: string, title: string): WorktreeNames {
  const slug = slugOf(title);
  return { slug, path: join(dir, `${threadId}-${slug}`), branch: `pp/${threadId}-${slug}` };
}

/** The snapshot commit's trailer; the `worktree_snapshot` reconciler looks for it (02 §4 step 6). */
export function opTrailer(opId: string): string {
  return `PP-Op: ${opId}`;
}

export function hasOpTrailer(message: string, opId: string): boolean {
  return message.split("\n").some((line) => line.trim() === opTrailer(opId));
}

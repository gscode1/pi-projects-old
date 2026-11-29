// Where a role-tool path lands (04 §1.3 `RelPath`, D103). A thread names files relative to its own
// `files/<thread-id>/`, and reads and writes only there. The coordinator has no files dir: it names any thread's file
// as `t<n>/<path>` and only reads. Every resolved path is checked with `realpath` against the realpath of its thread
// dir, because a `code` thread can plant a symlink there with bash: the path guard is best-effort (D91), this is code.

import { lstatSync, mkdirSync, realpathSync, type Stats } from "node:fs";
import { dirname, join, sep } from "node:path";
import { isRelPath, PpError } from "@pp/protocol";

export type FilesCaller = { role: "coordinator" } | { role: "thread"; threadId: string };

const TID = /^t[0-9]+$/;
/** Temp files of `files_put` (02 §7.1): `.pp-tmp-<op id>` beside the target. Callers cannot name them (D104). */
export const TMP_PREFIX = ".pp-tmp-";

export function isThreadDirName(name: string): boolean {
  return TID.test(name);
}

export interface Located {
  /** The thread whose dir holds the file. */
  threadId: string;
  /** The path inside that dir, `/`-separated. */
  rel: string;
}

/** Splits a caller's path into its thread dir and the path inside it (`E_PATH` for anything else). */
export function locate(caller: FilesCaller, path: string): Located {
  if (!isRelPath(path)) {
    throw new PpError("E_PATH", "path must be relative, NFC, at most 200 chars, with no empty, '.' or '..' segment");
  }
  const segs = path.split("/");
  if (segs.some((s) => s.startsWith(TMP_PREFIX))) {
    throw new PpError("E_PATH", `names starting with ${TMP_PREFIX} are reserved`);
  }
  if (caller.role === "thread") return { threadId: caller.threadId, rel: path };
  const [head, ...rest] = segs;
  if (head === undefined || !TID.test(head) || rest.length === 0) {
    throw new PpError("E_PATH", "the coordinator names a file as t<n>/<path> (see files_list)");
  }
  return { threadId: head, rel: rest.join("/") };
}

/** The path the caller sees for `rel` in `threadId`'s dir: own-relative for a thread, `t<n>/…` for the coordinator. */
export function callerPath(caller: FilesCaller, threadId: string, rel: string): string {
  return caller.role === "thread" ? rel : `${threadId}/${rel}`;
}

/** `realpath`, or undefined when the path (or a component of it) does not exist. */
export function realOrUndefined(p: string): string | undefined {
  try {
    return realpathSync(p);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw err;
  }
}

export function isWithin(root: string, p: string): boolean {
  return p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * The realpath of `files/<threadId>/` for a read: undefined if it does not exist, `E_PATH` if it resolves outside
 * `files/`.
 */
export function readableThreadDir(filesDir: string, threadId: string): string | undefined {
  const real = realOrUndefined(join(filesDir, threadId));
  if (real === undefined) return undefined;
  const realFiles = realpathSync(filesDir);
  if (!isWithin(realFiles, real) || real === realFiles) {
    throw new PpError("E_PATH", `files/${threadId} resolves outside the files dir`);
  }
  return real;
}

/**
 * The realpath of `files/<threadId>/` for a write, created (0700) if missing; `E_PATH` if it resolves outside
 * `files/` (a planted symlink).
 */
export function writableThreadDir(filesDir: string, threadId: string): string {
  const dir = join(filesDir, threadId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const realFiles = realpathSync(filesDir);
  const real = realpathSync(dir);
  if (!isWithin(realFiles, real) || real === realFiles) {
    throw new PpError("E_PATH", `files/${threadId} resolves outside the files dir`);
  }
  return real;
}

/**
 * Creates the parent dirs of `rel` inside `realBase` and returns the target's absolute path. The deepest existing
 * ancestor is resolved first, so `mkdir -p` never follows a symlink out of the thread dir.
 */
export function prepareWriteTarget(realBase: string, rel: string): string {
  const parentRel = dirname(rel);
  const parent = parentRel === "." ? realBase : join(realBase, parentRel);
  let probe = parent;
  let real = realOrUndefined(probe);
  while (real === undefined) {
    const up = dirname(probe);
    if (up === probe) break;
    probe = up;
    real = realOrUndefined(probe);
  }
  if (real === undefined || !isWithin(realBase, real)) throw new PpError("E_PATH", `${rel} resolves outside your dir`);
  if (!lstatSync(real).isDirectory()) throw new PpError("E_PATH", `${rel}: a parent is not a directory`);
  try {
    mkdirSync(parent, { recursive: true, mode: 0o700 });
  } catch (err) {
    // A dangling symlink or a file where a dir must go.
    throw new PpError("E_PATH", `${rel}: cannot create its parent dir (${(err as NodeJS.ErrnoException).code})`);
  }
  const realParent = realpathSync(parent);
  if (!isWithin(realBase, realParent)) throw new PpError("E_PATH", `${rel} resolves outside your dir`);
  const target = join(realParent, rel.slice(rel.lastIndexOf("/") + 1));
  const st = lstatOrUndefined(target);
  if (st?.isDirectory() === true) throw new PpError("E_PATH", `${rel} is a directory`);
  return target;
}

export function lstatOrUndefined(p: string): Stats | undefined {
  try {
    return lstatSync(p);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw err;
  }
}

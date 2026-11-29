// Project files (02 §5, §7.1; 04 §1.2-§1.3; PRD F6; D103, D104): `files/<thread-id>/` is written only through a
// thread's `files_put` and read through `files_list`/`files_read`. Children never touch the dir themselves (03): the
// agent channel is the only way in, so every rule here is code. `files_put` is an external operation: Txn 1 names the
// temp file and the final file in its intent, the effect writes, fsyncs and renames, Txn 2 records `done`; the
// startup reconciler (`reconcileFilesPuts`) settles a row a crash left `pending` from those artefacts alone.

import { createHash } from "node:crypto";
import {
  closeSync,
  fstatSync,
  fsyncSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { escapeFenceBody, FENCE_LABELS, PpError, type ToolArgs } from "@pp/protocol";
import { writeAudit } from "../audit/audit.ts";
import { sha256Hex } from "../canonical.ts";
import type { Clock } from "../clock/index.ts";
import type { OpCall, Operations } from "../ops/operations.ts";
import {
  callerPath,
  type FilesCaller,
  isThreadDirName,
  isWithin,
  locate,
  lstatOrUndefined,
  prepareWriteTarget,
  readableThreadDir,
  realOrUndefined,
  TMP_PREFIX,
  writableThreadDir,
} from "./paths.ts";

/** 04 §1.3: `files_list` returns at most 500 entries. */
export const FILES_LIST_MAX = 500;
/** 04 §1.3: `files_read.max_bytes` default. */
export const FILES_READ_DEFAULT_BYTES = 65_536;
/** One `files_put` writes at most 512 KiB of decoded bytes (`E_TOO_LARGE`, D104); the schema bounds characters. */
export const FILES_PUT_MAX_BYTES = 524_288;

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
// ignoreBOM keeps a BOM in the text, so its byte length is what was consumed.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface FileEntry {
  path: string;
  size: number;
  sha256: string;
  mtime: number;
}

export interface FilesPutIntent {
  /** The caller's path, returned in the result. */
  path: string;
  /** Final and temp file, relative to `files/` (deterministic: the temp name carries the op id). */
  file: string;
  tmp: string;
  sha256: string;
  size: number;
}

export interface FilesPutResult {
  path: string;
  size: number;
  sha256: string;
}

/** The dispatch a thread's `files_put` runs in: its operation scope and fencing stamp (02 §2). */
export interface FilesRun {
  scope: string;
  dispatchId: string;
  runGen: number;
}

export interface ProjectFilesDeps {
  /** `StatePaths.files`. */
  filesDir: string;
  clock: Clock;
  ops: Operations;
  /** `files.quota_bytes`, read per call (a live key). */
  quotaBytes: () => number;
}

/** `<file-content thread=… path=…>`: the provenance fence of every `files_read` result (PRD F6, D103). */
export function fenceFileContent(threadId: string, path: string, body: string): string {
  const attr = (v: string) =>
    v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return (
    `<file-content thread="${attr(threadId)}" path="${attr(path)}">\n${FENCE_LABELS["file-content"]}\n\n` +
    `${escapeFenceBody("file-content", body)}\n</file-content>`
  );
}

export class ProjectFiles {
  private readonly d: ProjectFilesDeps;
  /** sha256 by absolute path, valid while size and mtime match: `files_list` would otherwise hash every file. */
  private readonly hashes = new Map<string, { size: number; mtimeMs: number; sha256: string }>();

  constructor(d: ProjectFilesDeps) {
    this.d = d;
  }

  /** `files_list`: a thread lists its own dir; the coordinator one thread's dir, or all of them. */
  list(caller: FilesCaller, args: ToolArgs<"files_list">): { files: FileEntry[]; truncated: boolean } {
    let threads: string[];
    if (caller.role === "thread") {
      if (args.thread_id !== undefined && args.thread_id !== caller.threadId) {
        throw new PpError("E_PATH", "a thread reads only its own files");
      }
      threads = [caller.threadId];
    } else if (args.thread_id !== undefined) {
      threads = [args.thread_id];
    } else {
      threads = this.threadDirs();
    }
    const found: { path: string; abs: string; size: number; mtimeMs: number }[] = [];
    for (const tid of threads) {
      let base: string | undefined;
      try {
        base = readableThreadDir(this.d.filesDir, tid);
      } catch (err) {
        // Listing every thread skips a planted dir; naming it is the caller's error.
        if (threads.length === 1) throw err;
        continue;
      }
      if (base === undefined) continue;
      for (const f of walk(base)) {
        const path = callerPath(caller, tid, f.rel);
        if (args.prefix === undefined || path.startsWith(args.prefix)) found.push({ ...f, path });
      }
    }
    found.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const files = found.slice(0, FILES_LIST_MAX).map((f) => ({
      path: f.path,
      size: f.size,
      sha256: this.hashOf(f.abs, f.size, f.mtimeMs),
      mtime: Math.floor(f.mtimeMs),
    }));
    return { files, truncated: found.length > FILES_LIST_MAX };
  }

  /**
   * `files_read`: up to `max_bytes` from byte `offset`, inside the provenance fence. A slice that is valid UTF-8
   * without NUL (a character cut at the end is left for the next read) is `utf8`, anything else `base64`;
   * `next_offset` says where the next read starts (D103).
   */
  read(
    caller: FilesCaller,
    args: ToolArgs<"files_read">,
  ): { path: string; content: string; encoding: "utf8" | "base64"; eof: boolean; size: number; next_offset?: number } {
    const { threadId, rel } = locate(caller, args.path);
    const base = readableThreadDir(this.d.filesDir, threadId);
    if (base === undefined) throw new PpError("E_NOT_FOUND", `no file ${args.path}`);
    const real = realOrUndefined(join(base, rel));
    if (real === undefined) throw new PpError("E_NOT_FOUND", `no file ${args.path}`);
    if (!isWithin(base, real) || real === base) throw new PpError("E_PATH", `${args.path} resolves outside its dir`);
    const fd = openSync(real, "r");
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new PpError("E_NOT_FOUND", `${args.path} is not a file`);
      const offset = args.offset ?? 0;
      if (offset > st.size) {
        throw new PpError("E_TOO_LARGE", `offset ${offset} is past the end of ${args.path} (${st.size} bytes)`);
      }
      const want = Math.min(args.max_bytes ?? FILES_READ_DEFAULT_BYTES, st.size - offset);
      const buf = Buffer.alloc(want);
      let got = 0;
      while (got < want) {
        const n = readSync(fd, buf, got, want - got, offset + got);
        if (n === 0) break;
        got += n;
      }
      const slice = buf.subarray(0, got);
      const atEnd = offset + got >= st.size;
      const text = utf8Prefix(slice, atEnd);
      const encoding = text === undefined ? "base64" : "utf8";
      const consumed = text === undefined ? got : Buffer.byteLength(text, "utf8");
      const body = text ?? slice.toString("base64");
      const eof = offset + consumed >= st.size;
      return {
        path: args.path,
        content: fenceFileContent(threadId, callerPath(caller, threadId, rel), body),
        encoding,
        eof,
        size: st.size,
        ...(eof ? {} : { next_offset: offset + consumed }),
      };
    } finally {
      closeSync(fd);
    }
  }

  /** `files_put` (02 §7.1, D104): a thread writes into its own dir only. */
  async put(
    threadId: string,
    args: ToolArgs<"files_put">,
    run: FilesRun,
  ): Promise<FilesPutResult & { replayed: boolean }> {
    const { rel } = locate({ role: "thread", threadId }, args.path);
    if (args.encoding === "base64" && !BASE64.test(args.content)) {
      throw new PpError("E_SCHEMA", "content is not valid base64");
    }
    const bytes = Buffer.from(args.content, args.encoding === "base64" ? "base64" : "utf8");
    if (bytes.length > FILES_PUT_MAX_BYTES) {
      throw new PpError(
        "E_TOO_LARGE",
        `content is ${bytes.length} bytes; files_put takes at most ${FILES_PUT_MAX_BYTES}`,
      );
    }
    const base = writableThreadDir(this.d.filesDir, threadId);
    const target = prepareWriteTarget(base, rel);
    const sha256 = sha256Hex(bytes);
    const existing = lstatOrUndefined(target);
    const replaced = existing?.isFile() === true ? existing.size : 0;
    const used = dirBytes(base);
    const quota = this.d.quotaBytes();
    if (used - replaced + bytes.length > quota) {
      throw new PpError("E_CAP", `files.quota_bytes (${quota}) would be exceeded: ${used} bytes used`, {
        quota_bytes: quota,
        used_bytes: used,
        size: bytes.length,
      });
    }
    const fileRel = `${threadId}/${rel}`;
    const dirRel = dirname(fileRel);
    const call: OpCall = {
      scope: run.scope,
      tool: "files_put",
      args,
      actor: threadId,
      dispatchId: run.dispatchId,
      runGen: run.runGen,
    };
    const out = await this.d.ops.runExternal("files_put", call, {
      intent: (opId): FilesPutIntent => ({
        path: args.path,
        file: fileRel,
        tmp: `${dirRel}/${TMP_PREFIX}${opId}`,
        sha256,
        size: bytes.length,
      }),
      effect: (intent) => {
        try {
          writeDurably(join(this.d.filesDir, intent.tmp), bytes);
          renameSync(join(this.d.filesDir, intent.tmp), join(this.d.filesDir, intent.file));
          fsyncDir(join(this.d.filesDir, dirRel));
        } catch (err) {
          removeQuietly(join(this.d.filesDir, intent.tmp));
          const code = (err as NodeJS.ErrnoException).code ?? "EIO";
          throw new PpError("E_INTERNAL", `files_put could not write ${args.path} (${code}); retry later`, { code });
        }
        return Promise.resolve();
      },
      complete: (db, _effect, intent, opId): FilesPutResult => {
        writeAudit(db, this.d.clock, {
          actor: threadId,
          action: "files_put",
          subject: intent.file,
          opId,
          runGen: run.runGen,
          detail: { size: intent.size, sha256: intent.sha256 },
        });
        return { path: intent.path, size: intent.size, sha256: intent.sha256 };
      },
    });
    return { ...out.result, replayed: out.replayed };
  }

  private threadDirs(): string[] {
    const names = readdirSafe(this.d.filesDir).filter(isThreadDirName);
    return names.sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  }

  private hashOf(abs: string, size: number, mtimeMs: number): string {
    const hit = this.hashes.get(abs);
    if (hit !== undefined && hit.size === size && hit.mtimeMs === mtimeMs) return hit.sha256;
    const sha256 = fileSha256(abs);
    this.hashes.set(abs, { size, mtimeMs, sha256 });
    return sha256;
  }
}

/**
 * The longest prefix of `slice` that is UTF-8 text, or undefined for binary. Away from EOF up to three trailing bytes
 * of a character the slice cut are left for the next read.
 */
function utf8Prefix(slice: Buffer, atEnd: boolean): string | undefined {
  if (slice.includes(0)) return undefined;
  const cuts = atEnd ? [0] : [0, 1, 2, 3];
  for (const cut of cuts) {
    if (cut > 0 && cut >= slice.length) break;
    try {
      const text = utf8.decode(slice.subarray(0, slice.length - cut));
      return text;
    } catch {
      // try a shorter prefix
    }
  }
  return undefined;
}

/** Regular files under `base`, recursively, without following symlinks and without temp files. */
function walk(base: string, sub = ""): { rel: string; abs: string; size: number; mtimeMs: number }[] {
  const out: { rel: string; abs: string; size: number; mtimeMs: number }[] = [];
  const dir = sub === "" ? base : join(base, sub);
  for (const name of readdirSafe(dir)) {
    if (name.startsWith(TMP_PREFIX)) continue;
    const rel = sub === "" ? name : `${sub}/${name}`;
    const abs = join(base, rel);
    const st = lstatOrUndefined(abs);
    if (st === undefined) continue;
    if (st.isDirectory()) out.push(...walk(base, rel));
    else if (st.isFile()) out.push({ rel, abs, size: st.size, mtimeMs: st.mtimeMs });
  }
  return out;
}

/** Bytes the quota counts: every regular file in the thread dir, temp files excluded (D104). */
export function dirBytes(base: string): number {
  return walk(base).reduce((n, f) => n + f.size, 0);
}

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw err;
  }
}

export function fileSha256(abs: string): string {
  const fd = openSync(abs, "r");
  try {
    const hash = createHash("sha256");
    const buf = Buffer.alloc(1 << 16);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      hash.update(buf.subarray(0, n));
    }
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

function writeDurably(abs: string, bytes: Buffer): void {
  const fd = openSync(abs, "w", 0o600);
  try {
    let off = 0;
    while (off < bytes.length) off += writeSync(fd, bytes, off, bytes.length - off);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function fsyncDir(dir: string): void {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function removeQuietly(abs: string): void {
  try {
    unlinkSync(abs);
  } catch {
    // already gone
  }
}

// Creating the operator socket safely (03 §3.3). Node cannot read a peer's uid (F13, P23), so the uid guarantee is
// the 0700 directory owned by projectd's uid: search permission on it is what keeps other users out (S15d). Every
// check here is fatal at startup; projectd never serves a socket it could not verify.

import { chmodSync, lstatSync, mkdirSync, type Stats, unlinkSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";

export class OpSockSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpSockSetupError";
  }
}

const DIR_MODE = 0o700;
const SOCK_MODE = 0o600;

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

function uid(): number {
  if (process.getuid === undefined) throw new OpSockSetupError("no process uid on this platform");
  return process.getuid();
}

/** Dir owned by our uid, a real directory (not a symlink), mode exactly 0700. */
export function verifyOwnedDir(path: string): void {
  const st = lstatOrUndefined(path);
  if (st === undefined) throw new OpSockSetupError(`${path} does not exist`);
  if (st.isSymbolicLink()) throw new OpSockSetupError(`${path} is a symlink`);
  if (!st.isDirectory()) throw new OpSockSetupError(`${path} is not a directory`);
  if (st.uid !== uid()) throw new OpSockSetupError(`${path} is owned by uid ${st.uid}, not ${uid()}`);
  const mode = st.mode & 0o777;
  if (mode !== DIR_MODE) throw new OpSockSetupError(`${path} has mode ${mode.toString(8)}, expected 700`);
}

export function verifySocketFile(path: string): void {
  const st = lstatOrUndefined(path);
  if (st === undefined) throw new OpSockSetupError(`${path} does not exist after listen`);
  if (st.isSymbolicLink() || !st.isSocket()) throw new OpSockSetupError(`${path} is not a socket`);
  if (st.uid !== uid()) throw new OpSockSetupError(`${path} is owned by uid ${st.uid}, not ${uid()}`);
  const mode = st.mode & 0o777;
  if (mode !== SOCK_MODE) throw new OpSockSetupError(`${path} has mode ${mode.toString(8)}, expected 600`);
}

/**
 * Creates the dirs projectd owns (outermost first; an existing one keeps its mode and must already be 0700) and
 * verifies each. `ownedDirs` always holds the socket's own dir.
 */
export function ensureSocketDirs(ownedDirs: readonly string[]): void {
  for (const dir of ownedDirs) {
    if (lstatOrUndefined(dir) === undefined) mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    verifyOwnedDir(dir);
  }
}

/**
 * The dirs projectd owns for `socketPath`: the socket's dir, plus its parent when the path is the default one
 * (`pi-projects/` or `pp-<uid>/`, 02 §6.1). An explicit `--socket` owns only its own dir.
 */
export function ownedDirsFor(socketPath: string, isDefaultPath: boolean): string[] {
  const dir = dirname(socketPath);
  return isDefaultPath ? [dirname(dir), dir] : [dir];
}

/** True when something accepts connections on `path` (a live server), false on ECONNREFUSED (a stale file). */
function inUse(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect(path);
    s.once("connect", () => {
      s.destroy();
      resolve(true);
    });
    s.once("error", (e: NodeJS.ErrnoException) => resolve(e.code !== "ECONNREFUSED" && e.code !== "ENOENT"));
  });
}

/**
 * Listens on `socketPath` with umask 0177, then verifies dir and socket. A leftover socket file from a crashed
 * projectd is removed; a socket some live process still serves (another projectd with the same project id) or any
 * other file at the path is fatal.
 */
export async function listenOperatorSocket(
  socketPath: string,
  ownedDirs: readonly string[],
  onConnection: (socket: Socket) => void,
): Promise<Server> {
  ensureSocketDirs(ownedDirs);
  const old = lstatOrUndefined(socketPath);
  if (old !== undefined) {
    if (!old.isSocket() || old.isSymbolicLink() || old.uid !== uid()) {
      throw new OpSockSetupError(`${socketPath} exists and is not our stale socket`);
    }
    if (await inUse(socketPath)) throw new OpSockSetupError(`${socketPath} is served by another process`);
    unlinkSync(socketPath);
  }
  const server = createServer(onConnection);
  const prevUmask = process.umask(0o177);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (e) {
    throw new OpSockSetupError(`listen ${socketPath}: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    process.umask(prevUmask);
  }
  try {
    // The umask already gives 0600; chmod is belt and braces for platforms that ignore it on bind.
    chmodSync(socketPath, SOCK_MODE);
    for (const dir of ownedDirs) verifyOwnedDir(dir);
    verifySocketFile(socketPath);
  } catch (e) {
    server.close();
    throw e;
  }
  return server;
}

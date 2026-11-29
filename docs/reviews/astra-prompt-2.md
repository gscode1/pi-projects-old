Verify the riskiest low-level assumptions in the pi-projects design against real code: pi v1.7.0 (badlogic/pi-mono), Node 22+/libuv, SQLite. Read `design/00-decisions.md`, then `design/03-process-security.md` §1–4 and `design/02-store.md` §6. Don't review style. For each claim answer TRUE, FALSE or DEPENDS, with file:line or doc evidence and one sentence on the consequence:

1. `spawn(..., {stdio: [..., 'pipe']})` makes fd 3 in the child a Unix socketpair (not a pipe) on Linux and macOS, usable as a duplex stream from `new net.Socket({fd: 3})`.
2. Processes that pi spawns (bash tool, MCP stdio servers, other extension spawns) do not inherit the child's fd 3, because libuv sets CLOEXEC or only passes the listed stdio.
3. A pi extension can replace the built-in bash tool so that every model bash call goes through it: `createBashToolDefinition`, `spawnHook`, `operations`. Can anything still run a shell that bypasses the override?
4. Holding a shell until a pgid is acknowledged over a gate pipe works even though pi spawns bash `detached: true`. Can the shell's pgid change after we record it?
5. With a per-child `--agent-dir` whose `auth.json` is a symlink to `~/.pi/agent/auth.json`, OAuth refresh from several concurrent pi processes is safe: pi locks the resolved file, and the symlink survives an atomic-rename write.
6. Cancelling via `session_before_compact` stops automatic compaction for that session only, without touching the global `settings.json`.
7. A SQLite `fcntl` lock on `projectd.lock`, held by an open connection, is released when the process gets kill -9, and isn't lost if another connection in the same process closes the file (POSIX lock semantics).
8. Pi emits `session_shutdown` to extensions on SIGTERM, and stops tool execution before it exits.

Output: a numbered list matching the claims, then any other low-level assumption in those sections you believe is wrong. At most 15 items, no preamble.

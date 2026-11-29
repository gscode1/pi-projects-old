// Stand-in for pi under LocalChildHost (no pi, no model): echoes rpc lines, and on fd 3 reports its pid, env and the
// shell groups it started, like the package's `shell_start`. Flags:
//   --ignore-term            the leader ignores SIGTERM (pi stuck in an uncooperative tool)
//   --shells <n>             start n detached shell groups (own pgid and sid, like the bash override)
//   --shell-mode <m>         fg: `sleep` in the foreground; trap: the group ignores SIGTERM (reported only once the
//                            trap is set); leaderless: the shell exits and leaves `sleep &` behind; setsid: a `setsid`
//                            escapee leaves the group
//   --escapee-file <path>    setsid mode: the escapee's pid is written there
import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args[i + 1];
};

if (args.includes("--ignore-term")) process.on("SIGTERM", () => {});

const escapeeFile = flag("--escapee-file") ?? "/dev/null";
const scripts = {
  fg: "exec sleep 1000",
  // Closing stdout after `trap` tells the fixture the group ignores TERM: a shell that had not yet run `trap` when
  // killTree's TERM arrived would die on it, and D38 then rightly sends it no KILL (#48).
  trap: "trap '' TERM; exec >/dev/null; sleep 1000; :",
  leaderless: "sleep 1000 & exit 0",
  // A background job is no group leader, so `setsid` calls setsid(2) itself and execs: `$!` is the escapee's pid.
  setsid: `setsid sleep 1000 & echo $! > '${escapeeFile}'; sleep 1000; :`,
};
const mode = flag("--shell-mode") ?? "fg";
const script = scripts[mode];

const shells = [];
const ready = [];
for (let i = 0; i < Number(flag("--shells") ?? 0); i++) {
  const signalsReady = mode === "trap";
  const c = spawn("/bin/sh", ["-c", script], {
    detached: true,
    stdio: ["ignore", signalsReady ? "pipe" : "ignore", "ignore"],
  });
  c.unref();
  if (signalsReady) {
    c.stdout.resume();
    ready.push(once(c.stdout, "end"));
  }
  shells.push(c.pid);
}
await Promise.all(ready);

const agent = new net.Socket({ fd: 3, readable: true, writable: true });
agent.on("error", () => process.exit(1));
// EOF on the agent stream: projectd is gone, so the child goes too (03 §2.1 step 4).
agent.on("end", () => process.exit(1));
agent.write(`${JSON.stringify({ type: "hello", pid: process.pid, shells, env: process.env })}\n`);

process.stdin.on("data", (d) => process.stdout.write(d));
setInterval(() => {}, 1 << 30);

// Runs a real pi (RPC, offline, no model) with the gate-test extension, from inside a thread's bash: argv =
// [pi cli, extension bundle, agent dir, done file]. It sends `/pp hello`, waits until the extension has logged its
// failed send and its failed poll (or 20 s), then stops pi and writes the done file.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const [cli, ext, agentDir, done] = process.argv.slice(2);
const log = process.env.GATE_LOG;
const pi = spawn(
  process.execPath,
  [cli, "--mode", "rpc", "--agent-dir", agentDir, "-ne", "-e", ext, "--pp-chat", "--no-session", "--offline"],
  { stdio: ["pipe", "ignore", "ignore"] },
);
pi.stdin.write(JSON.stringify({ id: "1", type: "prompt", message: "/pp hello" }) + "\n");
const text = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
const end = Date.now() + 20_000;
while (Date.now() < end && !(/not sent: E_ANCESTRY/.test(text()) && /replies: E_ANCESTRY/.test(text()))) {
  await new Promise((r) => setTimeout(r, 50));
}
pi.kill("SIGKILL");
writeFileSync(done, "done\n");

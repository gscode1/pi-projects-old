// An honest `pp/client` user for the ancestry tests (03 §3.3): connects with its own pid, then calls an ungated
// (`status`) and the gated (`replies.pull`, `message.send`, `memory.set`) methods. Prints one JSON line with the outcome of each step, and writes it
// to argv[3] when given. Bundled by the test (esbuild) and run by node from wherever the test needs a process.

import { writeFileSync } from "node:fs";
import { PpError } from "@pp/protocol";
import { OperatorClient } from "@pp/cli/client";

type Step = "ok" | string;
const outcome = (e: unknown): Step => (e instanceof PpError ? e.code : `throw:${String(e)}`);

const [socketPath, outFile] = process.argv.slice(2);
const result: { pid: number; hello?: Step; status?: Step; pull?: Step; send?: Step; memory?: Step } = {
  pid: process.pid,
};
try {
  const c = await OperatorClient.connect({ socketPath: socketPath ?? "", client: "pp/probe", timeoutMs: 10_000 });
  result.hello = "ok";
  try {
    await c.call("status", {});
    result.status = "ok";
  } catch (e) {
    result.status = outcome(e);
  }
  try {
    await c.call("replies.pull", { mark_seen: true });
    result.pull = "ok";
  } catch (e) {
    result.pull = outcome(e);
  }
  try {
    await c.call("message.send", { text: "from the probe", client_msg_id: `probe-${process.pid}` });
    result.send = "ok";
  } catch (e) {
    result.send = outcome(e);
  }
  try {
    await c.call("memory.set", { key: "policy/probe", value: "from the probe", expected_revision: 0 });
    result.memory = "ok";
  } catch (e) {
    result.memory = outcome(e);
  }
  c.close();
} catch (e) {
  result.hello = outcome(e);
}
const line = JSON.stringify(result);
if (outFile !== undefined) writeFileSync(outFile, line + "\n");
process.stdout.write(line + "\n");

// S15b (D5): inside the bash override's shell no socket is at fd 3 (the gate replaced the inherited agent socket and
// the gate prefix closed it before the command ran). Linux: /proc/$$/fd; macOS: lsof.
import { type Probe, result } from "../lib/result.ts";
import type { Rec } from "../lib/rpc.ts";
import { dispose, ready, spawnPi } from "../lib/spawn.ts";

// The listing runs in a child of the shell: no command substitution (it would open a pipe in the shell itself), and a
// trailing `; true` so bash cannot exec the lister in place of the shell (then $$ would be the lister).
const CMD = process.platform === "linux" ? "ls -l /proc/$$/fd; true" : "lsof -a -p $$ -d 0-63 -F ft; true";

/** fd -> type/target of the shell, from the listing. */
function fds(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (process.platform === "linux") {
    for (const m of text.matchAll(/\s(\d+) -> (.*)$/gm)) out[m[1]!] = m[2]!;
  } else {
    let cur = "";
    for (const line of text.split("\n")) {
      if (line.startsWith("f")) cur = line.slice(1);
      else if (line.startsWith("t") && cur) out[cur] = line.slice(1);
    }
  }
  return out;
}

export const s15b: Probe = {
  id: "S15b",
  title: "no socket at fd 3 in the override's shell",
  async run() {
    let passes = 0;
    const outputs: string[] = [];
    const notes: string[] = [];
    for (let i = 0; i < 10; i++) {
      const pc = spawnPi({
        role: "code",
        script: { steps: [{ tools: [{ name: "bash", args: { command: CMD }, id: "b" }] }, { text: "x" }] },
      });
      try {
        await ready(pc);
        await pc.rpc.call({ type: "prompt", message: "go" });
        const end = await pc.rpc.waitType("tool_execution_end", 15_000);
        const text = ((end.result as Rec).content as { text: string }[])[0]?.text ?? "";
        const f = fds(text);
        outputs.push(JSON.stringify(f));
        if (Object.keys(f).length > 0 && f["3"] === undefined) passes++;
        else notes.push(`run ${i}: ${text}`);
      } catch (e) {
        notes.push(`run ${i}: ${String(e)}`);
      } finally {
        await dispose(pc);
      }
    }
    return result(
      "S15b",
      "fd 3 is not open in the shell when the command runs (the agent socket was replaced by the gate, which was closed), 10/10",
      10,
      passes,
      { command: CMD, shell_fds_sample: outputs[0] },
      notes,
    );
  },
};

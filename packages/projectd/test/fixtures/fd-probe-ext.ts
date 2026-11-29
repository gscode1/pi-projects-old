// S15c test extension (loaded with `-e` after the pi package; ADR 0001 stage B): from `session_start`, when the
// package holds the agent stream on fd 3 as a `net.Socket`, start processes the ways pi and extensions do and record
// which fds 3-9 each one inherited. Writes `fd-probe.json` to the agent dir (a test-only fixture, not the package).

import { spawn } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";

// Prints "open=<fds>;sock=<fds>" for fds 3-9 of the shell that runs it (a subshell inherits the fds).
const PROBE = `#!/bin/sh
open=""; sock=""
for fd in 3 4 5 6 7 8 9; do
  if (eval ": >&$fd") 2>/dev/null; then
    open="$open$fd,"
    if [ -S "/dev/fd/$fd" ]; then sock="$sock$fd,"; fi
  fi
done
echo "open=$open;sock=$sock"
`;

function runSpawn(cmd: string, args: string[], stdio: ("ignore" | "pipe" | number)[]): Promise<string> {
  return new Promise((resolve) => {
    const c = spawn(cmd, args, { stdio });
    let out = "";
    c.stdout?.on("data", (d: Buffer) => (out += d.toString("utf8")));
    c.on("close", () => resolve(out.trim()));
    c.on("error", (e) => resolve(`error: ${e.message}`));
  });
}

export default function fdProbe(pi: ExtensionAPI): void {
  pi.on("session_start", async () => {
    const dir = getAgentDir();
    const probe = join(dir, "fd-probe.sh");
    writeFileSync(probe, PROBE);
    chmodSync(probe, 0o755);
    const viaExec = await pi.exec("/bin/sh", [probe]);
    const viaGit = await pi.exec("git", ["-c", `alias.fdprobe=!/bin/sh ${probe}`, "fdprobe"]);
    const result = {
      pi_exec: viaExec.stdout.trim(),
      git_via_pi_exec: viaGit.code === 0 ? viaGit.stdout.trim() : `error: ${viaGit.stderr.trim()}`,
      child_process_spawn: await runSpawn("/bin/sh", [probe], ["ignore", "pipe", "pipe"]),
      // Positive control: an explicit stdio mapping does forward fd 3 (the residual of 03 §3.1).
      explicit_fd3: await runSpawn("/bin/sh", [probe], ["ignore", "pipe", "pipe", 3]),
    };
    writeFileSync(join(dir, "fd-probe.json"), JSON.stringify(result));
  });
}

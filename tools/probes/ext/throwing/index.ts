// S5: an extension that throws. Mode from <agentDir>/throw-mode: "factory" (load fails), "before_agent_start"
// (throws when a prompt starts), "input" (throws in the input handler).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";

export default function throwing(pi: ExtensionAPI) {
  const p = join(getAgentDir(), "throw-mode");
  const mode = existsSync(p) ? readFileSync(p, "utf8").trim() : "factory";
  if (mode === "factory") throw new Error("pp probe: extension factory failed");
  if (mode === "before_agent_start")
    pi.on("before_agent_start", () => {
      throw new Error("pp probe: before_agent_start failed");
    });
  if (mode === "input")
    pi.on("input", () => {
      throw new Error("pp probe: input handler failed");
    });
}

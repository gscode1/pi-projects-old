// Test fixture, loaded with `-e` next to pp-faux: a stand-in for the pi package's `report` terminal tool and its
// nudge (01 §4) until the real package lands (M3), so the S1 scripts that end with `report` replay as in the spike.
// It is not the package: no agent channel, no gate, no batch rule.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function standIn(pi: ExtensionAPI): void {
  // The nudge is opt-in per child (a marker file), as `welcome.probe.nudge` was in the spike.
  const nudge = existsSync(join(getAgentDir(), "stand-in-nudge"));
  let reported = false;
  let nudged = false;
  pi.on("input", () => {
    reported = false;
    nudged = false;
    return { action: "continue" as const };
  });
  pi.registerTool({
    name: "report",
    label: "report",
    description: "End the run with a report (test stand-in).",
    parameters: Type.Object({ kind: Type.String(), summary: Type.String() }),
    async execute() {
      reported = true;
      return { content: [{ type: "text" as const, text: "{}" }], details: {}, terminate: true };
    },
  });
  pi.on("agent_before_settle", (event) => {
    if (reported || nudged || !nudge) return undefined;
    nudged = true;
    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message" as const,
          customType: "pp-nudge",
          content: "End the run with report(...).",
          display: false,
        },
      ],
      continue: true,
    };
  });
}

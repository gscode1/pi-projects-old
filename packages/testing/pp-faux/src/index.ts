// Test-only pi extension, loaded with `-e` by test builds only (D53, D78).
//
// Registers the `pp-faux` provider through `pi.registerProvider` with pp-faux's own streamSimple, so the per-child
// `settings.json` default model resolves to it (`registerFauxProvider` would only fill pi-ai's API registry, which a
// CLI child's model runtime does not see). The script and the cursor come from the child's agent dir (placement.ts).
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { CALLS_FILE, CURSOR_FILE, SCRIPT_FILE, takeCursor } from "./placement.ts";
import { parseScript, type Script } from "./script.ts";
import { createFauxStream, DEFAULT_PROVIDER, FAUX_API, modelDefinition } from "./stream.ts";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ pp-faux/index");

export default function ppFaux(pi: ExtensionAPI): void {
  const agentDir = getAgentDir();
  const scriptPath = join(agentDir, SCRIPT_FILE);
  const script: Script = existsSync(scriptPath) ? parseScript(readFileSync(scriptPath, "utf8")) : { steps: [] };
  const cursor = join(agentDir, CURSOR_FILE);
  const calls = join(agentDir, CALLS_FILE);
  const streamSimple = createFauxStream({
    script,
    takeIndex: () => takeCursor(cursor),
    onCall: (rec) => appendFileSync(calls, `${JSON.stringify(rec)}\n`),
  });
  pi.registerProvider(script.provider ?? DEFAULT_PROVIDER, {
    name: "pp-faux",
    api: FAUX_API,
    // Never contacted: streamSimple serves every request. A port nothing listens on, in case pi ever tries.
    baseUrl: "http://127.0.0.1:9",
    apiKey: "pp-faux-key",
    models: [modelDefinition(script)],
    streamSimple,
  });
}

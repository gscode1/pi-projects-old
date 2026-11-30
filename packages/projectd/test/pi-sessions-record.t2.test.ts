// Records the pi session-file fixtures of `fixtures/pi-sessions/pi-<pin>/` (M9-5, D257): real pi children over pp-faux
// write them, so a later pin resumes files that pi itself wrote. Skipped unless `PP_RECORD_PI_SESSIONS=1` (a pin bump
// runs it once, see docs/design/04-interfaces.md §7.5); it never runs in `pnpm check`.

import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "vitest";
import { PI_PIN } from "../src/version.ts";
import { PI_SESSION_CASES } from "./pi-sessions-cases.ts";
import { CWD_PLACEHOLDER, withCwd } from "./pi-sessions.ts";
import { startChild } from "./t2-harness.ts";

const record = process.env["PP_RECORD_PI_SESSIONS"] === "1";

describe.skipIf(!record)("record pi session fixtures", () => {
  it("writes the manifest", () => {
    const out = new URL(`./fixtures/pi-sessions/pi-${PI_PIN}/`, import.meta.url).pathname;
    mkdirSync(out, { recursive: true });
    const manifest = { pi: PI_PIN, files: PI_SESSION_CASES.map((c) => `${c.name}.jsonl`) };
    writeFileSync(join(out, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  });

  it.each(PI_SESSION_CASES)("$name", { timeout: 60_000 }, async (c) => {
    const out = new URL(`./fixtures/pi-sessions/pi-${PI_PIN}/`, import.meta.url).pathname;
    mkdirSync(out, { recursive: true });
    const child = await startChild({ steps: c.steps() });
    for (const p of c.prompts) {
      const from = child.events.length;
      await child.backend.prompt(p);
      if (c.killMidTool) {
        await child.waitFor((e) => e.type === "tool_start" && e.toolName === "bash", 30_000, from);
        // SIGKILL to the whole group, as a crash: pi gets no chance to write the aborted result.
        process.kill(-child.res.identity.pgid, "SIGKILL");
        await child.res.exited;
      } else {
        await child.waitFor((e) => e.type === "agent_settled", 30_000, from);
      }
    }
    const dir = child.project.paths.sessions;
    const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".jsonl"));
    if (files.length !== 1) throw new Error(`expected one session file, got ${files.join(",")}`);
    const raw = readFileSync(join(dir, files[0] ?? ""), "utf8");
    // The system prompt names pi's docs and the cwd; keep the machine's paths out of the repo (bytes otherwise as written).
    const checkout = new URL("../../../", import.meta.url).pathname.replace(/\/$/, "");
    const scrubbed = raw
      .replaceAll(realpathSync(child.project.repo), CWD_PLACEHOLDER)
      .replaceAll(child.project.repo, CWD_PLACEHOLDER)
      .replaceAll(realpathSync(checkout), "/pp-fixture/checkout")
      .replaceAll(checkout, "/pp-fixture/checkout");
    writeFileSync(join(out, `${c.name}.jsonl`), withCwd(scrubbed, CWD_PLACEHOLDER));
  });
});

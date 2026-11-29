// S5: prompt preflight failure. Children with an unknown model, an empty auth.json and a throwing extension get a
// `prompt`; pass = success:false, no agent_start, class correct, 5/5 each (01 T5/T6).
import { join } from "node:path";
import { type Probe, result } from "../lib/result.ts";
import { dispose, FAUX_EXT, PROBES_ROOT, ready, type SpawnOpts, spawnPi } from "../lib/spawn.ts";

const THROWING = join(PROBES_ROOT, "ext/throwing/index.ts");

/** The classification projectd would apply to a prompt failure text (01 T5/T6). */
export function classify(text: string): string {
  if (/no api key|not authenticated|login|credential|unauthori[sz]ed/i.test(text)) return "auth";
  if (/model not found|unknown model|no model/i.test(text)) return "model";
  if (/extension/i.test(text)) return "extension";
  if (/already processing|streaming/i.test(text)) return "busy";
  return "unknown";
}

type Kind = { name: string; expect: string; opts: SpawnOpts };
const KINDS: Kind[] = [
  {
    name: "unknown model, another provider available",
    expect: "model",
    opts: { role: "code", script: { steps: [{ text: "x" }] }, settings: { defaultModel: "no-such-model" } },
  },
  {
    name: "unknown model, no provider available",
    expect: "model",
    opts: { role: "code", extensions: [], settings: { defaultProvider: "pp-faux", defaultModel: "no-such-model" } },
  },
  {
    name: "empty auth.json (anthropic default, no key)",
    expect: "auth",
    opts: {
      role: "code",
      extensions: [],
      settings: { defaultProvider: "anthropic", defaultModel: "claude-sonnet-4-5" },
    },
  },
  {
    name: "extension factory throws",
    expect: "extension",
    opts: {
      role: "code",
      script: { steps: [{ text: "x" }] },
      extensions: [FAUX_EXT, THROWING],
      agentFiles: { "throw-mode": "factory" },
    },
  },
  {
    name: "extension before_agent_start throws",
    expect: "extension",
    opts: {
      role: "code",
      script: { steps: [{ text: "x" }] },
      extensions: [FAUX_EXT, THROWING],
      agentFiles: { "throw-mode": "before_agent_start" },
    },
  },
];

export const s05: Probe = {
  id: "S5",
  title: "prompt preflight failure classes",
  async run() {
    const kinds: Record<string, unknown>[] = [];
    let passes = 0;
    let runs = 0;
    for (const k of KINDS) {
      const outcomes: Record<string, number> = {};
      let kPass = 0;
      let sample: Record<string, unknown> = {};
      for (let i = 0; i < 5; i++) {
        runs++;
        const pc = spawnPi(k.opts);
        try {
          await ready(pc, 8000).catch(() => undefined);
          if (pc.exitInfo) {
            const o = `exit ${pc.exitInfo.code} at startup`;
            outcomes[o] = (outcomes[o] ?? 0) + 1;
            sample = { stderr: pc.stderr().split("\n")[0]?.slice(0, 160) };
            continue;
          }
          const st = await pc.rpc.call({ type: "get_state" }, 5000);
          const model = ((st.data as Record<string, unknown> | undefined)?.model ?? {}) as Record<string, unknown>;
          const from = pc.rpc.log.length;
          const r = await pc.rpc.call({ type: "prompt", message: "hi" }, 5000);
          await new Promise((res) => setTimeout(res, 800));
          const started = pc.rpc.log.slice(from).some((l) => l.rec.type === "agent_start");
          const extErr = pc.rpc.log.slice(from).filter((l) => l.rec.type === "extension_error").length;
          const cls = r.success === false ? classify(String(r.error)) : "none";
          const o =
            r.success === false
              ? `success:false class=${cls}`
              : `started (model ${String(model.provider)}/${String(model.id)}${extErr ? `, ${extErr} extension_error` : ""})`;
          outcomes[o] = (outcomes[o] ?? 0) + 1;
          sample = {
            state_model: `${String(model.provider)}/${String(model.id)}`,
            error: r.success === false ? String(r.error).split("\n")[0] : undefined,
            extension_errors: extErr,
          };
          if (r.success === false && !started && cls === k.expect) kPass++;
        } finally {
          await dispose(pc);
        }
      }
      passes += kPass;
      kinds.push({ kind: k.name, expected_class: k.expect, passes: kPass, outcomes, sample });
    }
    return result("S5", "success:false, no agent_start, correct class, 5/5 for each kind", runs, passes, { kinds }, []);
  },
};

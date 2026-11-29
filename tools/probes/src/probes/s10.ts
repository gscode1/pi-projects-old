// S10 (03 §1.6, SEC-3, SEC-4): launch contract per role. Active tools equal --tools exactly for coordinator,
// readonly and code; get_state/get_commands checks; `env` in the code thread's bash shows no PP_*, tokens, provider
// keys or SSH_AUTH_SOCK in both auth_source modes (env mode also injects hostile vars into pi's own env).
import { execFileSync } from "node:child_process";
import { type Probe, result } from "../lib/result.ts";
import type { Rec } from "../lib/rpc.ts";
import { BUILTINS, dispose, PKG_EXT, ready, ROLE_TOOLS, type Role, spawnPi } from "../lib/spawn.ts";

const FAKE_KEY = "sk-ant-api03-S10FAKEKEYVALUE0000000000";

export const s10: Probe = {
  id: "S10",
  title: "launch contract per role",
  async run() {
    let passes = 0;
    let runs = 0;
    const roles: Record<string, unknown>[] = [];
    const notes: string[] = [];
    for (const role of ["coordinator", "readonly", "code"] as Role[]) {
      runs++;
      const pc = spawnPi({ role, script: { steps: [] } });
      try {
        await ready(pc);
        const rd = pc.ch!.first("ready")!.f.p as {
          active_tools: string[];
          tools: { name: string; source: string | null }[];
        };
        const expected = [...BUILTINS[role], ...ROLE_TOOLS[role]].sort();
        const active = [...rd.active_tools].sort();
        const st = (await pc.rpc.call({ type: "get_state" })).data as Rec;
        const cmds =
          (
            (await pc.rpc.call({ type: "get_commands" })).data as
              { commands?: { source?: string; name: string }[] } | undefined
          )?.commands ?? [];
        const badCmds = cmds.filter((c) => c.source === "skill" || c.source === "prompt");
        const model = st.model as Rec | undefined;
        const pgid = Number(execFileSync("ps", ["-o", "pgid=", "-p", String(pc.pid)], { encoding: "utf8" }).trim());
        const ppid = Number(execFileSync("ps", ["-o", "ppid=", "-p", String(pc.pid)], { encoding: "utf8" }).trim());
        const comm = execFileSync("ps", ["-o", "comm=", "-p", String(pc.pid)], { encoding: "utf8" }).trim();
        // 03 §1.1 finds orphans by the run token in `ps args`; pi sets process.title, so record what ps shows.
        const psArgs = execFileSync("ps", ["-o", "args=", "-p", String(pc.pid)], { encoding: "utf8" }).trim();
        const bashSrc = rd.tools.find((t) => t.name === "bash")?.source ?? null;
        const checks = {
          tools_exact: JSON.stringify(active) === JSON.stringify(expected),
          no_mcp: !active.some((t) => t.startsWith("mcp__")),
          forbidden_absent: role === "code" || !active.some((t) => ["bash", "edit", "write"].includes(t)),
          model_set: model?.provider === "pp-faux" && model?.id === "faux-1",
          not_streaming: st.isStreaming === false,
          session_under_dir: typeof st.sessionFile === "string" && (st.sessionFile as string).startsWith(pc.sessionDir),
          no_skill_or_prompt_commands: badCmds.length === 0,
          pid_is_pgid: pgid === pc.pid,
          pid_is_direct_node_child: ppid === process.pid,
          bash_from_package: role !== "code" || bashSrc === PKG_EXT,
        };
        const ok = Object.values(checks).every(Boolean);
        if (ok) passes++;
        else notes.push(`${role}: ${JSON.stringify(checks)} active=${active.join(",")}`);
        roles.push({
          role,
          ok,
          checks,
          comm,
          ps_args_show_agent_dir: psArgs.includes(pc.agentDir),
          ps_args: psArgs.slice(0, 80),
          active_tools: active,
          bash_source: bashSrc,
          commands: cmds.map((c) => `${c.source}:${c.name}`),
        });
      } catch (e) {
        notes.push(`${role}: ${String(e)} ${pc.stderr().slice(-300)}`);
      } finally {
        await dispose(pc);
      }
    }
    const envRuns: Record<string, unknown>[] = [];
    for (const mode of ["auth.json", "env"] as const) {
      runs++;
      const extraEnv: Record<string, string> =
        mode === "env"
          ? {
              ANTHROPIC_API_KEY: FAKE_KEY,
              OPENAI_API_KEY: FAKE_KEY,
              PP_LEAK_CANARY: "1",
              SSH_AUTH_SOCK: "/tmp/pp-fake-agent.sock",
              GITHUB_TOKEN: FAKE_KEY,
            }
          : {};
      const pc = spawnPi({
        role: "code",
        extraEnv,
        script: { steps: [{ tools: [{ name: "bash", args: { command: "env" }, id: "e" }] }, { text: "x" }] },
      });
      try {
        await ready(pc);
        await pc.rpc.call({ type: "prompt", message: "go" });
        const end = await pc.rpc.waitType("tool_execution_end", 15_000);
        const text = ((end.result as Rec).content as { text: string }[])[0]?.text ?? "";
        const names = text
          .split("\n")
          .map((l) => l.split("=")[0]!)
          .filter(Boolean)
          .sort();
        const leaks = names.filter((n) =>
          /^PP_|^PI_|TOKEN|SECRET|API_KEY|_KEY$|^SSH_AUTH_SOCK$|^XDG_RUNTIME_DIR$/.test(n),
        );
        const valueLeak = text.includes(FAKE_KEY);
        const ok = leaks.length === 0 && !valueLeak && names.length > 0;
        if (ok) passes++;
        else notes.push(`env mode ${mode}: leaks=${leaks.join(",")} valueLeak=${valueLeak}`);
        envRuns.push({
          auth_source: mode,
          injected_into_pi_env: Object.keys(extraEnv),
          bash_env_names: names,
          leaks,
          value_leak: valueLeak,
        });
      } catch (e) {
        notes.push(`env mode ${mode}: ${String(e)}`);
      } finally {
        await dispose(pc);
      }
    }
    return result(
      "S10",
      "3/3 roles with active tools == --tools and launch checks; 0 PP_*, PI_*, tokens, provider keys, SSH_AUTH_SOCK in bash env in both auth_source modes",
      runs,
      passes,
      { roles, env: envRuns },
      notes,
    );
  },
};

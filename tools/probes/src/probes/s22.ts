// S22 (D60): the async package factory blocks session start until `welcome`; `ready` follows from session_start.
// Variant: the parent end closes before `welcome` → the child is gone within 5 s.
import { type Probe, result, stats } from "../lib/result.ts";
import { BUILTINS, dispose, ROLE_TOOLS, spawnPi } from "../lib/spawn.ts";

const DELAY = 3000;

export const s22: Probe = {
  id: "S22",
  title: "async factory blocks until welcome; ready follows",
  async run() {
    let passes = 0;
    const notes: string[] = [];
    const promptAfterWelcome: number[] = [];
    const helloAt: number[] = [];
    for (let i = 0; i < 10; i++) {
      const pc = spawnPi({
        role: "code",
        welcomeDelayMs: DELAY,
        script: { steps: [{ tools: [{ name: "report", args: { kind: "done", summary: "s22" }, id: "r1" }] }] },
      });
      try {
        // prompt at t=0, before hello/welcome
        const id = pc.rpc.write({ type: "prompt", message: "go" });
        const resp = await pc.rpc.waitFor((r) => r.type === "response" && r.id === id, 20_000, "prompt response");
        const respT = pc.rpc.log.find((l) => l.rec === resp)!.t;
        await pc.rpc.waitType("agent_settled", 20_000);
        const agentStartT = pc.rpc.log.find((l) => l.rec.type === "agent_start")!.t;
        const w = pc.ch!.welcomeAt!;
        const readyF = pc.ch!.first("ready")!;
        const active = [...((readyF.f.p?.active_tools as string[]) ?? [])].sort();
        const expected = [...BUILTINS.code, ...ROLE_TOOLS.code].sort();
        helloAt.push(pc.ch!.first("hello")!.t - pc.spawnedAt);
        promptAfterWelcome.push(respT - w);
        const ok =
          resp.success === true &&
          respT > w &&
          agentStartT > w &&
          readyF.t > w &&
          JSON.stringify(active) === JSON.stringify(expected);
        if (ok) passes++;
        else
          notes.push(
            `run ${i}: resp-w=${Math.round(respT - w)} start-w=${Math.round(agentStartT - w)} active=${active.join(",")}`,
          );
      } catch (e) {
        notes.push(`run ${i}: ${String(e)} ${pc.stderr().slice(-500)}`);
      } finally {
        await dispose(pc);
      }
    }
    // Variant: close the parent end before welcome.
    let vPasses = 0;
    const exitMs: number[] = [];
    for (let i = 0; i < 10; i++) {
      const pc = spawnPi({ role: "code", welcomeDelayMs: "never", script: { steps: [] } });
      try {
        await pc.ch!.waitFrame("hello", 20_000);
        const t = performance.now();
        pc.ch!.destroy();
        const ex = await Promise.race([pc.exit, new Promise<undefined>((r) => setTimeout(() => r(undefined), 10_000))]);
        const ms = ex ? ex.t - t : Number.POSITIVE_INFINITY;
        exitMs.push(ms);
        if (ms < 5000) vPasses++;
        else notes.push(`variant run ${i}: child alive 10 s after parent close`);
      } finally {
        await dispose(pc);
      }
    }
    // Extra observation (not a pass criterion): parent stays open, welcome never comes.
    const pc = spawnPi({ role: "code", welcomeDelayMs: "never", script: { steps: [] } });
    let noWelcome: string;
    try {
      await pc.ch!.waitFrame("hello", 20_000);
      const st = await pc.rpc
        .call({ type: "get_state" }, 15_000)
        .catch((e: unknown) => ({ type: "error", error: String(e) }));
      const tools = (pc.ch!.first("ready")?.f.p?.active_tools as string[] | undefined) ?? null;
      noWelcome = `get_state after 5 s welcome timeout: success=${String((st as Record<string, unknown>).success)}, ready=${tools ? "sent" : "absent"}, exited=${pc.exitInfo ? "yes" : "no"}; stderr: ${pc
        .stderr()
        .split("\n")
        .filter((l) => /welcome|extension|error/i.test(l))
        .slice(0, 3)
        .join(" | ")}`;
    } finally {
      await dispose(pc);
    }
    return result(
      "S22",
      "no prompt accepted before welcome (3 s delay); ready.active_tools == --tools; variant: parent closed before welcome → child gone < 5 s; 10/10 each",
      20,
      passes + vPasses,
      {
        main_passes: passes,
        variant_passes: vPasses,
        hello_after_spawn_ms: stats(helloAt),
        prompt_response_after_welcome_ms: stats(promptAfterWelcome),
        variant_exit_after_close_ms: stats(exitMs),
        no_welcome_observation: noWelcome,
      },
      notes,
    );
  },
};

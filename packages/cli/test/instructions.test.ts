// M7-2 (T1): `pp instructions show | edit | confirm` and the `pp status` line, against an in-process projectd (real
// store and operator socket). The confirm path needs no TTY (`ctx.confirm` is never asked).

import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startVerbDaemon, type VerbDaemon } from "@pp/projectd/testing";
import { checkInstructions } from "@pp/projectd";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { run } from "../src/cli.ts";

let daemons: VerbDaemon[] = [];
afterEach(async () => {
  for (const d of daemons) await d.stop();
  daemons = [];
});

async function harness() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pp-instr-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const d = await startVerbDaemon(dir);
  daemons.push(d);
  const file = d.project.paths.instructions;
  writeFileSync(file, "# Instructions\n\nAsk first.\n", { mode: 0o600 });
  const pp = async (argv: string[], socket = d.socketPath, env: Record<string, string> = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const asked: string[] = [];
    const code = await run(
      ["--project", "repo", "--socket", socket, ...argv],
      { ...d.project.env, ...env },
      d.project.repo,
      {
        out: (t) => out.push(t),
        err: (t) => err.push(t),
        confirm: (q) => (asked.push(q), Promise.resolve(false)),
      },
    );
    return {
      code,
      out,
      err,
      asked,
      json: argv.includes("--json") ? (JSON.parse(out[0] ?? "null") as { data?: Record<string, unknown> }) : undefined,
    };
  };
  const notices = () =>
    (
      d.db.prepare("SELECT text FROM messages WHERE dir = 'out' AND kind = 'notice'").all() as { text: string }[]
    ).filter((m) => m.text.startsWith("instructions.md changed"));
  return { d, file, pp, notices };
}

describe("pp instructions (D203)", () => {
  it("show pins the first version; an edit is pending, posted once, and shown by pp status", async () => {
    const { d, file, pp, notices } = await harness();
    const first = await pp(["--json", "instructions", "show"]);
    expect(first.json?.data).toMatchObject({ pending_hash: null, pinned_text: "# Instructions\n\nAsk first.\n" });
    writeFileSync(file, "# Instructions\n\nNever ask.\n");
    // The tick's observation, then a second one that must stay quiet.
    const env = { ...d.verbEnv, push: false };
    checkInstructions(env, file);
    checkInstructions(env, file);
    expect(notices()).toHaveLength(1);
    const st = await pp(["--json", "status"]);
    expect(st.json?.data?.["instructions_unconfirmed"]).toEqual(expect.stringMatching(/^[0-9a-f]{64}$/u));
    const human = await pp(["status"]);
    expect(human.out.join("\n")).toMatch(/instructions\s+unconfirmed change [0-9a-f]{12}/u);
    const show = await pp(["--json", "instructions", "show"]);
    expect(show.json?.data).toMatchObject({
      pinned_text: "# Instructions\n\nAsk first.\n",
      text: "# Instructions\n\nNever ask.\n",
    });
  });

  it("status reads an unobserved edit with projectd unreachable", async () => {
    const { d, file, pp } = await harness();
    await pp(["instructions", "show"]);
    writeFileSync(file, "edited offline\n");
    const r = await pp(["--json", "status"], join(d.dir, "none.sock"));
    expect(r.json?.data?.["instructions_unconfirmed"]).toBeDefined();
  });

  it("confirm without a hash pins what is pending, with no prompt, and status goes quiet", async () => {
    const { d, file, pp } = await harness();
    await pp(["instructions", "show"]);
    writeFileSync(file, "new rules\n");
    const r = await pp(["--json", "instructions", "confirm"]);
    expect(r.code).toBe(0);
    expect(r.asked).toEqual([]);
    expect(r.json?.data).toMatchObject({ changed: true });
    const st = await pp(["--json", "status"]);
    expect(st.json?.data?.["instructions_unconfirmed"]).toBeUndefined();
    const audit = d.db.prepare("SELECT actor FROM audit WHERE action = 'instructions_confirmed'").all();
    expect(audit).toHaveLength(1);
    const again = await pp(["instructions", "confirm"]);
    expect(again.code).toBe(0);
    expect(again.out.join("\n")).toContain("nothing to confirm");
  });

  it("confirm of a stale hash exits 5 and pins nothing", async () => {
    const { file, pp } = await harness();
    await pp(["instructions", "show"]);
    writeFileSync(file, "x\n");
    const r = await pp(["instructions", "confirm", "deadbeef00"]);
    expect(r.code).toBe(5);
    const show = await pp(["--json", "instructions", "show"]);
    expect(show.json?.data?.["pending_hash"]).toBeTypeOf("string");
  });

  it("edit writes the editor's result and confirms it", async () => {
    const { file, pp } = await harness();
    await pp(["instructions", "show"]);
    const r = await pp(["instructions", "edit"], undefined, { EDITOR: "sh -c 'echo edited > \"$0\"'" });
    expect(r.code).toBe(0);
    expect(readFileSync(file, "utf8")).toBe("edited\n");
    const show = await pp(["--json", "instructions", "show"]);
    expect(show.json?.data).toMatchObject({ pinned_text: "edited\n", pending_hash: null });
  });

  it("edit without $EDITOR is a usage error, and unknown subcommands too", async () => {
    const { pp } = await harness();
    expect((await pp(["instructions", "edit"], undefined, { EDITOR: "", VISUAL: "" })).code).toBe(2);
    expect((await pp(["instructions", "bogus"])).code).toBe(2);
  });
});

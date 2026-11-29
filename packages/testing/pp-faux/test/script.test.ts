// M2-5 T1: the script DSL round-trips through JSON and bad scripts fail at load; placement stages a script and a
// per-owner cursor that outlives the agent dir.
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CURSOR_FILE, cursorPath, SCRIPT_FILE, stageFauxScript, takeCursor } from "../src/placement.ts";
import { batch, error, hang, parseScript, type Script, slow, terminal, text, tool, usage } from "../src/script.ts";

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "pp-faux-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("script DSL", () => {
  it("builds JSON steps that parse back unchanged", () => {
    const script: Script = {
      steps: [
        text("hi", { thinking: "hmm", usage: { input: 1, output: 2, cost: 0.1 } }),
        batch([tool("read", { path: "x" }, "r1"), tool("ls", {}, "l1")]),
        terminal("report", { kind: "done", summary: "ok" }, "rep"),
        slow(50, text("slow")),
        usage({ input: 5, output: 0 }, error(500)),
        hang(),
      ],
    };
    expect(parseScript(JSON.stringify(script))).toEqual(script);
    expect(script.steps[1]).toEqual({
      kind: "tools",
      calls: [
        { name: "read", args: { path: "x" }, id: "r1" },
        { name: "ls", args: {}, id: "l1" },
      ],
    });
  });

  it("rejects tool calls without an explicit id and unknown kinds", () => {
    expect(() =>
      parseScript(JSON.stringify({ steps: [{ kind: "tools", calls: [{ name: "ls", args: {} }] }] })),
    ).toThrow(/explicit id/);
    expect(() => parseScript(JSON.stringify({ steps: [{ kind: "nope" }] }))).toThrow(/unknown kind/);
    expect(() => parseScript(JSON.stringify({ steps: [{ kind: "text", text: "x", usage: { input: 1 } }] }))).toThrow(
      /usage/,
    );
    expect(() => batch([text("x")])).toThrow(/tool steps/);
    expect(() => usage({ input: 1, output: 1 }, hang())).toThrow(/no final message/);
  });
});

describe("placement (D78)", () => {
  it("copies the owner's script and links the cursor to a per-owner file outside the agent dir", () => {
    const root = tmp();
    const fauxDir = join(root, "faux");
    const stateDir = join(root, "state");
    mkdirSync(fauxDir);
    writeFileSync(join(fauxDir, "t3.json"), JSON.stringify({ steps: [text("a"), text("b")] }));

    const agent1 = join(stateDir, "agents", "run1");
    mkdirSync(agent1, { recursive: true });
    expect(stageFauxScript({ fauxDir, stateDir, owner: "t3", agentDir: agent1 })).toBe(true);
    expect(parseScript(readFileSync(join(agent1, SCRIPT_FILE), "utf8")).steps).toHaveLength(2);
    expect(readlinkSync(join(agent1, CURSOR_FILE))).toBe(cursorPath(stateDir, "t3"));
    expect(takeCursor(join(agent1, CURSOR_FILE))).toBe(0);

    // A respawn gets a new agent dir; the cursor continues.
    const agent2 = join(stateDir, "agents", "run2");
    mkdirSync(agent2, { recursive: true });
    stageFauxScript({ fauxDir, stateDir, owner: "t3", agentDir: agent2 });
    expect(takeCursor(join(agent2, CURSOR_FILE))).toBe(1);
    expect(readFileSync(cursorPath(stateDir, "t3"), "utf8")).toBe("2");
  });

  it("stages nothing for an owner without a script", () => {
    const root = tmp();
    mkdirSync(join(root, "faux"));
    mkdirSync(join(root, "agent"));
    expect(
      stageFauxScript({
        fauxDir: join(root, "faux"),
        stateDir: root,
        owner: "coordinator",
        agentDir: join(root, "agent"),
      }),
    ).toBe(false);
  });

  it("refuses a corrupt cursor instead of restarting the script", () => {
    const p = join(tmp(), "cursor");
    writeFileSync(p, "garbage");
    expect(() => takeCursor(p)).toThrow(/bad cursor/);
  });
});

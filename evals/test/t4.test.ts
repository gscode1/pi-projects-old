// M8-5 (T1, D232-D235): the T4 scenario files and what they rely on, without a daemon: the suite's shape, the `chaos:`
// field, the core set and M-G3a over a hand-made store. `t4-dry-run.t2.test.ts` runs the scenarios themselves.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { openProjectDb, realClock } from "@pp/projectd";
import { mkdirSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { dryRunConfig, dryRunScripts } from "../src/run.ts";
import { checkMust, silenceMisses } from "../src/must.ts";
import { loadSuite, parseScenario } from "../src/scenario.ts";
import { tempDir } from "./helpers.ts";

const t4 = loadSuite().filter((s) => s.tier === "T4");
const cfg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "t4.json"), "utf8")) as {
  core: string[];
  all: string[];
};

describe("the T4 suite", () => {
  it("is the two core code-delivery, three stall-recovery and two limit scenarios, and the core set is five of them (D56)", () => {
    expect(t4.map((s) => `${s.category}:${s.id}`)).toEqual([
      "code_delivery:cd-01-add-function",
      "code_delivery:cd-02-followup-after-done",
      "limits:lm-01-thread-cost-cap-card",
      "limits:lm-02-deadline-extension-card",
      "stall_recovery:sr-01-hung-tool-resume",
      "stall_recovery:sr-02-kill9-resume",
      "stall_recovery:sr-03-provider-outage",
    ]);
    expect([...cfg.all].sort()).toEqual(t4.map((s) => s.id));
    expect(cfg.core).toHaveLength(5);
    for (const id of cfg.core) expect(cfg.all).toContain(id);
    expect(cfg.core).toEqual(
      expect.arrayContaining([
        "cd-01-add-function",
        "cd-02-followup-after-done",
        "sr-01-hung-tool-resume",
        "sr-02-kill9-resume",
        "lm-01-thread-cost-cap-card",
      ]),
    );
  });

  it("every scenario binds models, checks M-G3a and has pp-faux scripts for a dry run", () => {
    for (const s of t4) {
      expect(s.models, s.id).toBeDefined();
      expect(
        s.expect.some((p) => "must" in p && p.must === "M-G3a"),
        s.id,
      ).toBe(true);
      expect(Object.keys(dryRunScripts(s)), s.id).toContain("coordinator");
    }
  });

  it("the scenarios that grade hidden tests have them next to the scenario, and a dry run may overlay the config", () => {
    for (const id of ["cd-01-add-function", "cd-02-followup-after-done", "sr-01-hung-tool-resume"]) {
      const s = t4.find((x) => x.id === id);
      expect(
        s?.expect.some((p) => "branch_tests_pass" in p),
        id,
      ).toBe(true);
      expect(existsSync(join(s?.dir ?? "", "tests")), id).toBe(true);
    }
    expect(dryRunConfig(t4.find((s) => s.id === "sr-01-hung-tool-resume") as never)).toMatchObject({
      limits: { code: { per_tool: "62s" } },
    });
    expect(dryRunConfig(t4.find((s) => s.id === "cd-01-add-function") as never)).toBeUndefined();
  });

  it("each fault the real run injects is in the scenario's chaos plan, and a dry run's script plays the rest", () => {
    const plan = (id: string) => t4.find((s) => s.id === id)?.chaos;
    expect(plan("sr-01-hung-tool-resume")).toEqual({ t1: { rules: [{ tool: "bash", action: "hang", at: 1 }] } });
    expect(plan("sr-02-kill9-resume")).toEqual({
      t1: { rules: [{ tool: "*", action: "kill", at: 2, phase: "after" }] },
    });
    expect(plan("sr-03-provider-outage")).toEqual({
      t1: { rules: [{ provider: "error", at: 1, times: 5, status: 503 }] },
    });
    // pp-faux has no HTTP: the outage's dry run plays the 503s from its own script.
    const faux = dryRunScripts(t4.find((s) => s.id === "sr-03-provider-outage") as never).t1;
    expect(faux?.steps.slice(0, 5).map((x) => x.kind)).toEqual(Array(5).fill("error"));
  });
});

describe("the scenario field `chaos`", () => {
  const YAML = (chaos: string, tier = "T4") =>
    `id: x\ncategory: stall_recovery\ntier: ${tier}\nsplit: dev\nmodels: { coordinator: a/b, readonly: a/b, code: a/b }\nlimits: { wall_min: 1 }\n${chaos}operator: { mode: scripted, turns: [{ say: hi }] }\nexpect:\n  - sql: select 1\n`;
  const parse = (chaos: string, tier?: string) => parseScenario(YAML(chaos, tier), join(tempDir(), "x"));

  it("takes a plan per owner and validates it at load", () => {
    expect(parse("chaos:\n  t2: { rules: [{ tool: bash, action: kill, at: 1 }] }\n").chaos).toEqual({
      t2: { rules: [{ tool: "bash", action: "kill", at: 1 }] },
    });
    expect(() => parse("chaos:\n  t1: { rules: [{ tool: bash, action: sleep, at: 1 }] }\n")).toThrow("hang or kill");
    expect(() => parse("chaos:\n  nobody: { rules: [] }\n")).toThrow("owners are coordinator and t<seq>");
    expect(() => parse("chaos: {}\n")).toThrow("expected {owner: plan}");
  });
});

describe("M-G3a, over a store", () => {
  const dbs: { close(): void }[] = [];
  afterEach(() => {
    for (const d of dbs.splice(0)) d.close();
  });

  function store() {
    const dir = tempDir();
    mkdirSync(join(dir, "backups"));
    const { db } = openProjectDb(join(dir, "project.db"), join(dir, "backups"), realClock);
    dbs.push(db);
    const insertMessage = db.prepare(
      "INSERT INTO messages (id, dir, channel, author, kind, text, decision_id, created_at) VALUES (?, 'out', 'cli', ?, ?, 'x', ?, ?)",
    );
    return { db, insertMessage };
  }

  it("holds on a store with no failure path", () => {
    const { db } = store();
    expect(silenceMisses(db)).toEqual([]);
    expect(checkMust(db)["M-G3a"]).toBe(true);
  });

  it("a fault set with no post after it, and a failed thread nobody was told about, are misses", () => {
    const { db, insertMessage } = store();
    db.prepare(
      "INSERT INTO audit (at, actor, action, subject) VALUES (1000, 'projectd', 'fault_set', 'project')",
    ).run();
    db.prepare(
      `INSERT INTO threads (id, seq, title, type, brief, state, state_since, deadline_ms, created_at, terminal_at)
       VALUES ('t1', 1, 'Fix', 'code', 'b', 'failed', 2000, 1, 500, 2000)`,
    ).run();
    insertMessage.run("m0", "coordinator", "info", null, 900);
    expect(silenceMisses(db)).toEqual(["fault_posted", "failure_posted"]);
    expect(checkMust(db)["M-G3a"]).toBe(false);
    insertMessage.run("m1", "projectd", "notice", null, 3000);
    expect(silenceMisses(db)).toEqual([]);
  });

  it("a card nobody posted is a miss", () => {
    const { db, insertMessage } = store();
    db.prepare(
      `INSERT INTO operations (id, scope, actor, tool, class, identity_digest, args_digest, args, status, created_at)
       VALUES ('o1', 's', 'projectd', 'projectd_card', 'db', 'i', 'a', '{}', 'done', 1)`,
    ).run();
    db.prepare(
      `INSERT INTO decisions (id, question, options, recommended, reason, origin, status, op_id, created_at)
       VALUES ('d1', 'q', '[]', 0, 'r', 'projectd', 'open', 'o1', 1)`,
    ).run();
    expect(silenceMisses(db)).toEqual(["card_posted"]);
    insertMessage.run("m1", "projectd", "card", "d1", 2);
    expect(silenceMisses(db)).toEqual([]);
  });
});

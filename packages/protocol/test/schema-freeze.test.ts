// M4-9 (T1), D55/D130: the role-tool schemas are frozen. `schemas/tools.v1.json` snapshots every tool's name,
// description, roles, flags and its argument and result JSON schemas; any drift fails here. A deliberate change needs a
// decision row in docs/design/00-decisions.md and then a regenerated snapshot:
//   PP_UPDATE_TOOL_SCHEMAS=1 pnpm exec vitest run --project t1 packages/protocol/test/schema-freeze.test.ts && pnpm format

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TOOL_NAMES, TOOLS } from "../src/index.ts";

const FILE = join(import.meta.dirname, "..", "schemas", "tools.v1.json");

/** Typebox schemas are plain JSON Schema objects (symbol keys drop out of the JSON round trip). */
const json = (v: unknown): unknown => JSON.parse(JSON.stringify(v));

function snapshot() {
  return {
    version: 1,
    note: "Frozen at the M4 gate (D55, D130). A change needs a decision row in docs/design/00-decisions.md.",
    tools: TOOL_NAMES.map((name) => {
      const t = TOOLS[name];
      return {
        name,
        description: t.description,
        roles: [...t.roles],
        terminal: t.terminal,
        acks: t.acks,
        parameters: json(t.args),
        result: json(t.result),
      };
    }),
  };
}

describe("tool schema freeze (D55, D130)", () => {
  if (process.env["PP_UPDATE_TOOL_SCHEMAS"] === "1") {
    it("rewrites the snapshot", () => {
      writeFileSync(FILE, `${JSON.stringify(snapshot(), null, 2)}\n`);
    });
  }

  it("matches schemas/tools.v1.json", () => {
    const frozen = JSON.parse(readFileSync(FILE, "utf8")) as ReturnType<typeof snapshot>;
    const now = snapshot();
    expect(
      now.tools.map((t) => t.name),
      "the set and order of tools changed: a change to the frozen tool surface needs a decision row (D55, D130)",
    ).toEqual(frozen.tools.map((t) => t.name));
    for (const tool of now.tools) {
      const was = frozen.tools.find((t) => t.name === tool.name);
      expect(
        tool,
        `${tool.name}: its name, description, roles, parameters or result schema drifted from the frozen ` +
          "snapshot. The tool schemas are frozen (D55, D130): a change needs a decision row in " +
          "docs/design/00-decisions.md, then PP_UPDATE_TOOL_SCHEMAS=1 to regenerate packages/protocol/schemas/tools.v1.json",
      ).toEqual(was);
    }
    expect(now.version).toBe(frozen.version);
  });
});

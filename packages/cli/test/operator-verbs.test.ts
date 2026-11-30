// D273: `<capabilities>` names operator verbs from the shared table; each must be a real `pp` command.

import { OPERATOR_VERBS } from "@pp/protocol";
import { expect, it } from "vitest";
import { COMMANDS } from "../src/commands/index.ts";

it("every operator verb a prompt names exists in the command table", () => {
  const names = new Set(COMMANDS.map((c) => c.name));
  for (const v of OPERATOR_VERBS) expect(names.has(v.verb), v.verb).toBe(true);
});

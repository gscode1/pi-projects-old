// `instructions.show` and `instructions.confirm` (04 §3, D203): the operator's view of the pinned `instructions.md`
// and the only path that changes what children are given (pin.ts). `show` is read-only for the operator's own data;
// `confirm` is ancestry-gated like every operator write.

import {
  InstructionsConfirmParams,
  type InstructionsConfirmResult,
  InstructionsShowParams,
  type InstructionsShowResult,
} from "@pp/protocol";
import { confirmInstructions, showInstructions } from "../instructions/pin.ts";
import { defineMethod, type MethodTable } from "../opsock/methods.ts";
import { type EnvSource, envOf } from "./env.ts";

export function addInstructionsMethods(table: MethodTable, source: EnvSource): MethodTable {
  const instr = () => {
    const env = envOf(source);
    return {
      env: { ...env, push: env.config.boolean("channels.ntfy.enabled") },
      path: env.paths.instructions,
    };
  };
  table.set(
    "instructions.show",
    defineMethod({
      gate: "none",
      params: InstructionsShowParams,
      handle: (): InstructionsShowResult => {
        const { env, path } = instr();
        const v = showInstructions(env, path);
        return {
          hash: v.file.hash,
          text: v.file.text,
          pinned_hash: v.pinned.hash,
          pinned_text: v.pinned.text,
          pending_hash: v.pinned.pending_hash,
          versions: v.versions,
        };
      },
    }),
  );
  table.set(
    "instructions.confirm",
    defineMethod({
      gate: "ancestry",
      params: InstructionsConfirmParams,
      handle: (_ctx, p): InstructionsConfirmResult => {
        const { env, path } = instr();
        return confirmInstructions(env, path, p.hash);
      },
    }),
  );
  return table;
}

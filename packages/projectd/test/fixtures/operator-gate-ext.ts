// The operator extension (the real `createOperator`) in a pi that a thread's bash starts, for the ancestry gate test
// (03 §3.3, D90, D129). It points at the test's operator socket and logs every entry the extension draws to $GATE_LOG,
// because pi writes no session file before a model message and a gate test has no model.

import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { OperatorClient } from "@pp/cli/client";
import { createOperator } from "@pp/cli/operator";

export default function gateExtension(pi: ExtensionAPI): void {
  const log = process.env["GATE_LOG"] ?? "";
  const logged = new Proxy(pi, {
    get(target, prop) {
      if (prop === "appendEntry") {
        return (customType: string, data: unknown) => {
          appendFileSync(log, JSON.stringify({ customType, data }) + "\n");
          target.appendEntry(customType, data);
        };
      }
      const v = Reflect.get(target, prop) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
  createOperator(logged, {
    resolveProject: () => ({ id: "p1" }),
    connect: () => OperatorClient.connect({ socketPath: process.env["PP_SOCKET"] ?? "", client: "pp-pi/gate-test" }),
    cursorFile: () => join(process.env["GATE_DIR"] ?? "", "cursor"),
  });
}

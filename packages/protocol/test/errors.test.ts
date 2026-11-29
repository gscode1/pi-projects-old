import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ERROR_CODES, errorBody, PpError } from "../src/errors.ts";

/** Rows of the 04 §7.1 table: "| `E_A` / `E_B` | yes / no | meaning |". */
function docCatalogue(): Map<string, boolean> {
  const doc = readFileSync(new URL("../../../docs/design/04-interfaces.md", import.meta.url), "utf8");
  const section = doc.slice(doc.indexOf("### 7.1 Error codes"), doc.indexOf("### 7.2"));
  const out = new Map<string, boolean>();
  for (const line of section.split("\n")) {
    const cells = line.split("|").map((c) => c.trim());
    const codes = [...(cells[1] ?? "").matchAll(/`(E_[A-Z_]+)`/g)].map((m) => m[1] ?? "");
    if (codes.length === 0) continue;
    const retries = (cells[2] ?? "").split("/").map((r) => r.trim());
    codes.forEach((code, i) => {
      const r = retries[Math.min(i, retries.length - 1)];
      if (r !== "yes" && r !== "no") throw new Error(`bad retry cell for ${code}: ${cells[2]}`);
      out.set(code, r === "yes");
    });
  }
  return out;
}

describe("error catalogue (04 §7.1)", () => {
  it("has exactly the documented codes, each with the documented retryability", () => {
    const doc = docCatalogue();
    expect(doc.size).toBeGreaterThan(30);
    const code = Object.fromEntries(Object.entries(ERROR_CODES).map(([k, v]) => [k, v.retryable]));
    expect(code).toEqual(Object.fromEntries(doc));
  });

  it("fixes retryable per code", () => {
    expect(errorBody("E_STORE", "safe mode")).toEqual({ code: "E_STORE", message: "safe mode", retryable: true });
    const e = new PpError("E_CONFLICT", "other args", { op_id: "x" });
    expect(e.toBody()).toEqual({
      code: "E_CONFLICT",
      message: "other args",
      retryable: false,
      details: { op_id: "x" },
    });
  });
});

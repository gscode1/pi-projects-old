import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { FaultSpecError, parseFaultSpec, type FaultRule } from "../fault/spec.ts";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ hooks");

/** Test-build env hooks read at startup (04 §8.2).  */
export interface TestHooks {
  /** `PP_FAULT`: the parsed fault rules (04 §8.2); empty when unset. `main.ts` installs the driver. */
  faultRules: FaultRule[];
  /** `PP_BOOT_ID`: overrides the boot-id helper so T2 can simulate a reboot (FS-7, S17). */
  bootId: string | undefined;
  /** `PP_CLOCK=file:<path>`: the lockstep clock file (04 §8.1). */
  clockFile: string | undefined;
  /** `PP_TEST_EXTENSIONS`: resolved paths of the extra `-e` extensions for every child (04 §8.2). */
  testExtensions: string[];
  /** `PP_TEST_FAUX_DIR`: one pp-faux script per owner, staged into each agent dir before spawn (D78). */
  fauxDir: string | undefined;
  /** `PP_TEST_CHAOS_DIR`: one pp-chaos plan per owner, staged into each agent dir before spawn (D232). */
  chaosDir: string | undefined;
  /** `PP_TEST_FETCH_LOOPBACK=1`: `web_fetch` may also connect to 127.0.0.1, so an eval serves its page locally (D207). */
  fetchLoopback: boolean;
}

export class TestHookError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TestHookError";
  }
}

/** Extensions a test build knows by name; anything else must be an absolute path (a test fixture). */
const KNOWN_EXTENSIONS: Record<string, () => string> = {
  "pp-faux": () => fileURLToPath(import.meta.resolve("@pp/faux")),
  "pp-chaos": () => fileURLToPath(import.meta.resolve("@pp/chaos")),
};

function nonEmpty(v: string | undefined): string | undefined {
  return v === undefined || v === "" ? undefined : v;
}

/** Throws `TestHookError` on a malformed value; projectd exits 78 then. */
export function readTestHooks(env: Readonly<Record<string, string | undefined>>): TestHooks {
  const clock = nonEmpty(env["PP_CLOCK"]);
  let clockFile: string | undefined;
  if (clock !== undefined) {
    if (!clock.startsWith("file:") || !isAbsolute(clock.slice(5))) {
      throw new TestHookError(`PP_CLOCK must be file:<absolute path>, got ${JSON.stringify(clock)}`);
    }
    clockFile = clock.slice(5);
  }
  const testExtensions = (nonEmpty(env["PP_TEST_EXTENSIONS"]) ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "")
    .map((name) => {
      const known = KNOWN_EXTENSIONS[name];
      if (known !== undefined) return known();
      if (isAbsolute(name)) return name;
      throw new TestHookError(
        `PP_TEST_EXTENSIONS: unknown extension ${JSON.stringify(name)} (pp-faux, pp-chaos or a path)`,
      );
    });
  const fauxDir = nonEmpty(env["PP_TEST_FAUX_DIR"]);
  if (fauxDir !== undefined && !isAbsolute(fauxDir)) throw new TestHookError("PP_TEST_FAUX_DIR must be absolute");
  const chaosDir = nonEmpty(env["PP_TEST_CHAOS_DIR"]);
  if (chaosDir !== undefined && !isAbsolute(chaosDir)) throw new TestHookError("PP_TEST_CHAOS_DIR must be absolute");
  let faultRules: FaultRule[];
  try {
    faultRules = parseFaultSpec(env["PP_FAULT"] ?? "");
  } catch (e) {
    if (e instanceof FaultSpecError) throw new TestHookError(e.message);
    throw e;
  }
  const loopback = nonEmpty(env["PP_TEST_FETCH_LOOPBACK"]);
  if (loopback !== undefined && loopback !== "1") throw new TestHookError("PP_TEST_FETCH_LOOPBACK must be 1");
  return {
    bootId: nonEmpty(env["PP_BOOT_ID"]),
    clockFile,
    testExtensions,
    fauxDir,
    chaosDir,
    faultRules,
    fetchLoopback: loopback === "1",
  };
}

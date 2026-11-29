import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ hooks");

/** Test-build env hooks read at startup (04 §8.2). PP_CLOCK and PP_FAULT drivers arrive with M2 and M5. */
export interface TestHooks {
  /** `PP_BOOT_ID`: overrides the boot-id helper so T2 can simulate a reboot (FS-7, S17). */
  bootId: string | undefined;
}

export function readTestHooks(env: Readonly<Record<string, string | undefined>>): TestHooks {
  const bootId = env["PP_BOOT_ID"];
  return { bootId: bootId === undefined || bootId === "" ? undefined : bootId };
}

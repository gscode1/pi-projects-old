// Test fixture: how release code may reach pp-faux at all, a dynamic import inside `if (__PP_TEST__)` (04 §8.6).
// test/faux-release.test.ts bundles it with __PP_TEST__ false and true.
export async function loadFaux(): Promise<unknown> {
  if (__PP_TEST__) {
    return import("../../src/index.ts");
  }
  return undefined;
}

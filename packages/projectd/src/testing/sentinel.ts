// Every testing module calls `testModule("__pp_test_sentinel__ …")` at load. The literal is how `check:bundle` proves
// that no testing module reached the release bundle (04 §8.6); the call keeps it from being tree-shaken.

const loaded = new Set<string>();

export function testModule(tag: string): void {
  loaded.add(tag);
}

export function loadedTestModules(): string[] {
  return [...loaded];
}

testModule("__pp_test_sentinel__ sentinel");

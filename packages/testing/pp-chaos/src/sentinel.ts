// Every pp-chaos module calls `testModule("__pp_test_sentinel__ …")` at load, as pp-faux's do. The literal is how
// `check:bundle` proves no pp-chaos code reached a release bundle (04 §8.6); the call keeps it from being tree-shaken.

const loaded = new Set<string>();

export function testModule(tag: string): void {
  loaded.add(tag);
}

testModule("__pp_test_sentinel__ pp-chaos/sentinel");

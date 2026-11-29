// Every evals module calls `testModule("__pp_test_sentinel__ …")` at load, like projectd's testing modules: the harness
// is test-only (D53), and the literal is how `check:bundle` would catch it in a release bundle (04 §8.6).

const loaded = new Set<string>();

export function testModule(tag: string): void {
  loaded.add(tag);
}

testModule("__pp_test_sentinel__ evals/sentinel");

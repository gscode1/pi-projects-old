// M2-2: the ChildHost contract (child-host-contract.ts) run against FakeChildHost. LocalChildHost runs the same suite
// in child-host-contract.t2.test.ts (T2, #164: it spawns real shells and process groups).

import { childHostContract } from "./child-host-contract.ts";
import { fakeHarness } from "./host-harness.ts";

childHostContract([fakeHarness]);

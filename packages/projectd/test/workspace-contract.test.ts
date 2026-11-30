// M4-2: the WorkspaceProvider contract (workspace-contract.ts) run against FakeWorkspaceProvider. The real git fixture
// runs the same suite in workspace-contract.t2.test.ts (T2, #164: real git is most of this file's CPU).

import { workspaceContract } from "./workspace-contract.ts";
import { fakeHarness } from "./workspace-harness.ts";

workspaceContract([fakeHarness]);

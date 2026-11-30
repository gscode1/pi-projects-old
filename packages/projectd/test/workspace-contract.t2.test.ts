// M4-2: the WorkspaceProvider contract (workspace-contract.ts) run against LocalWorkspaceProvider, a real git fixture.
// T2 since #164; the fake runs the same suite in workspace-contract.test.ts (T1).

import { workspaceContract } from "./workspace-contract.ts";
import { localHarness } from "./workspace-harness.ts";

workspaceContract([localHarness]);

// Test-build helpers (04 §8.5, §8.6). Import only from tests, or inside `if (__PP_TEST__)`.
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ index");

export { FakeClock } from "./clock.ts";
export { FakeBackend, type FakeMethod, type FakeTraceEntry } from "./fake-backend.ts";
export { readTestHooks, type TestHooks } from "./hooks.ts";
export { FakeChildHost, type FakeChildEnds, type FakeSignalEntry } from "./fake-child-host.ts";
export { FakeWorkspaceProvider, type FakeWorkspaceCall, type FakeWorkspaceMethod } from "./fake-workspace-provider.ts";
export { createTestProject, FAUX_MODEL, type ModelRole, type TestProject, type TestProjectConfig } from "./project.ts";
export { gitIn, startVerbDaemon, type DoneThread, type VerbDaemon, type VerbDaemonOptions } from "./verb-daemon.ts";

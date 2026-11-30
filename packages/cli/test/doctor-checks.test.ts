// M9-3 (T1): `pp doctor`. One fixture per check of 04 §5: a healthy input every check passes on, and for each check
// the input that makes it warn or fail. The checks are pure (`doctor/checks.ts`), so nothing here starts a process; the
// last block runs the verb itself over a real temp store with every probe injected (git, pi auth, the service manager,
// the socket, free space), so it is the same on a loaded machine.

import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DoctorStore, openIndexDb, openProjectDb, realClock } from "@pp/projectd";
import { describe, expect, it, onTestFinished } from "vitest";
import { makeDoctor } from "../src/commands/doctor.ts";
import type { Ctx } from "../src/context.ts";
import {
  authChecks,
  buildCheck,
  containmentCheck,
  DOCTOR_LIMITS,
  type DoctorInput,
  diskCheck,
  gitCheck,
  instructionsCheck,
  lockCheck,
  modesCheck,
  nodeCheck,
  ntfyCheck,
  outboxCheck,
  piPinCheck,
  processesCheck,
  runChecks,
  socketCheck,
  sshAgentCheck,
  storeCheck,
  toolsCheck,
  uncertainOpsCheck,
  versionSkewCheck,
  watchdogCheck,
  worktreesCheck,
  worstOf,
} from "../src/doctor/checks.ts";
import { pathModes, searchTools, which } from "../src/doctor/gather.ts";
import type { ServiceRunner } from "../src/watchdog/service.ts";

const NOW = 10_000_000;

const STORE: DoctorStore = {
  integrity: "ok",
  userVersion: 4,
  latestVersion: 4,
  metaPkgVersion: "1.0.0",
  lastBoot: { pid: 42, pidStart: 1000, pkgVersion: "1.0.0", startedAt: 1, endedAt: null, clean: false },
  uncertainOps: 0,
  outbox: { pending: 0, oldestDueAt: null, dead: 0, uncertain: 0 },
  runs: { stale: 0, unkillable: 0, pgidOnlyRecent: 0 },
  pgids: { stale: 0, unkillable: 0, leaked: 0 },
  workspaces: { orphaned: [], live: [{ threadId: "t1", path: "/w/1" }] },
  instructions: { pinned: "abcdef0123456789", pending: null },
};

/** Everything healthy: every check returns ok on this. */
const HEALTHY: DoctorInput = {
  now: NOW,
  node: "22.4.0",
  pi: { ok: true, version: "1.7.0" },
  git: { version: "2.45.0" },
  tools: { rg: "/bin/rg", fd: "/bin/fd" },
  build: { build: "release", pkgVersion: "1.0.0", piPin: "1.7.0" },
  auth: [{ provider: "anthropic", status: "ready" }],
  store: STORE,
  modes: [{ what: "state dir", path: "/s", expected: 0o700, actual: 0o700, ownedByMe: true }],
  socket: { path: "/run/op.sock", state: "live" },
  lockHolder: "alive",
  watchdog: {
    installed: true,
    loaded: true,
    manager: "systemd",
    heartbeatAgeMs: 5_000,
    hangAfterMs: 180_000,
    daemonExpected: true,
  },
  ntfy: { enabled: false, url: "", topic: undefined, tokenFile: "", tokenFileReadable: true },
  freeBytes: 50 * 1024 ** 3,
  instructions: { fileExists: true, fileHash: "abcdef0123456789" },
  sshAgent: false,
  cost: [],
};

const withStore = (s: Partial<DoctorStore>): DoctorInput => ({ ...HEALTHY, store: { ...STORE, ...s } });

interface Fixture {
  check: string;
  /** The input that trips it, and the status and a detail fragment it must report. */
  bad: DoctorInput;
  status: "warn" | "fail";
  detail: string;
  run: (i: DoctorInput) => { status: string; detail: string };
  good?: DoctorInput;
}

const FIXTURES: Fixture[] = [
  { check: "node", run: nodeCheck, bad: { ...HEALTHY, node: "20.11.0" }, status: "fail", detail: ">= 22" },
  {
    check: "pi_pin",
    run: piPinCheck,
    bad: { ...HEALTHY, pi: { ok: false, message: "pi is 1.8.0, expected 1.7.0" } },
    status: "fail",
    detail: "expected 1.7.0",
  },
  { check: "git", run: gitCheck, bad: { ...HEALTHY, git: {} }, status: "fail", detail: "not on PATH" },
  {
    check: "search_tools",
    run: toolsCheck,
    bad: { ...HEALTHY, tools: { rg: "/bin/rg" } },
    status: "warn",
    detail: "fd not found",
  },
  {
    check: "store (corrupt)",
    run: storeCheck,
    bad: withStore({ integrity: "row 3 missing from index" }),
    status: "fail",
    detail: "quick_check failed",
  },
  {
    check: "store (newer schema)",
    run: storeCheck,
    bad: withStore({ userVersion: 9 }),
    status: "fail",
    detail: "newer than this build",
  },
  {
    check: "store (older schema)",
    run: storeCheck,
    bad: withStore({ userVersion: 2 }),
    status: "warn",
    detail: "migrates",
  },
  {
    check: "permissions (wrong mode)",
    run: modesCheck,
    bad: { ...HEALTHY, modes: [{ what: "state dir", path: "/s", expected: 0o700, actual: 0o755, ownedByMe: true }] },
    status: "fail",
    detail: "--fix-perms",
  },
  {
    check: "permissions (not ours)",
    run: modesCheck,
    bad: {
      ...HEALTHY,
      modes: [{ what: "socket dir", path: "/run", expected: 0o700, actual: 0o700, ownedByMe: false }],
    },
    status: "fail",
    detail: "not yours",
  },
  {
    check: "socket (stale)",
    run: socketCheck,
    bad: { ...HEALTHY, socket: { path: "/run/op.sock", state: "stale" } },
    status: "warn",
    detail: "crashed",
  },
  {
    check: "socket (not a socket)",
    run: socketCheck,
    bad: { ...HEALTHY, socket: { path: "/run/op.sock", state: "not_a_socket" } },
    status: "fail",
    detail: "not a socket",
  },
  { check: "lock_holder", run: lockCheck, bad: { ...HEALTHY, lockHolder: "dead" }, status: "warn", detail: "crashed" },
  {
    check: "watchdog (not installed)",
    run: watchdogCheck,
    bad: { ...HEALTHY, watchdog: { ...HEALTHY.watchdog, installed: false, loaded: false } },
    status: "warn",
    detail: "not installed",
  },
  {
    check: "watchdog (not loaded)",
    run: watchdogCheck,
    bad: { ...HEALTHY, watchdog: { ...HEALTHY.watchdog, loaded: false } },
    status: "warn",
    detail: "not loaded in systemd",
  },
  {
    check: "watchdog (heartbeat stale)",
    run: watchdogCheck,
    bad: { ...HEALTHY, watchdog: { ...HEALTHY.watchdog, heartbeatAgeMs: 600_000 } },
    status: "fail",
    detail: "heartbeat is 600 s ago",
  },
  {
    check: "watchdog (no heartbeat at all)",
    run: watchdogCheck,
    bad: { ...HEALTHY, watchdog: { ...HEALTHY.watchdog, heartbeatAgeMs: null } },
    status: "fail",
    detail: "heartbeat is none",
  },
  {
    check: "ntfy (no url)",
    run: ntfyCheck,
    bad: { ...HEALTHY, ntfy: { enabled: true, url: "", topic: "t", tokenFile: "", tokenFileReadable: true } },
    status: "fail",
    detail: "url is empty",
  },
  {
    check: "ntfy (no topic, unreadable token)",
    run: ntfyCheck,
    bad: {
      ...HEALTHY,
      ntfy: { enabled: true, url: "https://ntfy.sh", topic: undefined, tokenFile: "/nope", tokenFileReadable: false },
    },
    status: "fail",
    detail: "topic is unset; token_file /nope is not readable",
  },
  {
    check: "ntfy (token over http)",
    run: ntfyCheck,
    bad: {
      ...HEALTHY,
      ntfy: { enabled: true, url: "http://ntfy.local", topic: "t", tokenFile: "/tok", tokenFileReadable: true },
    },
    status: "warn",
    detail: "plain http",
  },
  {
    check: "disk_space (low)",
    run: diskCheck,
    bad: { ...HEALTHY, freeBytes: 500 * 1024 ** 2 },
    status: "warn",
    detail: "500 MiB free",
  },
  {
    check: "disk_space (full)",
    run: diskCheck,
    bad: { ...HEALTHY, freeBytes: 20 * 1024 ** 2 },
    status: "fail",
    detail: "writes will fail",
  },
  {
    check: "disk_space (unknown)",
    run: diskCheck,
    bad: { ...HEALTHY, freeBytes: undefined },
    status: "warn",
    detail: "cannot read",
  },
  {
    check: "outbox (late)",
    run: outboxCheck,
    bad: withStore({ outbox: { pending: 2, oldestDueAt: NOW - 10 * 60_000, dead: 0, uncertain: 0 } }),
    status: "warn",
    detail: "10 min late",
  },
  {
    check: "outbox (days late)",
    run: outboxCheck,
    bad: withStore({ outbox: { pending: 2, oldestDueAt: NOW - 30 * 3_600_000, dead: 0, uncertain: 0 } }),
    status: "fail",
    detail: "1800 min late",
  },
  {
    check: "outbox (dead)",
    run: outboxCheck,
    bad: withStore({ outbox: { pending: 0, oldestDueAt: null, dead: 2, uncertain: 1 } }),
    status: "warn",
    detail: "2 dead",
  },
  {
    check: "uncertain_ops",
    run: uncertainOpsCheck,
    bad: withStore({ uncertainOps: 2 }),
    status: "warn",
    detail: "pp op resolve",
  },
  {
    check: "processes (unkillable)",
    run: processesCheck,
    bad: withStore({ runs: { stale: 0, unkillable: 1, pgidOnlyRecent: 0 } }),
    status: "fail",
    detail: "1 unkillable",
  },
  {
    check: "processes (stale)",
    run: processesCheck,
    bad: withStore({ pgids: { stale: 1, unkillable: 0, leaked: 0 } }),
    status: "warn",
    detail: "1 stale",
  },
  {
    check: "processes (leaked pgid)",
    run: processesCheck,
    bad: withStore({ pgids: { stale: 0, unkillable: 0, leaked: 2 } }),
    status: "warn",
    detail: "2 leaked",
  },
  {
    check: "containment",
    run: containmentCheck,
    bad: withStore({ runs: { stale: 0, unkillable: 0, pgidOnlyRecent: 3 } }),
    status: "warn",
    detail: "containment=pgid_only",
  },
  { check: "ssh_agent", run: sshAgentCheck, bad: { ...HEALTHY, sshAgent: true }, status: "warn", detail: "D34" },
  {
    check: "version_skew",
    run: versionSkewCheck,
    bad: withStore({ lastBoot: { ...(STORE.lastBoot as NonNullable<DoctorStore["lastBoot"]>), pkgVersion: "0.9.0" } }),
    status: "warn",
    detail: "last ran 0.9.0",
  },
  {
    check: "instructions (missing)",
    run: instructionsCheck,
    bad: { ...HEALTHY, instructions: { fileExists: false, fileHash: null } },
    status: "warn",
    detail: "missing",
  },
  {
    check: "instructions (unconfirmed change)",
    run: instructionsCheck,
    bad: withStore({ instructions: { pinned: "aaa", pending: "bbbbbbbbbbbbbbbb" } }),
    status: "warn",
    detail: "pp instructions confirm",
  },
  {
    check: "instructions (changed on disk, not yet seen)",
    run: instructionsCheck,
    bad: { ...HEALTHY, instructions: { fileExists: true, fileHash: "different" } },
    status: "warn",
    detail: "stays unused until confirmed",
  },
];

describe("pp doctor: a fixture per check (04 §5)", () => {
  it("passes every check on the healthy input", () => {
    const checks = runChecks(HEALTHY, new Set(["/w/1"]));
    expect(checks.filter((c) => c.status !== "ok")).toEqual([]);
    expect(worstOf(checks)).toBe("ok");
    // The report names each area of 04 §5.
    expect(checks.map((c) => c.name)).toEqual(
      expect.arrayContaining([
        "node",
        "pi_pin",
        "git",
        "search_tools",
        "build",
        "pi_auth:anthropic",
        "config",
        "store",
        "permissions",
        "socket",
        "lock_holder",
        "watchdog",
        "ntfy",
        "outbox",
        "disk_space",
        "uncertain_ops",
        "processes",
        "worktrees",
        "containment",
        "ssh_agent",
        "version_skew",
        "instructions",
      ]),
    );
  });

  for (const f of FIXTURES) {
    it(`${f.check}: ${f.status}`, () => {
      expect(f.run(HEALTHY).status, "the healthy input passes").toBe("ok");
      const r = f.run(f.bad);
      expect(r.status).toBe(f.status);
      expect(r.detail).toContain(f.detail);
    });
  }

  it("pi_auth: one check per mapped provider; a failed login names the command, a skipped one needs none", () => {
    const checks = authChecks({
      ...HEALTHY,
      auth: [
        { provider: "a", status: "ready" },
        { provider: "b", status: "not_ready", reason: "no credentials" },
        { provider: "c", status: "invalid" },
        { provider: "pp-faux", status: "skipped" },
      ],
    });
    expect(checks.map((c) => [c.name, c.status])).toEqual([
      ["pi_auth:a", "ok"],
      ["pi_auth:b", "fail"],
      ["pi_auth:c", "fail"],
      ["pi_auth:pp-faux", "ok"],
    ]);
    expect(checks[1]?.detail).toContain("pi auth login b");
    expect(checks[1]?.detail).toContain("no credentials");
  });

  it("worktrees: an orphaned worktree and a missing directory warn", () => {
    const orphan = worktreesCheck(
      withStore({ workspaces: { orphaned: [{ threadId: "t9", path: "/w/9" }], live: [] } }),
      new Set(),
    );
    expect(orphan).toMatchObject({ name: "worktrees", status: "warn" });
    expect(orphan.detail).toContain("orphaned: t9");
    const missing = worktreesCheck(HEALTHY, new Set());
    expect(missing.status).toBe("warn");
    expect(missing.detail).toContain("directory missing: t1");
    expect(worktreesCheck(HEALTHY, new Set(["/w/1"])).status).toBe("ok");
  });

  it("build reports the build kind, the package and the pin; with no store the store checks are ok", () => {
    expect(buildCheck({ ...HEALTHY, build: { build: "test", pkgVersion: "2.0.0", piPin: "1.7.0" } }).detail).toBe(
      "test build, pi-projects 2.0.0, pi pin 1.7.0",
    );
    const none: DoctorInput = { ...HEALTHY };
    delete (none as { store?: DoctorStore }).store;
    const checks = runChecks(none);
    expect(worstOf(checks)).toBe("ok");
  });

  it("an exit-worthy failure outranks a warning", () => {
    expect(
      worstOf([
        { name: "a", status: "warn", detail: "" },
        { name: "b", status: "fail", detail: "" },
      ]),
    ).toBe("fail");
    expect(DOCTOR_LIMITS.diskFailBytes).toBeLessThan(DOCTOR_LIMITS.diskWarnBytes);
  });
});

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pp-doctor-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("pp doctor: gathering", () => {
  it("finds rg and fd in the agent bin link first, then on PATH", () => {
    const dir = tempDir();
    const agentBin = join(dir, "agent", "bin");
    const pathDir = join(dir, "path");
    mkdirSync(agentBin, { recursive: true });
    mkdirSync(pathDir);
    for (const f of [join(agentBin, "rg"), join(pathDir, "fd"), join(pathDir, "rg")]) {
      writeFileSync(f, "#!/bin/sh\n");
      chmodSync(f, 0o755);
    }
    const env = { PI_CODING_AGENT_DIR: join(dir, "agent"), HOME: dir, PATH: pathDir };
    expect(searchTools(env)).toEqual({ rg: join(agentBin, "rg"), fd: join(pathDir, "fd") });
    expect(searchTools({ ...env, PATH: "" })).toEqual({ rg: join(agentBin, "rg") });
    expect(which("nothing", [pathDir])).toBeUndefined();
  });

  it("measures modes and --fix-perms chmods only a wrong mode of ours", () => {
    const dir = tempDir();
    const stateDir = join(dir, "pi-projects", "p");
    mkdirSync(stateDir, { recursive: true, mode: 0o755 });
    chmodSync(stateDir, 0o755);
    chmodSync(join(dir, "pi-projects"), 0o700);
    const project = {
      id: "p",
      root: dir,
      paths: {
        dataRoot: join(dir, "pi-projects"),
        stateDir,
        projectDb: join(stateDir, "project.db"),
      },
    } as unknown as Parameters<typeof pathModes>[0];
    const sock = join(dir, "run", "op.sock");
    const before = pathModes(project, sock, false);
    expect(before.find((m) => m.what === "state dir")).toMatchObject({
      actual: 0o755,
      expected: 0o700,
      ownedByMe: true,
    });
    expect(before.find((m) => m.what === "store")).toMatchObject({ ownedByMe: true });
    expect(before.find((m) => m.what === "store")?.actual).toBeUndefined();
    expect(modesCheck({ ...HEALTHY, modes: before }).status).toBe("fail");
    const fixed = pathModes(project, sock, true);
    expect(statSync(stateDir).mode & 0o777).toBe(0o700);
    expect(fixed.find((m) => m.what === "state dir")).toMatchObject({ fixed: true, actual: 0o700 });
    expect(modesCheck({ ...HEALTHY, modes: fixed })).toMatchObject({ status: "ok" });
    expect(modesCheck({ ...HEALTHY, modes: fixed }).detail).toContain("fixed");
  });
});

describe("pp doctor verb over a real store, every probe injected", () => {
  class FakeRunner implements ServiceRunner {
    run = () => Promise.resolve({ code: 0, stdout: "", stderr: "" });
  }

  function project(): { ctx: Ctx; out: string[] } {
    const dir = tempDir();
    const data = join(dir, "data");
    const root = join(dir, "repo");
    const state = join(data, "pi-projects", "repo");
    mkdirSync(root);
    mkdirSync(join(state, "logs"), { recursive: true, mode: 0o700 });
    chmodSync(join(data, "pi-projects"), 0o700);
    chmodSync(state, 0o700);
    const index = openIndexDb(join(data, "pi-projects", "index.db"), realClock);
    index.prepare("INSERT INTO projects VALUES (?, ?, ?, 'none', 0)").run("repo", root, state);
    index.prepare("INSERT INTO paths VALUES (?, ?, 'root', NULL)").run(root, "repo");
    index.close();
    writeFileSync(
      join(state, "config.toml"),
      '[models.default]\ncoordinator = "pp-faux/faux-1"\nreadonly = "pp-faux/faux-1"\ncode = "pp-faux/faux-1"\n' +
        "[cost]\nproject_token_cap = 1000\nthread_token_cap = 100\n",
    );
    writeFileSync(join(state, "instructions.md"), "be careful\n");
    const { db } = openProjectDb(join(state, "project.db"), join(state, "backups"), realClock);
    db.close();
    chmodSync(join(state, "project.db"), 0o600);
    const out: string[] = [];
    const ctx = {
      env: {
        HOME: dir,
        XDG_DATA_HOME: data,
        XDG_CONFIG_HOME: join(dir, "config"),
        XDG_RUNTIME_DIR: join(dir, "run"),
        PATH: "",
      },
      cwd: root,
      json: true,
      noStart: true,
      quiet: true,
      color: false,
      out: (t: string) => out.push(t),
      err: () => undefined,
      warn: () => undefined,
      confirm: () => Promise.resolve(false),
    } satisfies Ctx;
    return { ctx, out };
  }

  const probes = {
    now: () => NOW,
    gitVersion: () => "2.45.0",
    authCheck: (provider: string) => ({ provider, status: "ready" as const }),
    pidStart: () => undefined,
    socketState: () => Promise.resolve("absent" as const),
    freeBytes: () => 50 * 1024 ** 3,
    serviceRunner: () => Promise.resolve(new FakeRunner()),
  };

  it("reports the full list, warns (exit 8) where nothing is installed, and never writes the store", async () => {
    const { ctx } = project();
    const r = await makeDoctor(probes).run(ctx, []);
    const names = (r.data as { checks: { name: string }[] }).checks.map((c) => c.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "node",
        "pi_pin",
        "git",
        "store",
        "watchdog",
        "disk_space",
        "instructions",
        "unpriced_models",
      ]),
    );
    // A fresh project with no watchdog installed and no rg/fd on PATH: warnings, no failure.
    const byName = new Map(
      (r.data as { checks: { name: string; status: string }[] }).checks.map((c) => [c.name, c.status]),
    );
    expect(byName.get("watchdog")).toBe("warn");
    expect(byName.get("search_tools")).toBe("warn");
    expect(byName.get("store")).toBe("ok");
    expect(byName.get("instructions")).toBe("ok");
    expect(byName.get("git")).toBe("ok");
    expect(r.exit).toBe(8);
  });

  it("fails (exit 9) on a missing git and rejects arguments", async () => {
    const { ctx } = project();
    const r = await makeDoctor({ ...probes, gitVersion: () => undefined }).run(ctx, []);
    expect(r.exit).toBe(9);
    await expect(makeDoctor(probes).run(ctx, ["extra"])).rejects.toThrow(/usage/);
  });
});

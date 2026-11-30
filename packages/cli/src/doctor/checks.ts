// The checks of `pp doctor` (04 §5) as pure functions over a `DoctorInput` snapshot. `gather.ts` fills the snapshot
// from the machine (every probe injectable); nothing here touches the filesystem, a process or the clock, so each check
// has a fixture in the tests: one that passes and one per way it can fail.

import type { DoctorStore } from "@pp/projectd";

export type CheckStatus = "ok" | "warn" | "fail";

export interface Check {
  name: string;
  status: CheckStatus;
  detail: string;
}

const ok = (name: string, detail: string): Check => ({ name, status: "ok", detail });
const warn = (name: string, detail: string): Check => ({ name, status: "warn", detail });
const fail = (name: string, detail: string): Check => ({ name, status: "fail", detail });

/** Thresholds, named so the tests and 04 §5 say the same numbers. */
export const DOCTOR_LIMITS = {
  minNodeMajor: 22,
  diskWarnBytes: 1024 ** 3,
  diskFailBytes: 100 * 1024 ** 2,
  outboxLagWarnMs: 5 * 60_000,
  outboxLagFailMs: 24 * 3_600_000,
} as const;

export interface PathMode {
  /** What the path is, for the message. */
  what: string;
  path: string;
  expected: number;
  /** undefined: the path does not exist (not a failure: projectd creates it). */
  actual?: number;
  /** false: owned by another uid, or a symlink. */
  ownedByMe: boolean;
  /** `--fix-perms` changed it to `expected`. */
  fixed?: boolean;
}

export interface DoctorInput {
  now: number;
  node: string;
  /** The bundled pi: its version, or why it is not the pin. */
  pi: { ok: true; version: string } | { ok: false; message: string };
  git: { version?: string };
  /** Where `rg` and `fd` resolve from (the agent `bin` link, then PATH); undefined when they do not. */
  tools: { rg?: string; fd?: string };
  build: { build: "release" | "test"; pkgVersion: string; piPin: string };
  /** One result per mapped provider (`pi auth check`); `skipped` for a provider that needs no auth. */
  auth: { provider: string; status: "ready" | "not_ready" | "invalid" | "skipped"; reason?: string }[];
  /** undefined: no store yet (projectd never ran). */
  store?: DoctorStore;
  modes: PathMode[];
  socket: { path: string; state: "live" | "stale" | "absent" | "not_a_socket" };
  /** The pid of the newest unended boot, when it is the live projectd (pid and start time both match). */
  lockHolder: "alive" | "dead" | "none";
  watchdog: {
    installed: boolean;
    loaded: boolean;
    manager: string;
    heartbeatAgeMs: number | null;
    hangAfterMs: number;
    /** projectd is expected to run: its newest boot did not end cleanly. */
    daemonExpected: boolean;
  };
  ntfy: { enabled: boolean; url: string; topic: string | undefined; tokenFile: string; tokenFileReadable: boolean };
  freeBytes: number | undefined;
  instructions: { fileExists: boolean; fileHash: string | null };
  /** `threads.ssh_agent`. */
  sshAgent: boolean;
  /** The cost checks of 01 §7 (D7), computed by `costChecks`. */
  cost: Check[];
}

const mib = (b: number): string => `${Math.round(b / 1024 ** 2)} MiB`;
const mode = (m: number): string => m.toString(8).padStart(3, "0");

export function nodeCheck(i: DoctorInput): Check {
  const major = Number(i.node.split(".")[0]);
  return Number.isInteger(major) && major >= DOCTOR_LIMITS.minNodeMajor
    ? ok("node", `node ${i.node}`)
    : fail("node", `node ${i.node}; pi-projects needs node >= ${DOCTOR_LIMITS.minNodeMajor}`);
}

export function piPinCheck(i: DoctorInput): Check {
  return i.pi.ok
    ? ok("pi_pin", `pi ${i.pi.version} (the pin)`)
    : fail("pi_pin", `${i.pi.message}; reinstall pi-projects, children would not start`);
}

export function gitCheck(i: DoctorInput): Check {
  return i.git.version === undefined
    ? fail("git", "git is not on PATH; worktrees, snapshots and deliver need it")
    : ok("git", `git ${i.git.version}`);
}

export function toolsCheck(i: DoctorInput): Check {
  const missing = (["rg", "fd"] as const).filter((t) => i.tools[t] === undefined);
  return missing.length === 0
    ? ok("search_tools", `rg ${i.tools.rg ?? ""}, fd ${i.tools.fd ?? ""}`)
    : warn(
        "search_tools",
        `${missing.join(", ")} not found in the agent bin link or on PATH; children run --offline, so pi's grep/find tool fails instead of downloading it (D80)`,
      );
}

export function buildCheck(i: DoctorInput): Check {
  const { build, pkgVersion, piPin } = i.build;
  return ok("build", `${build} build, pi-projects ${pkgVersion}, pi pin ${piPin}`);
}

export function authChecks(i: DoctorInput): Check[] {
  return i.auth.map((a) => {
    const name = `pi_auth:${a.provider}`;
    if (a.status === "ready" || a.status === "skipped") {
      return ok(name, a.status === "skipped" ? "needs no login" : "logged in");
    }
    const why = a.reason === undefined ? "" : ` (${a.reason})`;
    return fail(name, `${a.status}${why}; run pi auth login ${a.provider} in a terminal`);
  });
}

export function storeCheck(i: DoctorInput): Check {
  const s = i.store;
  if (s === undefined) return ok("store", "no store yet; projectd creates it on first start");
  if (s.integrity !== "ok")
    return fail("store", `quick_check failed: ${s.integrity}; restore a backup from the state dir`);
  if (s.userVersion > s.latestVersion) {
    return fail(
      "store",
      `schema v${s.userVersion} is newer than this build (v${s.latestVersion}); upgrade pi-projects`,
    );
  }
  if (s.userVersion < s.latestVersion) {
    return warn(
      "store",
      `schema v${s.userVersion}; the next projectd start migrates it to v${s.latestVersion} (with a backup)`,
    );
  }
  return ok("store", `integrity ok, schema v${s.userVersion}`);
}

export function modesCheck(i: DoctorInput): Check {
  const bad = i.modes.filter((m) => m.actual !== undefined && (!m.ownedByMe || m.actual !== m.expected));
  const fixed = i.modes.filter((m) => m.fixed === true);
  if (bad.length === 0) {
    return ok(
      "permissions",
      fixed.length === 0
        ? "state dirs, store files and socket have the expected modes"
        : `fixed: ${fixed.map((m) => m.path).join(", ")}`,
    );
  }
  const notMine = bad.filter((m) => !m.ownedByMe);
  const lines = bad.map((m) =>
    m.ownedByMe
      ? `${m.what} ${m.path} is ${mode(m.actual ?? 0)}, expected ${mode(m.expected)}`
      : `${m.what} ${m.path} is not yours or is a symlink`,
  );
  // Another owner or a symlink cannot be fixed by chmod: that is a failure; a wrong mode alone is one `--fix-perms` away.
  return notMine.length > 0
    ? fail("permissions", lines.join("; "))
    : fail("permissions", `${lines.join("; ")}; run pp doctor --fix-perms`);
}

export function socketCheck(i: DoctorInput): Check {
  const { state, path } = i.socket;
  if (state === "live") return ok("socket", `projectd answers on ${path}`);
  if (state === "absent") return ok("socket", "projectd is not running (no socket)");
  if (state === "stale")
    return warn("socket", `${path} is a leftover from a crashed projectd; the next start removes it`);
  return fail("socket", `${path} exists and is not a socket; projectd refuses to start on it`);
}

export function lockCheck(i: DoctorInput): Check {
  const boot = i.store?.lastBoot ?? null;
  if (boot === null || boot.endedAt !== null) return ok("lock_holder", "no projectd holds the instance lock");
  if (i.lockHolder === "alive") return ok("lock_holder", `projectd pid ${boot.pid} holds the instance lock`);
  return warn(
    "lock_holder",
    `the last boot (pid ${boot.pid}) never ended and is gone: projectd crashed; the next start runs recovery`,
  );
}

export function watchdogCheck(i: DoctorInput): Check {
  const w = i.watchdog;
  if (!w.installed)
    return warn("watchdog", "not installed: a hung projectd would not be restarted; run pp watchdog install");
  if (!w.loaded) return warn("watchdog", `installed but not loaded in ${w.manager}; run pp watchdog install`);
  if (w.daemonExpected && (w.heartbeatAgeMs === null || w.heartbeatAgeMs > w.hangAfterMs)) {
    const age = w.heartbeatAgeMs === null ? "none" : `${Math.round(w.heartbeatAgeMs / 1000)} s ago`;
    return fail(
      "watchdog",
      `projectd should be running but its heartbeat is ${age} (hang_after ${Math.round(w.hangAfterMs / 1000)} s)`,
    );
  }
  return ok("watchdog", `installed and loaded (${w.manager})`);
}

export function ntfyCheck(i: DoctorInput): Check {
  const n = i.ntfy;
  if (!n.enabled) return ok("ntfy", "disabled");
  const problems: string[] = [];
  if (n.url === "") problems.push("channels.ntfy.url is empty");
  else if (!/^https?:\/\//.test(n.url)) problems.push("channels.ntfy.url is not an http(s) URL");
  if (n.topic === undefined || n.topic === "") problems.push("channels.ntfy.topic is unset");
  if (n.tokenFile !== "" && !n.tokenFileReadable) problems.push(`token_file ${n.tokenFile} is not readable`);
  if (problems.length > 0) return fail("ntfy", `${problems.join("; ")}; pushes would not be sent`);
  if (n.url.startsWith("http://") && n.tokenFile !== "") {
    return warn("ntfy", "the access token goes over plain http");
  }
  return ok("ntfy", n.tokenFile === "" ? "enabled, no token (a private server)" : "enabled with a token file");
}

export function diskCheck(i: DoctorInput): Check {
  if (i.freeBytes === undefined) return warn("disk_space", "cannot read the free space of the state dir");
  if (i.freeBytes < DOCTOR_LIMITS.diskFailBytes) {
    return fail(
      "disk_space",
      `${mib(i.freeBytes)} free: below ${mib(DOCTOR_LIMITS.diskFailBytes)}, writes will fail (safe mode)`,
    );
  }
  if (i.freeBytes < DOCTOR_LIMITS.diskWarnBytes) return warn("disk_space", `${mib(i.freeBytes)} free`);
  return ok("disk_space", `${mib(i.freeBytes)} free`);
}

export function outboxCheck(i: DoctorInput): Check {
  const o = i.store?.outbox;
  if (o === undefined) return ok("outbox", "empty");
  const lag = o.oldestDueAt === null ? 0 : Math.max(0, i.now - o.oldestDueAt);
  const notes = [
    ...(o.dead > 0 ? [`${o.dead} dead (gave up after 24 h)`] : []),
    ...(o.uncertain > 0 ? [`${o.uncertain} uncertain`] : []),
  ];
  if (lag >= DOCTOR_LIMITS.outboxLagFailMs)
    return fail("outbox", `the oldest pending send is ${Math.round(lag / 60_000)} min late`);
  if (lag >= DOCTOR_LIMITS.outboxLagWarnMs || notes.length > 0) {
    const late =
      lag >= DOCTOR_LIMITS.outboxLagWarnMs ? [`oldest pending send ${Math.round(lag / 60_000)} min late`] : [];
    return warn("outbox", [...late, ...notes].join("; "));
  }
  return ok("outbox", `${o.pending} pending, none late`);
}

export function uncertainOpsCheck(i: DoctorInput): Check {
  const n = i.store?.uncertainOps ?? 0;
  return n === 0
    ? ok("uncertain_ops", "none")
    : warn(
        "uncertain_ops",
        `${n} operation(s) with an unknown effect; resolve each with pp op resolve <op> --done|--not-done`,
      );
}

export function processesCheck(i: DoctorInput): Check {
  const s = i.store;
  if (s === undefined) return ok("processes", "no runs yet");
  const unkillable = s.runs.unkillable + s.pgids.unkillable;
  if (unkillable > 0) {
    return fail("processes", `${unkillable} unkillable run/process group(s); kill them by hand, then pp run forget`);
  }
  const stale = s.runs.stale + s.pgids.stale;
  if (stale > 0 || s.pgids.leaked > 0) {
    return warn(
      "processes",
      `${stale} stale and ${s.pgids.leaked} leaked process group(s); startup recovery reaps them`,
    );
  }
  return ok("processes", "no stale, unkillable or leaked process groups");
}

export function worktreesCheck(i: DoctorInput, existing: ReadonlySet<string>): Check {
  const s = i.store;
  if (s === undefined) return ok("worktrees", "none");
  const orphaned = s.workspaces.orphaned.map((w) => `${w.threadId} (${w.path})`);
  const missing = s.workspaces.live.filter((w) => !existing.has(w.path)).map((w) => `${w.threadId} (${w.path})`);
  if (orphaned.length === 0 && missing.length === 0) return ok("worktrees", "every worktree is in use and present");
  return warn(
    "worktrees",
    [
      ...(orphaned.length > 0 ? [`orphaned: ${orphaned.join(", ")}`] : []),
      ...(missing.length > 0 ? [`directory missing: ${missing.join(", ")}`] : []),
    ].join("; "),
  );
}

export function containmentCheck(i: DoctorInput): Check {
  const n = i.store?.runs.pgidOnlyRecent ?? 0;
  return n === 0
    ? ok("containment", "no recent run fell back to process-group containment")
    : warn(
        "containment",
        `${n} run(s) in the last 7 days had containment=pgid_only (no cgroup scope): a child that escapes its process group is not contained`,
      );
}

export function sshAgentCheck(i: DoctorInput): Check {
  return i.sshAgent
    ? warn("ssh_agent", "threads.ssh_agent=true: code threads can use your SSH agent and push by themselves (D34)")
    : ok("ssh_agent", "off");
}

export function versionSkewCheck(i: DoctorInput): Check {
  const boot = i.store?.lastBoot;
  const stored = boot?.pkgVersion ?? i.store?.metaPkgVersion ?? null;
  if (stored === null) return ok("version_skew", `pp ${i.build.pkgVersion}`);
  return stored === i.build.pkgVersion
    ? ok("version_skew", `pp and projectd are both ${stored}`)
    : warn(
        "version_skew",
        `pp is ${i.build.pkgVersion} but the project's projectd last ran ${stored}; restart projectd (pp daemon restart)`,
      );
}

export function instructionsCheck(i: DoctorInput): Check {
  const ins = i.instructions;
  const pinned = i.store?.instructions;
  if (!ins.fileExists) {
    return warn("instructions", "instructions.md is missing; children get an empty project instructions section");
  }
  if (pinned?.pending != null) {
    return warn(
      "instructions",
      `an unconfirmed change (${pinned.pending.slice(0, 12)}) is waiting: pp instructions show, then pp instructions confirm`,
    );
  }
  if (pinned?.pinned != null && ins.fileHash !== null && ins.fileHash !== pinned.pinned) {
    return warn(
      "instructions",
      "instructions.md differs from the pinned text and projectd has not seen it yet; it stays unused until confirmed",
    );
  }
  return ok(
    "instructions",
    pinned?.pinned == null ? "not pinned yet (pinned on first start)" : `pinned ${pinned.pinned.slice(0, 12)}`,
  );
}

/** All checks in report order. `existing` is the set of worktree paths that exist (gathered with the input). */
export function runChecks(i: DoctorInput, existing: ReadonlySet<string> = new Set()): Check[] {
  return [
    nodeCheck(i),
    piPinCheck(i),
    gitCheck(i),
    toolsCheck(i),
    buildCheck(i),
    ...authChecks(i),
    // `costChecks` reports a config that does not load itself, as a failing `config` check.
    ...(i.cost.some((c) => c.name === "config") ? [] : [ok("config", "loads")]),
    ...i.cost,
    storeCheck(i),
    modesCheck(i),
    socketCheck(i),
    lockCheck(i),
    watchdogCheck(i),
    ntfyCheck(i),
    outboxCheck(i),
    diskCheck(i),
    uncertainOpsCheck(i),
    processesCheck(i),
    worktreesCheck(i, existing),
    containmentCheck(i),
    sshAgentCheck(i),
    versionSkewCheck(i),
    instructionsCheck(i),
  ];
}

export function worstOf(checks: readonly Check[]): CheckStatus {
  return checks.some((c) => c.status === "fail") ? "fail" : checks.some((c) => c.status === "warn") ? "warn" : "ok";
}

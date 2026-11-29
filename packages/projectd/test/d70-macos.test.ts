// D70 (c-mac) (03 §4.1, Fable ruling 2026-11-29): where `ps` reports no session id, a leaderless group is signalled only
// while a member trusted by an earlier verified tick poll is still in it. The platform and `ps` are injected, so this
// suite runs the macOS rules on any host.

import { describe, expect, it } from "vitest";
import { LocalChildHost } from "../src/host/local.ts";
import type { ChildIdentity, ShellGroup } from "../src/host/types.ts";
import type { ProcEntry, ProcessTable } from "../src/os/proc.ts";
import { FakeClock } from "../src/testing/clock.ts";

/** A fake macOS `ps`: 1 s start resolution, no sid; kills are recorded, never delivered. */
class FakePs implements ProcessTable {
  readonly startResolutionMs = 1000;
  rows: ProcEntry[] = [];
  enumerable = true;
  listCalls = 0;
  kills: { target: number; sig: NodeJS.Signals | 0 }[] = [];
  get(pid: number) {
    return this.rows.find((r) => r.pid === pid);
  }
  list(): ProcEntry[] | undefined {
    this.listCalls++;
    return this.enumerable ? [...this.rows] : undefined;
  }
  kill(target: number, sig: NodeJS.Signals | 0) {
    if (sig !== 0) this.kills.push({ target, sig });
    const hit = target > 0 ? this.rows.some((r) => r.pid === target) : this.rows.some((r) => r.pgid === -target);
    return hit ? ("ok" as const) : ("esrch" as const);
  }
  exit(pid: number) {
    this.rows = this.rows.filter((r) => r.pid !== pid);
  }
}

const T0 = Date.UTC(2026, 10, 29, 12, 0, 10); // a whole second
const PGID = 4242;
const row = (pid: number, pgid: number, startMs: number): ProcEntry => ({
  pid,
  ppid: 1,
  pgid,
  sid: undefined,
  startMs,
  zombie: false,
  uid: 501,
});
const pi: ChildIdentity = { pgid: 100, leaderPid: 100, leaderStart: 1000, osBootId: "b", containment: "pgid_only" };
const shell: ShellGroup = { pgid: PGID, leaderPid: PGID, leaderStart: T0 - 5000, osBootId: "b" };

function setup(platform: NodeJS.Platform = "darwin") {
  const clock = new FakeClock({ wallMs: T0 });
  const ps = new FakePs();
  ps.rows = [row(PGID, PGID, T0 - 5000), row(4300, PGID, T0 - 3000)];
  const host = new LocalChildHost({ entry: "", clock, bootId: () => "b", procs: ps, platform });
  /** One tick: poll, and on a non-empty group the caller stores `last_seen_at`. */
  const tick = async (ms = 1000): Promise<ShellGroup> => {
    clock.advance(ms);
    expect(await host.pollGroup(shell)).toBe(true);
    return { ...shell, lastSeenAt: clock.wallMs() };
  };
  const kill = (g: ShellGroup) => host.signal(pi, "SIGKILL", { kind: "shell", group: g });
  return { clock, ps, host, tick, kill };
}

describe("D70 (c-mac): leaderless groups where ps reports no sid", () => {
  it("a trusted member survives the leader: signalled", async () => {
    const { ps, tick, kill } = setup();
    await tick(); // verified by the live leader: both members trusted
    ps.exit(PGID);
    await tick(); // verified by the trusted member 4300
    expect(await kill(await tick())).toBe("sent");
    expect(ps.kills).toEqual([{ target: -PGID, sig: "SIGKILL" }]);
  });

  it("only members that no verified poll saw remain: unverifiable (stale), not signalled", async () => {
    const { clock, ps, tick, kill } = setup();
    await tick();
    ps.exit(PGID);
    ps.exit(4300);
    ps.rows.push(row(4400, PGID, clock.wallMs() + 300)); // joined after the verified poll
    const g = await tick(2000); // no leader, no trusted member: the poll is not verified
    expect(await kill(g)).toBe("unverifiable");
    expect(await kill(await tick())).toBe("unverifiable");
    expect(ps.kills).toEqual([]);
  });

  it("a member that started in the poll's own second is not trusted (pid reuse within lstart's resolution)", async () => {
    const { ps, tick, kill } = setup();
    ps.rows = [row(PGID, PGID, T0 - 5000), row(4300, PGID, T0 + 200)];
    await tick(700); // T0 + 700: same second as 4300's start
    ps.exit(PGID);
    // 4300 now may be a reused pid with the same lstart; nothing proves the group never emptied.
    expect(await kill({ ...shell, lastSeenAt: T0 + 3000 })).toBe("unverifiable");
    expect(ps.kills).toEqual([]);
  });

  it("the pgid now led by a new process (a member became its own leader): identity_mismatch (pgid_reused)", async () => {
    const { clock, ps, tick, kill } = setup();
    const g = await tick();
    ps.rows = [row(PGID, PGID, clock.wallMs() - 4000)]; // pid == pgid with another start: (b) fails
    expect(await kill(g)).toBe("identity_mismatch");
    // Every member newer than the last poll and none trusted: with 1 s starts that is "cannot prove", not reuse.
    ps.rows = [row(4500, PGID, clock.wallMs() + 500)];
    expect(await kill(g)).toBe("unverifiable");
    expect(ps.kills).toEqual([]);
  });

  it("int.gap forgets trusted members, and a failed enumeration proves nothing: unverifiable", async () => {
    const { ps, host, tick, kill } = setup();
    await tick();
    ps.exit(PGID);
    const g = await tick();
    ps.enumerable = false;
    expect(await kill(g)).toBe("unverifiable");
    ps.enumerable = true;
    host.forgetObservations();
    expect(await kill(g)).toBe("unverifiable");
    expect(ps.kills).toEqual([]);
  });

  it("an emptied group drops its record", async () => {
    const { clock, ps, host, tick, kill } = setup();
    await tick();
    ps.rows = [];
    clock.advance(1000);
    expect(await host.pollGroup(shell)).toBe(false);
    // The same pgid and trusted pid again (cannot be proven the same process): never signalled.
    ps.rows = [row(4300, PGID, T0 - 3000)];
    expect(await kill({ ...shell, lastSeenAt: clock.wallMs() })).toBe("unverifiable");
    expect(ps.kills).toEqual([]);
  });

  it("Linux is unchanged: no observation, and a table without sid stays unverifiable", async () => {
    const { ps, tick, kill } = setup("linux");
    await tick();
    ps.exit(PGID);
    expect(await kill(await tick())).toBe("unverifiable");
    expect(ps.listCalls).toBe(1); // only the signal's enumeration; polls are kill(-pgid, 0) alone
    expect(ps.kills).toEqual([]);
  });
});

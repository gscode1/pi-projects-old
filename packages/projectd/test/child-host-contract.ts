// M2-2: one ChildHost contract (03 §4.0-§4.4, 04 §4, D24); the test files run it against LocalChildHost (T2) and
// FakeChildHost (T1).

import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { type HostHarness, sentOf } from "./host-harness.ts";

const GRACE = 300;

function first<T>(xs: readonly T[]): T {
  const x = xs[0];
  if (x === undefined) throw new Error("empty");
  return x;
}

export function childHostContract(makes: readonly (() => HostHarness)[]): void {
  for (const make of makes) {
    describe(`ChildHost contract: ${make.name === "localHarness" ? "LocalChildHost" : "FakeChildHost"}`, () => {
      let h: HostHarness;
      const setup = () => (h = make());

      it("spawn: pi leads its own group, identity carries start and boot id, rpc is a duplex line stream", async () => {
        setup();
        const { res } = await h.spawn();
        expect(res.identity.pgid).toBe(res.identity.leaderPid);
        expect(res.identity.osBootId).toBe("boot-a");
        expect(res.identity.containment).toBe("pgid_only");
        expect(res.identity.leaderStart).toBeGreaterThan(0);
        expect(await h.host.isAlive(res.identity)).toBe(true);
        res.rpc.write('{"type":"get_state"}\n');
        const [echo] = (await once(res.rpc, "data")) as [Buffer];
        expect(echo.toString("utf8")).toBe('{"type":"get_state"}\n');
        await h.host.killTree(res.identity, [], { graceMs: GRACE });
        expect(await res.exited).toMatchObject({ signal: "SIGTERM" });
        expect(await h.host.reap(res.identity, [], { timeoutMs: 2000 })).toEqual({ confirmed: true, survivors: [] });
        expect(await h.host.isAlive(res.identity)).toBe(false);
      });

      it("killTree follows D38: TERM to the pi pid once and every shell group together, then KILL by pgid", async () => {
        setup();
        const { res, shells } = await h.spawn({ ignoreTerm: true, shells: 2, shellMode: "trap" });
        const id = res.identity;
        await h.host.killTree(id, shells, { graceMs: GRACE });
        const [a, b] = shells.map((g) => g.pgid) as [number, number];
        expect(sentOf(h)).toEqual([
          { sig: "SIGTERM", target: id.leaderPid },
          { sig: "SIGTERM", target: -a },
          { sig: "SIGTERM", target: -b },
          { sig: "SIGKILL", target: -id.pgid },
          { sig: "SIGKILL", target: -a },
          { sig: "SIGKILL", target: -b },
        ]);
        expect(await res.exited).toMatchObject({ signal: "SIGKILL" });
        expect(await h.host.reap(id, shells, { timeoutMs: 2000 })).toEqual({ confirmed: true, survivors: [] });
      });

      it("sampleGroups: members and CPU of a live shell group, nothing for a pgid that leads none (D278)", async () => {
        setup();
        const { res, shells } = await h.spawn({ shells: 1 });
        const pgid = first(shells).pgid;
        const got = await h.host.sampleGroups([pgid, 2_000_000_000]);
        expect([...got.keys()]).toEqual([pgid]);
        const g = got.get(pgid);
        expect(g?.pids).toContain(pgid);
        expect(g?.pids).toEqual([...(g?.pids ?? [])].sort((a, b) => a - b));
        expect(g?.cpuMs).toBeGreaterThanOrEqual(0);
        expect((await h.host.sampleGroups([])).size).toBe(0);
        await h.host.killTree(res.identity, shells, { graceMs: GRACE });
        expect((await h.host.sampleGroups([pgid])).has(pgid)).toBe(false);
      });

      it("killTree sends no KILL when everything left on TERM", async () => {
        setup();
        const { res, shells } = await h.spawn({ shells: 1 });
        await h.host.killTree(res.identity, shells, { graceMs: 5000 });
        expect(sentOf(h).map((s) => s.sig)).toEqual(["SIGTERM", "SIGTERM"]);
        expect(await h.host.reap(res.identity, shells, { timeoutMs: 2000 })).toMatchObject({ confirmed: true });
      });

      it("reap is not confirmed while a shell group survives", async () => {
        setup();
        const { res, shells } = await h.spawn({ shells: 1 });
        expect(await h.host.signal(res.identity, "SIGKILL", { kind: "leader" })).toBe("sent");
        await res.exited;
        const r = await h.host.reap(res.identity, shells, { timeoutMs: 100 });
        expect(r).toEqual({ confirmed: false, survivors: [shells[0]?.pgid] });
        await h.host.killTree(res.identity, shells, { graceMs: GRACE });
        expect(await h.host.reap(res.identity, shells, { timeoutMs: 2000 })).toMatchObject({ confirmed: true });
      });

      it("S17: after a reboot (another boot id) nothing recorded is signalled", async () => {
        setup();
        const { res, shells } = await h.spawn({ shells: 1 });
        h.setBootId("boot-b");
        const id = res.identity;
        expect(await h.host.signal(id, "SIGKILL", { kind: "leader" })).toBe("identity_mismatch");
        expect(await h.host.signal(id, "SIGKILL", { kind: "group" })).toBe("identity_mismatch");
        expect(await h.host.signal(id, "SIGKILL", { kind: "shell", group: first(shells) })).toBe("identity_mismatch");
        expect(await h.host.isAlive(id)).toBe(false);
        await h.host.killTree(id, shells, { graceMs: 50 });
        expect(sentOf(h)).toEqual([]);
        expect(h.processAlive(id.leaderPid)).toBe(true);
        h.setBootId("boot-a");
        await h.host.killTree(id, shells, { graceMs: GRACE });
      });

      it("S17: a pid reused by another process (other start time) is never signalled", async () => {
        setup();
        const foreign = await h.foreign();
        const forged = {
          pgid: foreign,
          leaderPid: foreign,
          leaderStart: 1,
          osBootId: "boot-a",
          containment: "pgid_only" as const,
        };
        expect(await h.host.signal(forged, "SIGKILL", { kind: "leader" })).toBe("identity_mismatch");
        expect(await h.host.signal(forged, "SIGKILL", { kind: "group" })).toBe("identity_mismatch");
        const group = { pgid: foreign, leaderPid: foreign, leaderStart: 1, osBootId: "boot-a", lastSeenAt: h.now() };
        expect(await h.host.signal(forged, "SIGKILL", { kind: "shell", group })).toBe("identity_mismatch");
        await h.host.killTree(forged, [group], { graceMs: 50 });
        expect(sentOf(h)).toEqual([]);
        expect(h.processAlive(foreign)).toBe(true);
        expect(await h.host.isAlive(forged)).toBe(false);
      });

      it("describeGroup reads a shell leader's start and boot id", async () => {
        setup();
        const { res, shells } = await h.spawn({ shells: 1 });
        const g = first(shells);
        expect(g.leaderPid).toBe(g.pgid);
        expect(g.osBootId).toBe("boot-a");
        expect(await h.host.describeGroup(g.pgid)).toEqual(g);
        await h.host.killTree(res.identity, shells, { graceMs: GRACE });
        expect(await h.host.describeGroup(g.pgid)).toBeNull();
      });

      it("a historical leaderless group (no lastSeenAt) is never signalled", async () => {
        setup();
        const { res, shells } = await h.spawn({ shells: 1, shellMode: "leaderless" });
        const g = first(shells);
        expect(await h.host.signal(res.identity, "SIGKILL", { kind: "shell", group: g })).toBe("unverifiable");
        expect(sentOf(h)).toEqual([]);
        const live = { ...g, lastSeenAt: h.now() };
        const outcome = await h.host.signal(res.identity, "SIGKILL", { kind: "shell", group: live });
        // D70 (a)-(d) hold for a group polled continuously; macOS `ps` has no sid, and (c-mac) needs a verified poll
        // while the leader was alive, which this group never had.
        expect(outcome).toBe(h.reportsSid ? "sent" : "unverifiable");
        await h.host.killTree(res.identity, [], { graceMs: GRACE });
      });
    });
  }
}

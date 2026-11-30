// FS-11 (T2, 06 §2.2, 03 §2.1 step 4, D6, Fable FB5): `kill -9` of a real projectd with two live children and nothing
// restarting it. Every pi process and every shell group is gone within 30 s: the package's fd-3 EOF rule kills the
// shell groups it holds and exits within 5 s, with no help from projectd (whose D38 kill order, D70 leaderless-group
// proofs and the macOS (c-mac) trusted-member proof only run in a *restarted* daemon, M5-5).
//
// The two children are the coordinator (hung on its model call, so its pi stays up) and a `code` thread whose first
// `bash` leaves a leaderless group (`&` after the shell has exited) and whose second sits in a live foreground group.
// The pgids are read from the daemon's own registry (`thread_runs`, `child_pgids`) and from `ps`, never assumed.

import { execFileSync } from "node:child_process";
import { hang, terminal, tool } from "@pp/faux/script";
import { describe, expect, it, onTestFinished } from "vitest";
import { realClock } from "../src/clock/index.ts";
import { createTestProject } from "../src/testing/project.ts";
import { tempDir } from "./helpers.ts";
import { alive, rows, startProjectd, until } from "./daemon-t2.ts";
import { trials } from "./fs-trials.ts";

const FAST = '[clock]\ntick = "500ms"\n';
const DEADLINE_MS = 30_000;

const groupNonEmpty = (pgid: number): boolean => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Pids with this process group, from `ps` (portable: `/proc` is Linux only). */
function members(pgid: number): number[] {
  try {
    const out = execFileSync("ps", ["-A", "-o", "pid=,pgid="], { encoding: "utf8" });
    return out
      .split("\n")
      .map((l) => l.trim().split(/\s+/).map(Number))
      .flatMap(([pid, g]) => (g === pgid && pid !== undefined ? [pid] : []));
  } catch {
    return [];
  }
}

describe("FS-11: kill -9 of projectd with two live children, nothing restarts it", () => {
  it.each(trials())(
    "every pi process and every shell group (live and leaderless) is gone within 30 s, trial %i",
    { timeout: 120_000 },
    async () => {
      const project = createTestProject(tempDir("pp-fs11-"), { toml: FAST });
      project.writeScript("coordinator", {
        steps: [tool("thread_start", { title: "Run shells", type: "code", brief: "Run two shells." }, "s1"), hang()],
      });
      project.writeScript("t1", {
        steps: [
          tool("bash", { command: "sleep 3600 >/dev/null 2>&1 & echo started" }, "b1"),
          tool("bash", { command: "sleep 3600" }, "b2"),
          terminal("report", { kind: "done", summary: "unreachable" }, "d1"),
        ],
      });
      const d = await startProjectd(project);
      const client = await d.client();
      await client.call("message.send", { text: "start the shells", client_msg_id: "m-11" });

      // Both pi children are up, and the thread's two shells are registered (the second still runs in the foreground).
      await until(
        () =>
          rows(project, "SELECT 1 FROM thread_runs WHERE proc_status = 'alive' AND run_state <> 'ended'").length ===
            2 && rows(project, "SELECT 1 FROM child_pgids WHERE kind = 'shell'").length === 2,
        "two live children and two registered shell groups",
        60_000,
      );
      const pis = rows<{ pid: number; pgid: number }>(
        project,
        "SELECT pid, pgid FROM thread_runs WHERE proc_status = 'alive' AND run_state <> 'ended'",
      );
      const shellGroups = rows<{ pgid: number }>(project, "SELECT pgid FROM child_pgids WHERE kind = 'shell'").map(
        (r) => r.pgid,
      );
      const everyMember = [...pis.map((p) => p.pgid), ...shellGroups].flatMap(members);
      onTestFinished(() => {
        for (const g of [...pis.map((p) => p.pgid), ...shellGroups]) {
          try {
            process.kill(-g, "SIGKILL");
          } catch {
            // already gone
          }
        }
      });
      // The scenario is what it claims: a live pi per child, a live foreground group, and a leaderless one.
      expect(pis).toHaveLength(2);
      expect(shellGroups.filter(groupNonEmpty)).toHaveLength(2);
      expect(shellGroups.filter((g) => !everyMember.includes(g))).toEqual(shellGroups.filter((g) => !alive(g)));
      expect(shellGroups.filter((g) => !alive(g))).toHaveLength(1); // no process has pid == pgid: leaderless

      const killedAt = realClock.monotonicMs();
      d.child.kill("SIGKILL");
      await d.exited;

      await until(
        () => pis.every((p) => !alive(p.pid) && !groupNonEmpty(p.pgid)) && !shellGroups.some(groupNonEmpty),
        "every pi process and shell group gone",
        DEADLINE_MS,
      );
      const goneAfter = realClock.monotonicMs() - killedAt;
      expect(goneAfter).toBeLessThan(DEADLINE_MS);
      // Nothing restarted it: the store still names a daemon that is gone, and no new boot appeared.
      expect(rows(project, "SELECT count(*) AS n FROM daemon_boots")).toEqual([{ n: 1 }]);
    },
  );
});

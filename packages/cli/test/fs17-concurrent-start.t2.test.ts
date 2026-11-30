// FS-17 (06 §2.2, 02 §6.1, 04 §5), T2: two `pp` invocations start projectd at once. The instance lock admits one
// daemon; the loser exits 75 and its `pp` connects to the winner's socket, so both commands succeed and the store
// holds one boot. Every run is its own project and daemon, so it repeats `PP_FS_TRIALS` times (1 in `pnpm check`, 10 in
// the fault-suite gate).

import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { FS_TRIALS } from "../../projectd/test/fs-trials.ts";
import { FAUX_INIT, sandbox } from "./sandbox.ts";

describe("FS-17: two pp start projectd at once", () => {
  for (let i = 1; i <= FS_TRIALS; i++) {
    it(`one daemon, both clients connect, ${i}/${FS_TRIALS}`, { timeout: 60_000 }, async () => {
      const s = sandbox();
      const init = await s.pp(["init", ...FAUX_INIT.slice(1)]);
      expect(init.code, init.stderr).toBe(0);

      const [a, b] = await Promise.all([s.pp(["--json", "daemon", "start"]), s.pp(["--json", "daemon", "start"])]);
      expect([a.code, b.code], `${a.stdout}${b.stdout}${a.stderr}${b.stderr}`).toEqual([0, 0]);
      expect(JSON.parse(a.stdout)).toEqual({ ok: true, data: { running: true } });
      expect(JSON.parse(b.stdout)).toEqual({ ok: true, data: { running: true } });
      expect(JSON.parse((await s.pp(["--json", "daemon", "status"])).stdout)).toEqual({
        ok: true,
        data: { running: true },
      });

      const db = new Database(join(s.env["XDG_DATA_HOME"] ?? "", "pi-projects", "repo", "project.db"), {
        readonly: true,
      });
      let boots: { pid: number }[];
      try {
        boots = db.prepare("SELECT pid FROM daemon_boots").all() as { pid: number }[];
      } finally {
        db.close();
      }
      expect(boots).toHaveLength(1);

      const stop = await s.pp(["daemon", "stop"]);
      expect(stop.code, stop.stderr).toBe(0);
    });
  }
});

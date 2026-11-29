// S15d (ADR 0001 stage B, plan §2.2, owned by M3-8): a connect to the operator socket from another uid is refused on
// both OSes, because the socket's dir is 0700 and owned by projectd's uid (03 §3.3; Node cannot read peer
// credentials, D31). Needs passwordless `sudo -u nobody`, so it runs only with PP_S15D=1: the nightly job on the
// CI VMs (.github/workflows/nightly.yml). Normal CI covers the modes and checks themselves (opsock-server.test.ts).
//
// The base dir is world-searchable on purpose, so the only barrier left is projectd's own 0700 dir. A positive
// control opens that dir and the socket and shows `nobody` can then connect with the same prober, so the refusal
// is the dir's doing and not a prober that cannot run as `nobody`.

import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { realClock } from "../src/clock/index.ts";
import { createIdGen } from "../src/ids.ts";
import { coreMethods, OperatorSocket } from "../src/opsock/index.ts";
import { systemProcessTable } from "../src/os/proc.ts";
import { openProjectDb } from "../src/store/db.ts";
import { NO_CHILDREN } from "./opsock-harness.ts";

const enabled = process.env["PP_S15D"] === "1";
const OTHER_USER = "nobody";

const NODE_PROBE = `const s = require("node:net").connect(process.argv[2]);
s.on("connect", () => { console.log("connected"); s.destroy(); });
s.on("error", (e) => console.log("error:" + e.code));
`;
const PY_PROBE = `import errno, socket, sys
s = socket.socket(socket.AF_UNIX)
try:
    s.connect(sys.argv[1]); print("connected")
except OSError as e:
    print("error:" + errno.errorcode.get(e.errno, str(e.errno)))
`;

function run(cmd: string[], asOther: boolean): string {
  const argv = asOther ? ["sudo", "-n", "-u", OTHER_USER, ...cmd] : cmd;
  const r = spawnSync(argv[0] ?? "", argv.slice(1), { cwd: "/", encoding: "utf8", timeout: 15_000 });
  return `${r.stdout.trim()}${r.status === 0 ? "" : ` [exit ${r.status}] ${r.stderr.trim()}`}`;
}

describe.skipIf(!enabled)("S15d: operator socket from another uid (nightly VM job)", () => {
  it("is refused on this OS; the same prober connects once the dir is opened (control)", async () => {
    const base = realpathSync(mkdtempSync("/tmp/pp-s15d-"));
    onTestFinished(() => rmSync(base, { recursive: true, force: true }));
    expect(run(["true"], true)).toBe("");
    chmodSync(base, 0o755);
    const probes = join(base, "probes");
    mkdirSync(probes, { mode: 0o755 });
    chmodSync(probes, 0o755);
    writeFileSync(join(probes, "probe.cjs"), NODE_PROBE, { mode: 0o644 });
    writeFileSync(join(probes, "probe.py"), PY_PROBE, { mode: 0o644 });
    const dbDir = join(base, "state");
    mkdirSync(dbDir, { mode: 0o700 });
    const db = openProjectDb(join(dbDir, "project.db"), join(dbDir, "backups"), realClock).db;

    const sockDir = join(base, "p1");
    const socketPath = join(sockDir, "op.sock");
    const sock = await OperatorSocket.open({
      socketPath,
      ownedDirs: [sockDir],
      deps: { db, clock: realClock, ids: createIdGen(realClock), projectId: "p1" },
      methods: coreMethods(),
      server: { root: "", pkgVersion: "0", piVersion: "0", build: "test" },
      procs: systemProcessTable,
      liveChildren: () => NO_CHILDREN,
    });
    try {
      const probers = [
        [process.execPath, join(probes, "probe.cjs"), socketPath],
        ["python3", join(probes, "probe.py"), socketPath],
      ];
      // Control: with the dir and socket opened up, find a prober `nobody` can run and that connects.
      chmodSync(sockDir, 0o711);
      chmodSync(socketPath, 0o666);
      const tried: string[] = [];
      const prober = probers.find((p) => {
        const out = run(p, true);
        tried.push(`${p[0]}: ${out}`);
        return out === "connected";
      });
      chmodSync(sockDir, 0o700);
      chmodSync(socketPath, 0o600);
      expect(prober, `no prober connected as ${OTHER_USER} with the dir open:\n${tried.join("\n")}`).toBeDefined();
      if (prober === undefined) return;

      // The real check, with projectd's modes: refused for the other uid, accepted for ours.
      expect(run(prober, false)).toBe("connected");
      expect(run(prober, true)).toBe("error:EACCES");
    } finally {
      await sock.close();
      db.close();
    }
  });
});

// M3-8 (T2): a thread's bash calling `message.send`, `replies.pull` or `memory.set` gets `E_ANCESTRY` (plan M3 acceptance, 03 §3.3, P33). A real
// pi 1.7.0 `code` thread over pp-faux runs the bundled `pp/client` probe through its bash tool; the probe connects
// with its own honest pid. projectd's live-children set holds the thread's leader pid and group, as `thread_runs`
// would.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { text, tool } from "@pp/faux/script";
import { describe, expect, it } from "vitest";
import type { BackendEvent } from "../src/backend/types.ts";
import { coreMethods } from "../src/opsock/index.ts";
import type { OperatorVerbEnv } from "../src/opverbs/env.ts";
import { addMemoryMethods } from "../src/opverbs/memory.ts";
import { Txns } from "../src/store/txn.ts";
import { bundleProbe, opsockFixture } from "./opsock-harness.ts";
import { startChild } from "./t2-harness.ts";

const q = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

describe("operator socket from a thread's bash (T2)", () => {
  it("message.send and replies.pull are refused with E_ANCESTRY; status still answers", async () => {
    const live: { env?: OperatorVerbEnv } = {};
    const f = await opsockFixture({ methods: addMemoryMethods(coreMethods(), () => live.env) });
    live.env = { db: f.db, txns: new Txns(f.db), clock: f.clock, ids: f.ids } as unknown as OperatorVerbEnv;
    const probe = await bundleProbe(f.dir);
    const out = join(f.dir, "probe.json");
    const command = `${q(process.execPath)} ${q(probe)} ${q(f.socketPath)} ${q(out)}`;
    const c = await startChild({ steps: [tool("bash", { command }, "b1"), text("done")] });
    f.live.current = {
      pids: new Set([c.res.identity.leaderPid]),
      pgids: new Set([c.res.identity.pgid]),
      shellPgids: new Set(),
    };
    expect(await c.backend.prompt("run the probe")).toEqual({ ok: true });
    await c.waitFor((e: BackendEvent) => e.type === "agent_settled", 30_000);
    const result = JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown>;
    expect(result).toMatchObject({ hello: "ok", status: "ok", pull: "E_ANCESTRY", send: "E_ANCESTRY" });
    // `pp memory set` from a thread's bash is refused too (reserved prefixes are the operator's, D3, D198).
    expect(result).toMatchObject({ memory: "E_ANCESTRY" });
    expect(f.db.prepare("SELECT count(*) AS n FROM messages").get()).toEqual({ n: 0 });
    expect(f.db.prepare("SELECT count(*) AS n FROM memory").get()).toEqual({ n: 0 });
    await c.kill();
  });
});

// S15 as a test (D5; ADR 0001): the local agent stream is libuv's socketpair on fd 3 and carries the 04 §2 framing
// both ways without loss. projectd's `AgentChannel` on the parent end (from `LocalChildHost.spawn`), the package's
// `PackageChannel` on the child end; 1000 frames each way, random sizes up to the 1 MiB frame limit.

import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { MAX_FRAME_BYTES, type Payload } from "@pp/protocol";
import { describe, expect, it, onTestFinished } from "vitest";
import { AgentChannel } from "../src/agent/channel.ts";
import { realClock } from "../src/clock/index.ts";
import { LocalChildHost } from "../src/host/local.ts";
import { systemProcessTable } from "../src/os/proc.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/fd3-echo.ts", import.meta.url));
const N = 1000;
const MAX_PAYLOAD = MAX_FRAME_BYTES - 200; // the JSON envelope around `d`
const hash = (d: string) => createHash("sha256").update(d).digest("hex");

describe("S15: the fd-3 agent stream", () => {
  it(
    "is a socket in the child and carries 1000 frames each way, sizes up to 1 MiB, with 0 loss",
    { timeout: 60_000 },
    async () => {
      const host = new LocalChildHost({ entry: FIXTURE, clock: realClock, pollMs: 50 });
      const env: Record<string, string> = {};
      for (const k of ["PATH", "HOME", "TMPDIR"]) {
        const v = process.env[k];
        if (v !== undefined) env[k] = v;
      }
      const res = await host.spawn({
        runId: "01S15",
        role: "coordinator",
        argv: [],
        cwd: process.cwd(),
        env,
        agentDir: "",
        sessionDir: "",
      });
      onTestFinished(() => void systemProcessTable.kill(-res.identity.pgid, "SIGKILL"));
      let err = "";
      res.stderr.on("data", (d: Buffer) => (err += d.toString("utf8")));
      const ch = new AgentChannel(res.agent);

      const sent: string[] = [];
      let info: Payload | undefined;
      let acks = 0;
      let ackMismatch = 0;
      let recv = 0;
      let recvBad = 0;
      let maxSize = 0;
      const done = new Promise<void>((resolve, reject) => {
        let childDone = false;
        const check = () => acks === N && childDone && resolve();
        ch.onEvent((m, p) => {
          if (m === "info") info = p;
          else if (m === "ack") {
            if (p["h"] !== sent[Number(p["i"])]) ackMismatch++;
            acks++;
          } else if (m === "data") {
            if (p["i"] !== recv || hash(String(p["d"])) !== p["h"]) recvBad++;
            recv++;
          } else if (m === "done") childDone = true;
          check();
        });
        void ch.closed.then((c) => reject(new Error(`channel ${c.reason} ${c.detail ?? ""}; stderr: ${err}`)));
      });

      await ch.sendEvent("go", { n: N, max: MAX_PAYLOAD });
      for (let i = 0; i < N; i++) {
        const size = 1 + Math.floor(Math.random() * MAX_PAYLOAD);
        maxSize = Math.max(maxSize, size);
        const d = randomBytes(Math.ceil((size * 3) / 4))
          .toString("base64")
          .slice(0, size);
        sent.push(hash(d));
        await ch.sendEvent("data", { i, d });
      }
      await done;
      expect(info).toEqual({ isSocket: true, isFIFO: false });
      expect({ acks, ackMismatch, recv, recvBad }).toEqual({ acks: N, ackMismatch: 0, recv: N, recvBad: 0 });
      expect(maxSize).toBeGreaterThan(MAX_PAYLOAD * 0.9);

      // EOF from projectd's side takes the child down (03 §3.1).
      ch.close();
      expect(await res.exited).toEqual({ code: 1, signal: null });
    },
  );
});

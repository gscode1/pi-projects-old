// S15: stdio[3]:"pipe" is a socketpair usable as a duplex net.Socket({fd:3}); 1000 frames each way, sizes ≤ 1 MiB.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import net from "node:net";
import { join } from "node:path";
import { encodeFrame, FrameDecoder, MAX_FRAME } from "../lib/frame.ts";
import { type Probe, result } from "../lib/result.ts";
import { PROBES_ROOT } from "../lib/spawn.ts";

const N = 1000;
const MAX_PAYLOAD = MAX_FRAME - 200; // JSON envelope overhead

async function once(): Promise<{ ok: boolean; m: Record<string, unknown> }> {
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings", join(PROBES_ROOT, "src/lib/fd3-echo.ts")],
    { stdio: ["ignore", "inherit", "inherit", "pipe"] },
  );
  const sock = child.stdio[3] as net.Socket;
  const parentIsSocket = sock instanceof net.Socket;
  const dec = new FrameDecoder();
  const sentHashes: string[] = [];
  let acks = 0;
  let ackMismatch = 0;
  let recv = 0;
  let recvBad = 0;
  let info: Record<string, unknown> = {};
  let maxSize = 0;
  const t0 = performance.now();
  const done = new Promise<void>((resolve, reject) => {
    let childDone = false;
    const check = () => acks === N && childDone && resolve();
    sock.on("data", (chunk: Buffer) => {
      for (const raw of dec.push(chunk)) {
        const f = raw as { t: string; i?: number; h?: string; d?: string };
        if (f.t === "info") info = f;
        else if (f.t === "ack") {
          if (f.h !== sentHashes[f.i ?? -1]) ackMismatch++;
          acks++;
        } else if (f.t === "data") {
          if (
            f.i !== recv ||
            createHash("sha256")
              .update(f.d ?? "")
              .digest("hex") !== f.h
          )
            recvBad++;
          recv++;
        } else if (f.t === "done") childDone = true;
        check();
      }
    });
    sock.on("error", reject);
    setTimeout(() => reject(new Error("S15 timeout")), 120_000).unref();
  });
  sock.write(encodeFrame({ t: "go", n: N, max: MAX_PAYLOAD }));
  for (let i = 0; i < N; i++) {
    const size = 1 + Math.floor(Math.random() * MAX_PAYLOAD);
    maxSize = Math.max(maxSize, size);
    const d = randomBytes(Math.ceil((size * 3) / 4))
      .toString("base64")
      .slice(0, size);
    sentHashes.push(createHash("sha256").update(d).digest("hex"));
    if (!sock.write(encodeFrame({ t: "data", i, d }))) await new Promise((r) => sock.once("drain", r));
  }
  let err = "";
  try {
    await done;
  } catch (e) {
    err = String(e);
  }
  sock.end();
  child.kill();
  const ok =
    !err && parentIsSocket && info.isSocket === true && acks === N && ackMismatch === 0 && recv === N && recvBad === 0;
  return {
    ok,
    m: {
      parentIsSocket,
      childFd3: info,
      acks,
      ackMismatch,
      recv,
      recvBad,
      maxPayloadSent: maxSize,
      ms: Math.round(performance.now() - t0),
      err,
    },
  };
}

export const s15: Probe = {
  id: "S15",
  title: "fd 3 socketpair as duplex net.Socket",
  async run() {
    const runs: Record<string, unknown>[] = [];
    let passes = 0;
    for (let i = 0; i < 3; i++) {
      const r = await once();
      runs.push(r.m);
      if (r.ok) passes++;
    }
    return result(
      "S15",
      "1000 frames each way, random sizes up to 1 MiB, 0 loss, fd 3 is a socket in the child",
      runs.length,
      passes,
      { runs },
    );
  },
};

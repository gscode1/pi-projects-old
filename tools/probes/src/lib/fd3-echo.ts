// S15 child: speaks the agent-channel framing on an inherited fd 3. Echoes a hash of every frame it receives and
// sends its own frames when asked. Reports what fd 3 is.
import { createHash, randomBytes } from "node:crypto";
import { fstatSync, readlinkSync } from "node:fs";
import net from "node:net";
import { encodeFrame, FrameDecoder } from "./frame.ts";

const st = fstatSync(3);
let link = "";
try {
  link = readlinkSync("/proc/self/fd/3");
} catch {
  // not Linux: no /proc
}
const sock = new net.Socket({ fd: 3, readable: true, writable: true });
const dec = new FrameDecoder();
const send = (b: unknown) => sock.write(encodeFrame(b));
send({ t: "info", isSocket: st.isSocket(), isFIFO: st.isFIFO(), link });
sock.on("data", (chunk: Buffer) => {
  for (const raw of dec.push(chunk)) {
    const f = raw as { t: string; i?: number; d?: string; n?: number; max?: number };
    if (f.t === "data")
      send({
        t: "ack",
        i: f.i,
        h: createHash("sha256")
          .update(f.d ?? "")
          .digest("hex"),
      });
    else if (f.t === "go") {
      for (let i = 0; i < (f.n ?? 0); i++) {
        const size = 1 + Math.floor(Math.random() * ((f.max ?? 1000) - 200));
        const d = randomBytes(Math.ceil((size * 3) / 4))
          .toString("base64")
          .slice(0, size);
        send({ t: "data", i, d, h: createHash("sha256").update(d).digest("hex") });
      }
      send({ t: "done" });
    }
  }
});
sock.on("end", () => process.exit(0));

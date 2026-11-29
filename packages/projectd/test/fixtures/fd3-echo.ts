// S15 child (spawned by LocalChildHost in place of pi, run by node's type stripping): the package's channel end on
// the inherited fd 3. It reports what fd 3 is, acks every `data` frame with its hash, and on `go` sends its own frames.

import { createHash, randomBytes } from "node:crypto";
import { fstatSync } from "node:fs";
import net from "node:net";
import { PackageChannel } from "@pp/pi-package/channel";

const hash = (d: string) => createHash("sha256").update(d).digest("hex");
const st = fstatSync(3);
const ch = new PackageChannel(new net.Socket({ fd: 3, readable: true, writable: true }), () => process.exit(1));
ch.event("info", { isSocket: st.isSocket(), isFIFO: st.isFIFO() });
ch.on("data", (p) => ch.event("ack", { i: p["i"], h: hash(String(p["d"])) }));
ch.on("go", (p) => {
  const n = Number(p["n"]);
  const max = Number(p["max"]);
  for (let i = 0; i < n; i++) {
    const size = 1 + Math.floor(Math.random() * max);
    const d = randomBytes(Math.ceil((size * 3) / 4))
      .toString("base64")
      .slice(0, size);
    ch.event("data", { i, d, h: hash(d) });
  }
  ch.event("done", {});
});

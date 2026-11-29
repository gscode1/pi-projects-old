// S12 (D14, 03 §1.3): symlinked auth.json shared by 3 children, 5 forced OAuth expiries. No real credentials:
// pp-faux registers its provider with an `oauth` block whose refreshToken calls a local stub token endpoint that
// rotates refresh tokens strictly (a reused refresh token is rejected, like real providers), so a refresh race
// between children shows up as an auth failure. The temp HOME's ~/.pi/agent/auth.json plays the real file.
import { lstatSync, readFileSync, readlinkSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { type Probe, result } from "../lib/result.ts";
import type { Rec } from "../lib/rpc.ts";
import { dispose, newRoot, type PiChild, ready, spawnPi } from "../lib/spawn.ts";
import { fauxCalls } from "./s02.ts";

const ROUNDS = 5;
const CHILDREN = 3;

export const s12: Probe = {
  id: "S12",
  title: "symlinked auth.json, 3 children, 5 forced OAuth expiries (stub provider)",
  async run() {
    let gen = 0;
    let current = "r0";
    const issued = new Set<string>(["a0"]);
    let refreshes = 0;
    let rejected = 0;
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d: Buffer) => (body += d.toString()));
      req.on("end", () => {
        const { refresh } = JSON.parse(body || "{}") as { refresh?: string };
        res.setHeader("content-type", "application/json");
        if (refresh !== current) {
          rejected++;
          res.statusCode = 400;
          res.end(JSON.stringify({ error: "invalid_grant (refresh token reused)" }));
          return;
        }
        gen++;
        refreshes++;
        current = `r${gen}`;
        issued.add(`a${gen}`);
        res.end(JSON.stringify({ refresh: current, access: `a${gen}`, expires_in_ms: 3_600_000 }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const root = newRoot();
    const target = join(root, "home/.pi/agent/auth.json");
    const writeExpired = () => {
      const cur = JSON.parse(readFileSync(target, "utf8")) as Record<string, Rec>;
      const cred = cur["pp-faux"] ?? { type: "oauth", refresh: current, access: "a0" };
      cur["pp-faux"] = { ...cred, expires: Date.now() - 60_000 };
      writeFileSync(target, JSON.stringify(cur, null, 2)); // in place, like an operator edit
    };
    writeFileSync(
      target,
      JSON.stringify(
        { "pp-faux": { type: "oauth", refresh: "r0", access: "a0", expires: Date.now() - 60_000 } },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    const inode = statSync(target).ino;
    const steps = Array.from({ length: ROUNDS + 2 }, (_, i) => ({ text: `ok ${i}` }));
    const kids: PiChild[] = [];
    const notes: string[] = [];
    let failures = 0;
    const rounds: Record<string, unknown>[] = [];
    try {
      for (let c = 0; c < CHILDREN; c++)
        kids.push(spawnPi({ root, role: "code", owner: `threads/t${c}`, oauthStubUrl: url, script: { steps } }));
      await Promise.all(kids.map((k) => ready(k)));
      for (let r = 0; r < ROUNDS; r++) {
        if (r > 0) writeExpired();
        const before = refreshes;
        const outs = await Promise.all(
          kids.map(async (k) => {
            const from = k.rpc.log.length;
            const resp = await k.rpc.call({ type: "prompt", message: `round ${r}` });
            if (resp.success !== true) return { ok: false, why: String(resp.error).split("\n")[0] };
            await k.rpc.waitType("agent_settled", 20_000, from);
            const last = [...k.rpc.log.slice(from)]
              .reverse()
              .find((l) => l.rec.type === "message_end" && (l.rec.message as Rec).role === "assistant")?.rec.message as
              Rec | undefined;
            const call = fauxCalls(k).at(-1) as { apiKey?: string | null } | undefined;
            const keyValid = typeof call?.apiKey === "string" && issued.has(call.apiKey);
            return {
              ok: last?.stopReason === "stop" && keyValid,
              why:
                last?.stopReason === "stop"
                  ? keyValid
                    ? ""
                    : "unknown api key"
                  : String(last?.errorMessage).slice(0, 120),
            };
          }),
        );
        const fails = outs.filter((o) => !o.ok);
        failures += fails.length;
        rounds.push({ round: r, refreshes_this_round: refreshes - before, failures: fails.map((f) => f.why) });
      }
    } catch (e) {
      notes.push(String(e));
      failures++;
    } finally {
      for (const k of kids) await dispose(k);
      server.close();
    }
    const symlinksIntact = kids.every((k) => {
      try {
        return (
          lstatSync(join(k.agentDir, "auth.json")).isSymbolicLink() &&
          readlinkSync(join(k.agentDir, "auth.json")) === target
        );
      } catch {
        return false;
      }
    });
    const final = JSON.parse(readFileSync(target, "utf8")) as Record<string, Rec>;
    const finalRefresh = final["pp-faux"]?.refresh;
    const sameInode = statSync(target).ino === inode;
    const targetUpdated = finalRefresh === current && (final["pp-faux"]?.expires as number) > Date.now();
    const ok = failures === 0 && symlinksIntact && sameInode && targetUpdated;
    return result(
      "S12",
      "0 auth failures over 5 forced expiries x 3 children; symlinks intact; target updated in place (same inode, rotated token)",
      ROUNDS * CHILDREN,
      ok ? ROUNDS * CHILDREN : ROUNDS * CHILDREN - Math.max(1, failures),
      {
        method: "stub OAuth provider (pp-faux oauth block + local rotating token endpoint); no real credentials",
        refreshes,
        rejected_refreshes: rejected,
        symlinks_intact: symlinksIntact,
        same_inode: sameInode,
        target_rotated: targetUpdated,
        rounds,
      },
      notes,
    );
  },
};

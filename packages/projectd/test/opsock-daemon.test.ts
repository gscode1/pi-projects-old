// M3-8 (T1): the operator socket in a real (test-build) projectd: startup step 11 opens it at the 02 §6.1 path,
// `pp/client` finds it the same way, and a clean stop removes it. An unsafe socket dir stops projectd with exit 78.

import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { OperatorClient, socketPathFor } from "@pp/cli/client";
import { describe, expect, it } from "vitest";
import { type Daemon, runProjectd, startDaemon, testEnvironment } from "./helpers.ts";

/** `startDaemon` resolves after step 3; the socket opens at step 11. */
async function listening(d: Daemon): Promise<void> {
  for (let i = 0; i < 400 && !d.stderr().includes('"msg":"opsock.listening"'); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  expect(d.stderr()).toContain('"msg":"opsock.listening"');
}

describe("projectd operator socket", () => {
  it("serves hello, status, message.send and replies.pull at the default path, and removes it on SIGTERM", async () => {
    const t = testEnvironment();
    const d = await startDaemon(t);
    await listening(d);
    const socketPath = socketPathFor(t.projectId, t.env);
    expect(socketPath.startsWith(t.env.XDG_RUNTIME_DIR)).toBe(true);
    expect(lstatSync(dirname(socketPath)).mode & 0o777).toBe(0o700);
    expect(lstatSync(dirname(dirname(socketPath))).mode & 0o777).toBe(0o700);

    const c = await OperatorClient.connect({ socketPath, client: "pp/test" });
    expect(c.hello).toMatchObject({ proto: "1.0", project_id: t.projectId, build: "test", pi_version: "1.7.0" });
    expect(await c.call("status", {})).toMatchObject({ project_id: t.projectId, coordinator: "down", unseen: 0 });
    const sent = await c.call("message.send", { text: "hi", client_msg_id: "d-1" });
    expect(sent.duplicate).toBe(false);
    expect(await c.call("replies.pull", { wait_ms: 0 })).toEqual({ items: [], cursor: null, unseen: 0 });

    // A long poll in flight when projectd stops ends with the connection, and the socket file goes away.
    const parked = c.call("replies.pull", { wait_ms: 25_000 }).catch((e: unknown) => e);
    await c.call("status", {});
    d.child.kill("SIGTERM");
    expect(await d.exited).toBe(0);
    expect(await parked).toMatchObject({ code: "E_UNAVAILABLE" });
    expect(existsSync(socketPath)).toBe(false);
  });

  it("an explicit --socket is used as given", async () => {
    const t = testEnvironment();
    const socketPath = join(t.root, "s", "op.sock");
    const d = await startDaemon(t, {}, ["--socket", socketPath]);
    await listening(d);
    const c = await OperatorClient.connect({ socketPath });
    expect(c.hello.project_id).toBe(t.projectId);
    c.close();
    d.child.kill("SIGTERM");
    expect(await d.exited).toBe(0);
  });

  it("a socket dir with another mode is fatal: exit 78", () => {
    const t = testEnvironment();
    const dir = join(t.root, "open");
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    const r = runProjectd(["--project", t.projectId, "--socket", join(dir, "op.sock")], t.env);
    expect(r.status).toBe(78);
    expect(r.stderr).toContain("mode 755");
  });
});

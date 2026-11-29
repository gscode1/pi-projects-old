// M3-7 (T2): a real test-build projectd starts the coordinator from main (what M3-11's `pp send`/`pp inbox` build on):
// `message.send` over the operator socket → K1 spawn of a pi coordinator over pp-faux → `reply` → the post is pulled
// with `replies.pull`; `status` shows the coordinator `idle`; SIGTERM stops the child and projectd exits 0.

import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { OperatorClient, socketPathFor } from "@pp/cli/client";
import { terminal } from "@pp/faux/script";
import type { RepliesPullResult } from "@pp/protocol";
import Database from "better-sqlite3";
import { describe, expect, inject, it, onTestFinished } from "vitest";
import { createTestProject } from "../src/testing/project.ts";
import { tempDir } from "./helpers.ts";

describe("projectd runs the coordinator", () => {
  it("message.send → coordinator reply → replies.pull; status idle; clean stop", { timeout: 60_000 }, async () => {
    const project = createTestProject(tempDir("pp-coordd-"));
    project.writeScript("coordinator", {
      steps: [terminal("reply", { event_ids: "$delivered", text: "hello operator", kind: "info" }, "r0")],
    });
    const env = { ...project.env, XDG_RUNTIME_DIR: join(project.dir, "run") };
    mkdirSync(env.XDG_RUNTIME_DIR, { mode: 0o700 });
    const child = spawn(process.execPath, [inject("projectdBin"), "--project", project.projectId], {
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    const exited = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
    onTestFinished(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    });
    for (let i = 0; i < 400 && !stderr.includes('"msg":"opsock.listening"'); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(stderr).toContain('"msg":"opsock.listening"');

    const c = await OperatorClient.connect({ socketPath: socketPathFor(project.projectId, env) });
    const sent = await c.call("message.send", { text: "hi there", client_msg_id: "m-1" });
    let reply: { author: string; text: string } | undefined;
    let cursor: string | null = null;
    for (let i = 0; i < 40 && reply === undefined; i++) {
      const pulled: RepliesPullResult = await c.call("replies.pull", {
        wait_ms: 500,
        ...(cursor === null ? {} : { cursor }),
      });
      cursor = pulled.cursor;
      reply = pulled.items.find((m) => m.author === "coordinator");
    }
    expect(reply?.text).toBe("hello operator");
    let status = await c.call("status", {});
    for (let i = 0; i < 40 && status.coordinator !== "idle"; i++) {
      await new Promise((r) => setTimeout(r, 25));
      status = await c.call("status", {});
    }
    expect(status.coordinator).toBe("idle");

    child.kill("SIGTERM");
    expect(await exited).toBe(0);
    const db = new Database(project.paths.projectDb, { readonly: true });
    try {
      expect(db.prepare("SELECT status FROM events WHERE id = ?").get(sent.event_id)).toEqual({ status: "acked" });
      expect(db.prepare("SELECT run_state, proc_status, end_cause FROM thread_runs").all()).toEqual([
        { run_state: "ended", proc_status: "reaped", end_cause: "projectd_stop" },
      ]);
    } finally {
      db.close();
    }
  });
});

// M5-5 FS-3 (T2, 06 §2.2): `kill -9` of a real projectd between effect and commit for `reply`, `thread_start` and
// `files_put` (`PP_FAULT=<op>:<boundary>`), then a second start over the same state dir. After recovery there is no
// duplicate send, no duplicate thread, no orphan process and no slot still held by the dead daemon's run.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { terminal, tool } from "@pp/faux/script";
import { describe, expect, it } from "vitest";
import { createTestProject } from "../src/testing/project.ts";
import { tempDir } from "./helpers.ts";
import { trials } from "./fs-trials.ts";
import { alive, rows, startProjectd, until } from "./daemon-t2.ts";

const REPLY = terminal("reply", { event_ids: "$delivered", text: "all done", kind: "info" }, "r0");
// With a thread, the reply settles the request (D273): an outcome naming t1, so it holds whether t1 ended first or not.
const REPLY_OUTCOME = terminal(
  "reply",
  {
    event_ids: "$delivered",
    text: "all done",
    kind: "outcome",
    refs: { thread_ids: ["t1"] },
    outcomes: [{ item: 1, state: "done", note: "t1 did it" }],
  },
  "r0",
);
const START = tool("thread_start", { title: "Read the docs", type: "readonly", brief: "Read them." }, "s1");

const CASES = [
  { point: "reply:before_txn1", thread: false, file: false },
  { point: "reply:after_txn1", thread: false, file: false },
  { point: "thread_start:after_txn1", thread: true, file: false },
  { point: "files_put:after_effect", thread: true, file: true },
] as const;

describe("FS-3: kill -9 between effect and commit", () => {
  it.each(CASES.flatMap((c) => trials().map((trial) => ({ ...c, trial }))))(
    "PP_FAULT=$point, trial $trial",
    { timeout: 90_000 },
    async (c) => {
      const project = createTestProject(tempDir("pp-fs3-"));
      // pp-faux's cursor survives a respawn, so the second process goes on with the next step: each call that may be
      // killed is scripted twice, and the second is the redelivery whose identity must find the first (02 §2).
      project.writeScript("coordinator", { steps: c.thread ? [START, START, REPLY_OUTCOME] : [REPLY, REPLY] });
      const put = (id: string) => tool("files_put", { path: "out/result.txt", content: "the result" }, id);
      project.writeScript("t1", {
        steps: [
          ...(c.file ? [put("f1"), put("f2")] : []),
          terminal("report", { kind: "done", summary: "finished" }, "d1"),
        ],
      });

      const first = await startProjectd(project, { PP_FAULT: c.point });
      const client = await first.client();
      await client.call("message.send", { text: "please do it", client_msg_id: "m-1" }).catch(() => undefined);
      const ended = await first.exited;
      expect({
        signal: ended.signal,
        code: ended.code,
        stderr: ended.signal === "SIGKILL" ? "" : first.stderr().slice(-600),
      }).toMatchObject({ signal: "SIGKILL" });
      const orphans = rows<{ pid: number }>(project, "SELECT pid FROM thread_runs WHERE pid IS NOT NULL").map(
        (r) => r.pid,
      );

      const second = await startProjectd(project);
      await until(
        () =>
          rows(project, "SELECT 1 FROM events WHERE kind = 'operator_message' AND status = 'acked'").length === 1 &&
          (!c.thread || rows(project, "SELECT 1 FROM threads WHERE state = 'done'").length === 1),
        "the operator message acked and the thread done",
        60_000,
      );

      // One reply, one op of each kind, one thread: nothing doubled by the replay.
      // An outcome reply also carries projectd's state of record (D273).
      const sent = rows<{ text: string }>(
        project,
        "SELECT text FROM messages WHERE dir = 'out' AND author = 'coordinator'",
      );
      expect(sent.map((r) => r.text.split("\n\n")[0])).toEqual(["all done"]);
      expect(rows(project, "SELECT count(*) AS n FROM operations WHERE tool = 'reply' AND status = 'done'")).toEqual([
        { n: 1 },
      ]);
      expect(rows(project, "SELECT count(*) AS n FROM threads")).toEqual([{ n: c.thread ? 1 : 0 }]);
      if (c.thread) {
        expect(
          rows(project, "SELECT count(*) AS n FROM operations WHERE tool = 'thread_start' AND status = 'done'"),
        ).toEqual([{ n: 1 }]);
      }
      if (c.file) {
        const dir = join(project.paths.files, "t1");
        expect(readFileSync(join(dir, "out", "result.txt"), "utf8")).toBe("the result");
        expect(readdirSync(join(dir, "out")).filter((f) => f.startsWith(".pp-tmp-"))).toEqual([]);
        expect(rows(project, "SELECT status FROM operations WHERE tool = 'files_put'")).toEqual([{ status: "done" }]);
      }
      // The dead daemon's runs are all ended by recovery, and none of its children is still there.
      await until(
        () => rows(project, "SELECT 1 FROM thread_runs WHERE role = 'thread' AND run_state <> 'ended'").length === 0,
        "no thread run left holding a slot",
      );
      await until(() => orphans.every((p) => !alive(p)), "the first daemon's children gone", 30_000);
      if (c.file) {
        // The slot a crashed run held was freed by this row's recovery, not by waiting: its run ended `projectd_restart`.
        expect(rows(project, "SELECT end_cause FROM thread_runs WHERE role = 'thread' ORDER BY started_at")[0]).toEqual(
          {
            end_cause: "projectd_restart",
          },
        );
      }
      expect(existsSync(project.paths.projectDb)).toBe(true);
      second.child.kill("SIGTERM");
      expect((await second.exited).code).toBe(0);
    },
  );
});

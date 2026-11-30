// D273 (T2): the incident, replayed through a real pi coordinator over pp-faux. The operator asks for work; the thread
// ends; the coordinator acks the done hint with no_reply_needed, which used to pass the run-end check and idle. Now
// the terminal tool is refused (E_UNSETTLED) until the request is continued, carded or settled by an outcome reply.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { batch, terminal, text, tool } from "@pp/faux/script";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/load.ts";
import { PI_CATALOG_PRICES } from "../src/config/pi-catalog.ts";
import { addHint } from "../src/inbox/digest.ts";
import { FakeWorkspaceProvider } from "../src/testing/fake-workspace-provider.ts";
import { threadWorkspaceHooks } from "../src/thread/workspace-hooks.ts";
import { WorkspaceService } from "../src/workspace/service.ts";
import { type CoordHarness, type HarnessStore, startCoordinator } from "./coord-harness.ts";
import { tempDir } from "./helpers.ts";

function wiring(s: HarnessStore) {
  const provider = new FakeWorkspaceProvider({ root: s.project.repo, worktreesDir: tempDir("pp-wt-"), vcs: "git" });
  const config = loadConfig({ projectFile: s.project.paths.configToml, prices: PI_CATALOG_PRICES, env: {} });
  const workspace = new WorkspaceService({
    db: s.db,
    txns: s.txns,
    ops: s.ops,
    clock: s.clock,
    ids: s.ids,
    provider,
    hooks: threadWorkspaceHooks({ clock: s.clock, ids: s.ids, config }),
    limits: () => ({ snapshotMaxFiles: 1000, snapshotMaxBytes: 1 << 26 }),
  });
  return { workspace, threads: () => undefined, background: () => undefined };
}

function sessionText(h: CoordHarness): string {
  const dir = join(h.project.paths.sessions, "coordinator");
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => readFileSync(join(dir, f), "utf8"))
    .join("");
}

/** What the runtime does when a thread ends: its state, and the `done` hint that flushes the digest. */
function threadDone(h: CoordHarness, tid: string): string {
  h.db.prepare("UPDATE threads SET state = 'done', terminal_at = ? WHERE id = ?").run(h.clock.wallMs(), tid);
  const hint = h.db
    .transaction(() =>
      addHint(
        { db: h.db, clock: h.clock, ids: h.ids },
        { origin: "thread", threadId: tid, text: `${tid} done: finished`, flush: "done" },
        { windowMs: 60_000, maxHints: 100 },
      ),
    )
    .immediate();
  h.actor.kick();
  return hint.hintId;
}

const request = (h: CoordHarness) =>
  h.db.prepare("SELECT status, asked_msg_id FROM requests").get() as { status: string; asked_msg_id: string | null };
const items = (h: CoordHarness) =>
  h.db.prepare("SELECT n, state FROM request_items ORDER BY n").all() as { n: number; state: string }[];

describe("operator requests settle (D273)", () => {
  it(
    "the incident: no_reply_needed on a done hint is refused; a follow-up passes with the request open",
    {
      timeout: 120_000,
    },
    async () => {
      const h = await startCoordinator(
        {
          steps: [
            tool(
              "thread_start",
              {
                title: "Fix the parser",
                type: "readonly",
                brief: "Fix it. Done: fixed and the PRs are opened.",
                outcomes: ["the parser is fixed", "pull requests are open"],
              },
              "s1",
            ),
            terminal("reply", { event_ids: "$delivered", text: "Started t1.", kind: "info" }, "r0"),
            // The done hint arrives; the old behaviour acked it and went idle.
            terminal("no_reply_needed", { event_ids: "$delivered", reason: "noted" }, "n1"),
            text("nothing more to do"),
            tool(
              "thread_start",
              { event_ids: "$delivered", title: "Open the PRs", type: "readonly", follows: "t1", brief: "Open them." },
              "s2",
            ),
            terminal("reply", { event_ids: "$delivered", text: "t1 is done; t2 is on the PRs.", kind: "info" }, "r1"),
          ],
        },
        "",
        { threadTools: wiring },
      );
      const ev = h.send("fix it and create PRs");
      await h.until(() => h.event(ev).status === "acked" && h.state() === "idle", "first reply");
      expect(request(h)).toEqual({ status: "open", asked_msg_id: null });
      expect(items(h)).toEqual([
        { n: 1, state: "open" },
        { n: 2, state: "open" },
      ]);

      const hint = threadDone(h, "t1");
      await h.until(() => h.event(hint).status === "acked" && h.state() === "idle", "hint settled");
      const session = sessionText(h);
      expect(session).toContain("E_UNSETTLED");
      expect(session).toContain("fix it and create PRs");
      expect(h.audit("nudge_fired").length).toBeGreaterThan(0);
      // The follow-up inherited the request; it stays open and nothing is lost.
      expect(
        h.db.prepare("SELECT id, request_event_id AS r, parent_thread_id AS p FROM threads ORDER BY seq").all(),
      ).toEqual([
        { id: "t1", r: ev, p: null },
        { id: "t2", r: ev, p: "t1" },
      ]);
      expect(request(h).status).toBe("open");
    },
  );

  it(
    "a question for what only the operator can do keeps the request open; the outcome carries the state of record",
    {
      timeout: 120_000,
    },
    async () => {
      const h = await startCoordinator(
        {
          steps: [
            tool(
              "thread_start",
              { title: "Fix the parser", type: "readonly", brief: "Fix it.", outcomes: ["fixed", "PRs open"] },
              "s1",
            ),
            terminal("reply", { event_ids: "$delivered", text: "Started t1.", kind: "info" }, "r0"),
            batch([
              terminal(
                "reply",
                {
                  event_ids: "$delivered",
                  text: "Open the pull requests yourself, then answer: 1. done (recommended) 2. drop it",
                  kind: "question",
                },
                "c1",
              ),
              terminal(
                "reply",
                {
                  event_ids: "$delivered",
                  text: "1 of 2 done: fixed. Not done: the pull requests.",
                  kind: "outcome",
                  refs: { thread_ids: ["t1"] },
                  outcomes: [
                    { item: 1, state: "done", note: "t1 reported done" },
                    { item: 2, state: "not_done", note: "nobody here can open them" },
                  ],
                },
                "o1",
              ),
            ]),
          ],
        },
        "",
        { threadTools: wiring },
      );
      const ev = h.send("fix it and create PRs");
      await h.until(() => h.event(ev).status === "acked" && h.state() === "idle", "first reply");
      const hint = threadDone(h, "t1");
      await h.until(() => h.event(hint).status === "acked" && h.state() === "idle", "outcome reply");
      const r = request(h);
      expect(r.status).toBe("open");
      expect(r.asked_msg_id).not.toBeNull();
      expect(items(h)).toEqual([
        { n: 1, state: "done" },
        { n: 2, state: "not_done" },
      ]);
      const outcome = h.posts().find((p) => p.kind === "outcome");
      expect(outcome?.text).toContain("State of record (projectd, from the store):");
      expect(outcome?.text).toContain("t1 (readonly) done");
      // The question is unanswered and nothing is live: the run passed and the coordinator may idle (K7) (D287).
      expect(h.db.prepare("SELECT kind FROM messages WHERE id = ?").get(r.asked_msg_id)).toEqual({ kind: "question" });
      expect(h.db.prepare("SELECT count(*) AS n FROM decisions").get()).toEqual({ n: 0 });
    },
  );

  it(
    "D274: an external write settles on the cited URL; the pushed branch projectd saw is labelled observed",
    {
      timeout: 120_000,
    },
    async () => {
      const h = await startCoordinator(
        {
          steps: [
            tool(
              "thread_start",
              { title: "Fix the parser", type: "code", brief: "Fix it and open a PR.", outcomes: ["fixed", "PR open"] },
              "s1",
            ),
            terminal("reply", { event_ids: "$delivered", text: "Started t1.", kind: "info" }, "r0"),
            terminal(
              "reply",
              {
                event_ids: "$delivered",
                text: "Both done.",
                kind: "outcome",
                refs: { thread_ids: ["t1"] },
                outcomes: [
                  { item: 1, state: "done", note: "tests pass", cited: "branch pp/t1-fix-the-parser" },
                  {
                    item: 2,
                    state: "done",
                    note: "t1 reported the PR",
                    cited: "https://example.test/acme/repo/pull/7",
                  },
                ],
              },
              "o1",
            ),
          ],
        },
        "",
        { threadTools: wiring },
      );
      const ev = h.send("fix it and create PRs");
      await h.until(() => h.event(ev).status === "acked" && h.state() === "idle", "first reply");
      // What `observe` records at done when its read-only `git ls-remote` sees the thread's own push.
      h.db
        .prepare(
          "UPDATE workspaces SET push_remote = 'origin', pushed_sha = ?, branch = 'pp/t1-fix-the-parser' WHERE thread_id = 't1'",
        )
        .run("a".repeat(40));
      const hint = threadDone(h, "t1");
      await h.until(() => h.event(hint).status === "acked" && h.state() === "idle", "outcome reply");
      expect(request(h).status).toBe("done");
      expect(h.db.prepare("SELECT n, cited, evidence FROM request_items ORDER BY n").all()).toEqual([
        { n: 1, cited: "branch pp/t1-fix-the-parser", evidence: "observed" },
        { n: 2, cited: "https://example.test/acme/repo/pull/7", evidence: "cited" },
      ]);
      const outcome = h.posts().find((p) => p.kind === "outcome");
      expect(outcome?.text).toContain("on origin at aaaaaaaaaa (seen by projectd)");
    },
  );
});

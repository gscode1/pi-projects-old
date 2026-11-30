// D300/D301 (T1): the pinned brief and a follow-up's parent context, rendered from store facts. The spawn path and
// `thread_start` with `follows` are covered in thread-tools.test.ts; the fences in sections-catchup.test.ts.

import { describe, expect, it } from "vitest";
import { parentFacts, renderBrief, renderParent, threadBriefSections } from "../src/thread/brief.ts";
import { threadStore } from "./thread-fixture.ts";

describe("pinned brief (D300)", () => {
  it("a thread without a brief event (started before D300) pins its stored brief", () => {
    const s = threadStore();
    s.thread(1);
    expect(threadBriefSections(s.db, "t1")).toEqual({ brief: "brief", parentThread: "" });
  });

  it("outcomes follow the text as a numbered list; no outcomes leave the text as it is", () => {
    expect(renderBrief({ text: "Do X." })).toBe("Do X.");
    expect(renderBrief({ text: "Do X.\n", outcomes: ["a", "b"] })).toBe(
      "Do X.\n\nThe operator's stated outcomes (part of the definition of done):\n1. a\n2. b",
    );
  });
});

describe("parent context (D301)", () => {
  it("a parent without a report or workspace still names itself and its brief", () => {
    const s = threadStore();
    s.thread(1, { state: "failed" });
    const p = parentFacts(s.db, "t1");
    expect(p).toEqual({
      thread_id: "t1",
      title: "thread 1",
      brief: "brief",
      record: "t1 (readonly) failed; last report: none; no files saved",
    });
    expect(renderParent(p)).toBe(
      'This thread follows t1 ("thread 1").\n\n' +
        "State of record (projectd, from the store): t1 (readonly) failed; last report: none; no files saved\n\n" +
        "Last report: none.\n\nIts brief:\nbrief",
    );
    expect(renderParent(undefined)).toBe("");
  });

  it("caps the parent's brief at 8 KiB on a character boundary", () => {
    const s = threadStore();
    s.thread(1, { state: "done" });
    s.db.prepare("UPDATE threads SET brief = ? WHERE id = 't1'").run("é".repeat(5000));
    const brief = parentFacts(s.db, "t1").brief;
    expect(brief.endsWith(" [cut]")).toBe(true);
    expect(Buffer.byteLength(brief.slice(0, -" [cut]".length), "utf8")).toBe(8192);
  });
});

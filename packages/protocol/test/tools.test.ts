// M3-2: the 23 role-tool schemas, the views and the error-text mapping (04 §1.1-§1.3, 03 §2.3).

import type { TSchema } from "typebox";
import Value from "typebox/value";
import { describe, expect, it } from "vitest";
import {
  DecisionView,
  isRelPath,
  MessageView,
  ObligationView,
  ROLE_TOOLS,
  ReportView,
  StatusView,
  TOOL_NAMES,
  TOOLS,
  ThreadView,
  type ToolName,
  toolErrorText,
  WorkspaceView,
} from "../src/index.ts";

const U = (c: string) => `01J${c.repeat(23)}`; // a valid ULID
const E1 = U("A");
const E2 = U("B");
const SHA = "a".repeat(64);

const THREAD: ThreadView = {
  thread_id: "t1",
  seq: 1,
  title: "Fix the build",
  type: "code",
  state: "running",
  state_since: 1,
  active_ms: 0,
  deadline_ms: 3_600_000,
  restarts_used: 0,
  extensions: 0,
  cap_raises: 0,
  cost_usd: 0.25,
  created_at: 1,
};
const WORKSPACE: WorkspaceView = { kind: "worktree", status: "active", branch: "pp/t1", base_dirty: false };

/** Per tool: the smallest valid args, a full valid args, and a valid result. */
const EXAMPLES: Record<ToolName, { min: unknown; full: unknown; result: unknown }> = {
  reply: {
    min: { event_ids: [E1], text: "done", kind: "outcome" },
    full: { event_ids: [E1, E2], text: "done", kind: "ack", refs: { thread_ids: ["t1"], decision_ids: [E2] } },
    result: { message_id: E1, unacked: [], replayed: false },
  },
  no_reply_needed: {
    min: { event_ids: [E1], reason: "noise" },
    full: { event_ids: [E1], reason: "noise" },
    result: { acked: [E1], unacked: [E2], replayed: true },
  },
  decision_request: {
    min: { event_ids: [E1], question: "Which?", options: ["a", "b"], recommended: 0, reason: "r" },
    full: {
      event_ids: [E1],
      question: "Which?",
      options: ["a", "b", "c", "d"],
      recommended: 3,
      reason: "r",
      thread_id: "t2",
      ticket_id: "tk1",
    },
    result: { decision_id: E1, unacked: [], replayed: false },
  },
  decision_close: {
    min: { decision_id: E1, option: 1, operator_message_id: E2 },
    full: { decision_id: E1, option: 3, operator_message_id: E2 },
    result: { decision_id: E1, status: "resolved", replayed: false },
  },
  thread_start: {
    min: { title: "Fix CI", type: "readonly", brief: "look" },
    full: {
      event_ids: [E1],
      title: "Fix the flaky test",
      type: "code",
      brief: "b",
      model: "m",
      follows: "t3",
      base: "main",
    },
    result: {
      thread_id: "t4",
      state: "queued",
      unacked: [],
      workspace: {
        kind: "worktree",
        status: "creating",
        branch: "pp/t4",
        base_dirty: true,
        dirty_count: 2,
        includes_uncommitted: false,
      },
      replayed: false,
    },
  },
  thread_send: {
    min: { thread_id: "t1", text: "go on" },
    full: { thread_id: "t1", text: "yes", ticket_id: "tk1", event_ids: [E1] },
    result: { event_id: E1, thread_state: "ready", unacked: [], replayed: false },
  },
  thread_read: {
    min: { thread_id: "t1" },
    full: { thread_id: "t1", reports: 10, include_brief: true },
    result: {
      thread: THREAD,
      reports: [{ report_id: E1, kind: "checkpoint", summary: "s", created_at: 2 }],
      obligations: [{ kind: "timer", id: "tm1", status: "open", fire_at: 9, created_at: 2 }],
      workspace: WORKSPACE,
      replayed: false,
    },
  },
  thread_list: {
    min: {},
    full: { states: ["running", "waiting_operator"], limit: 100 },
    result: { threads: [THREAD], replayed: false },
  },
  thread_restart: {
    min: { thread_id: "t1", reason: "stuck" },
    full: { thread_id: "t1", reason: "stuck", event_ids: [E1] },
    result: { thread_id: "t1", state: "queued", decision_id: E2, unacked: [], replayed: false },
  },
  thread_cancel: {
    min: { thread_id: "t1", reason: "moot" },
    full: { thread_id: "t1", reason: "moot", event_ids: [E1] },
    result: { thread_id: "t1", state: "cancelled", unacked: [E2], replayed: false },
  },
  thread_close: {
    min: { thread_id: "t1" },
    full: { thread_id: "t1" },
    result: { thread_id: "t1", state: "closed", branch: "pp/t1", replayed: false },
  },
  memory_get: {
    min: {},
    full: { keys: ["build/cmd"], prefix: "build/" },
    result: {
      rows: [{ key: "build/cmd", value: "pnpm check", provenance: "[decision D1]", revision: 2 }],
      replayed: false,
    },
  },
  memory_set: {
    min: { key: "build/cmd", value: "pnpm check", source_id: E1, expected_revision: 0 },
    full: { key: "build/cmd", value: "pnpm check", source_id: E1, expected_revision: 3, expires_at: 99 },
    result: { key: "build/cmd", revision: 1, replayed: false },
  },
  memory_delete: {
    min: { key: "build/cmd", expected_revision: 1, source_id: E1 },
    full: { key: "build/cmd", expected_revision: 2, source_id: E1 },
    result: { key: "build/cmd", deleted: true, replayed: false },
  },
  files_list: {
    min: {},
    full: { thread_id: "t2", prefix: "out/" },
    result: { files: [{ path: "out/a.md", size: 3, sha256: SHA, mtime: 1 }], replayed: false },
  },
  files_read: {
    min: { path: "notes.md" },
    full: { path: "out/..x/.a/b.md", offset: 0, max_bytes: 262_144 },
    result: { path: "notes.md", content: "hi", encoding: "utf8", eof: true, size: 2, replayed: false },
  },
  files_put: {
    min: { path: "notes.md", content: "x" },
    full: { path: "out/notes.md", content: "eA==", encoding: "base64" },
    result: { path: "out/notes.md", size: 1, sha256: SHA, replayed: false },
  },
  wake_me: {
    min: { in_minutes: 1, reason: "poll" },
    full: { in_minutes: 1440, target: "ci", reason: "poll" },
    result: { timer_id: "tm1", fire_at: 60_000, floored: false, replaced: true, replayed: false },
  },
  checklist_set: {
    min: { items: [] },
    full: { items: [{ text: "write tests", done: true }] },
    result: { revision: 4, replayed: false },
  },
  report: {
    min: { kind: "done", summary: "ok" },
    full: {
      kind: "checkpoint",
      summary: "half",
      next: "rest",
      deliverables: { files: ["out/r.md"], commands: ["pnpm check"] },
    },
    result: { report_id: E1, accepted: true, replayed: false },
  },
  ask_coordinator: {
    min: { question: "Which branch?" },
    full: { question: "Which branch?", options: ["main", "dev"], context: "c" },
    result: { ticket_id: "tk1", replayed: false },
  },
  propose_fact: {
    min: { key: "build/cmd", value: "pnpm check", evidence: "package.json" },
    full: { key: "build/cmd", value: "pnpm check", evidence: "package.json" },
    result: { proposal_id: "p1", replayed: false },
  },
  web_fetch: {
    min: { url: "https://example.com/" },
    full: { url: "HTTP://example.com/a", max_bytes: 1 },
    result: {
      url: "https://example.com/",
      final_url: "https://example.com/",
      status: 200,
      content_type: "text/html",
      content: "<fetched-content>x</fetched-content>",
      truncated: false,
      replayed: false,
    },
  },
};

/** Per tool: args that must fail (bounds, patterns, enums, missing required fields). */
const INVALID: [ToolName, string, unknown][] = [
  ["reply", "no event ids", { event_ids: [], text: "x", kind: "info" }],
  ["reply", "51 event ids", { event_ids: Array(51).fill(E1), text: "x", kind: "info" }],
  ["reply", "non-ULID event id", { event_ids: ["e1"], text: "x", kind: "info" }],
  ["reply", "text over 4000", { event_ids: [E1], text: "x".repeat(4001), kind: "info" }],
  ["reply", "empty text", { event_ids: [E1], text: "", kind: "info" }],
  ["reply", "unknown kind", { event_ids: [E1], text: "x", kind: "notice" }],
  ["reply", "unknown refs field", { event_ids: [E1], text: "x", kind: "info", refs: { cards: [] } }],
  ["no_reply_needed", "reason over 200", { event_ids: [E1], reason: "x".repeat(201) }],
  ["decision_request", "one option", { event_ids: [E1], question: "q", options: ["a"], recommended: 0, reason: "r" }],
  [
    "decision_request",
    "five options",
    { event_ids: [E1], question: "q", options: ["a", "b", "c", "d", "e"], recommended: 0, reason: "r" },
  ],
  [
    "decision_request",
    "recommended 4",
    { event_ids: [E1], question: "q", options: ["a", "b"], recommended: 4, reason: "r" },
  ],
  [
    "decision_request",
    "option over 120",
    { event_ids: [E1], question: "q", options: ["a", "b".repeat(121)], recommended: 0, reason: "r" },
  ],
  ["decision_request", "no event ids", { question: "q", options: ["a", "b"], recommended: 0, reason: "r" }],
  ["decision_close", "option -1", { decision_id: E1, option: -1, operator_message_id: E2 }],
  ["decision_close", "non-integer option", { decision_id: E1, option: 1.5, operator_message_id: E2 }],
  ["thread_start", "title under 3", { title: "ab", type: "code", brief: "b" }],
  ["thread_start", "title over 60", { title: "x".repeat(61), type: "code", brief: "b" }],
  ["thread_start", "unknown type", { title: "Fix CI", type: "write", brief: "b" }],
  ["thread_start", "brief over 8000", { title: "Fix CI", type: "code", brief: "x".repeat(8001) }],
  ["thread_start", "bad follows", { title: "Fix CI", type: "code", brief: "b", follows: "1" }],
  ["thread_send", "bad thread id", { thread_id: "T1", text: "x" }],
  ["thread_read", "reports 11", { thread_id: "t1", reports: 11 }],
  ["thread_list", "limit 0", { limit: 0 }],
  ["thread_list", "limit 101", { limit: 101 }],
  ["thread_list", "unknown state", { states: ["paused"] }],
  ["thread_restart", "no reason", { thread_id: "t1" }],
  ["thread_cancel", "reason over 300", { thread_id: "t1", reason: "x".repeat(301) }],
  ["thread_close", "no thread", {}],
  ["memory_get", "51 keys", { keys: Array(51).fill("a") }],
  ["memory_get", "uppercase key", { keys: ["Build"] }],
  ["memory_get", "prefix over 64", { prefix: "x".repeat(65) }],
  ["memory_set", "key over 64", { key: "a".repeat(65), value: "v", source_id: E1, expected_revision: 0 }],
  ["memory_set", "key starts with a dot", { key: ".a", value: "v", source_id: E1, expected_revision: 0 }],
  ["memory_set", "value over 300", { key: "a", value: "v".repeat(301), source_id: E1, expected_revision: 0 }],
  ["memory_set", "negative revision", { key: "a", value: "v", source_id: E1, expected_revision: -1 }],
  ["memory_delete", "revision 0", { key: "a", expected_revision: 0, source_id: E1 }],
  ["files_list", "prefix over 200", { prefix: "x".repeat(201) }],
  ["files_read", "absolute path", { path: "/etc/passwd" }],
  ["files_read", "dot-dot segment", { path: "a/../../b" }],
  ["files_read", "leading dot-dot", { path: "../b" }],
  ["files_read", "dot segment", { path: "./b" }],
  ["files_read", "empty segment", { path: "a//b" }],
  ["files_read", "trailing slash", { path: "a/" }],
  ["files_read", "path over 200", { path: "x".repeat(201) }],
  ["files_read", "max_bytes over 256 KiB", { path: "a", max_bytes: 262_145 }],
  ["files_read", "negative offset", { path: "a", offset: -1 }],
  ["files_put", "content over 512 KiB", { path: "a", content: "x".repeat(524_289) }],
  ["files_put", "unknown encoding", { path: "a", content: "x", encoding: "hex" }],
  ["wake_me", "0 minutes", { in_minutes: 0, reason: "r" }],
  ["wake_me", "over 24 h", { in_minutes: 1441, reason: "r" }],
  ["wake_me", "target over 120", { in_minutes: 5, reason: "r", target: "x".repeat(121) }],
  ["checklist_set", "31 items", { items: Array(31).fill({ text: "t", done: false }) }],
  ["checklist_set", "item text over 200", { items: [{ text: "x".repeat(201), done: false }] }],
  ["checklist_set", "unknown item field", { items: [{ text: "t", done: false, owner: "me" }] }],
  ["report", "unknown kind", { kind: "blocked", summary: "s" }],
  ["report", "summary over 1024 chars", { kind: "done", summary: "x".repeat(1025) }],
  ["report", "21 commands", { kind: "done", summary: "s", deliverables: { commands: Array(21).fill("c") } }],
  ["report", "deliverable outside", { kind: "done", summary: "s", deliverables: { files: ["../x"] } }],
  ["ask_coordinator", "question over 1000", { question: "x".repeat(1001) }],
  ["ask_coordinator", "one option", { question: "q", options: ["a"] }],
  ["propose_fact", "evidence over 500", { key: "a", value: "v", evidence: "x".repeat(501) }],
  ["web_fetch", "file scheme", { url: "file:///etc/passwd" }],
  ["web_fetch", "url over 2000", { url: `https://x/${"a".repeat(2000)}` }],
  ["web_fetch", "max_bytes 0", { url: "https://x/", max_bytes: 0 }],
];

const omit = (o: Record<string, unknown>, k: string) => Object.fromEntries(Object.entries(o).filter(([x]) => x !== k));

/** Every object in an args schema is closed (04 §1.1: strict, `additionalProperties: false`). */
function openObjects(s: TSchema, path = "$"): string[] {
  const node = s as Record<string, unknown>;
  const out: string[] = [];
  if (node.type === "object" && node.additionalProperties !== false) out.push(path);
  for (const [k, v] of Object.entries(node)) {
    if (k === "properties" && typeof v === "object" && v !== null) {
      for (const [p, sub] of Object.entries(v)) out.push(...openObjects(sub as TSchema, `${path}.${p}`));
    } else if (k === "items" || k === "anyOf") {
      for (const sub of [v].flat()) out.push(...openObjects(sub as TSchema, `${path}[]`));
    }
  }
  return out;
}

describe("role tools (04 §1.2, 03 §2.3)", () => {
  it("are the 23 tools of 04 §1.2", () => {
    expect(TOOL_NAMES).toHaveLength(23);
  });

  it("per-role allowlists equal the 03 §2.3 matrix", () => {
    const set = (xs: readonly string[]) => [...xs].sort();
    expect(set(ROLE_TOOLS.coordinator)).toEqual(
      set([
        "reply",
        "no_reply_needed",
        "decision_request",
        "decision_close",
        "thread_start",
        "thread_send",
        "thread_read",
        "thread_list",
        "thread_restart",
        "thread_cancel",
        "thread_close",
        "memory_get",
        "memory_set",
        "memory_delete",
        "files_list",
        "files_read",
        "wake_me",
        "checklist_set",
      ]),
    );
    const thread = [
      "memory_get",
      "files_list",
      "files_read",
      "files_put",
      "report",
      "ask_coordinator",
      "propose_fact",
      "wake_me",
      "checklist_set",
    ];
    expect(set(ROLE_TOOLS.code)).toEqual(set(thread));
    expect(set(ROLE_TOOLS.readonly)).toEqual(set([...thread, "web_fetch"]));
    expect(new Set([...ROLE_TOOLS.coordinator, ...ROLE_TOOLS.readonly, ...ROLE_TOOLS.code]).size).toBe(23);
  });

  it("terminal tools are reply, no_reply_needed, decision_request and report", () => {
    expect(TOOL_NAMES.filter((n) => TOOLS[n].terminal).sort()).toEqual(
      ["decision_request", "no_reply_needed", "reply", "report"].sort(),
    );
  });

  it("ack-taking tools are the 04 §1.1 list: event_ids in, unacked: string[] in every result", () => {
    const acking = TOOL_NAMES.filter((n) => TOOLS[n].acks);
    expect(acking.sort()).toEqual(
      [
        "reply",
        "decision_request",
        "no_reply_needed",
        "thread_start",
        "thread_send",
        "thread_restart",
        "thread_cancel",
      ].sort(),
    );
    for (const n of TOOL_NAMES) {
      const { args, result } = TOOLS[n];
      expect("event_ids" in args.properties, n).toBe(TOOLS[n].acks);
      expect("unacked" in result.properties, n).toBe(TOOLS[n].acks);
      if (!TOOLS[n].acks) continue;
      expect(result.required, n).toContain("unacked");
      const ok = EXAMPLES[n].result as Record<string, unknown>;
      const without = omit(ok, "unacked");
      expect(Value.Check(result, without), `${n} without unacked`).toBe(false);
      expect(Value.Check(result, { ...ok, unacked: [1] }), `${n} with non-string unacked`).toBe(false);
    }
  });

  it("every result carries replayed (04 §1.1)", () => {
    for (const n of TOOL_NAMES) {
      expect(TOOLS[n].result.required, n).toContain("replayed");
      const without = omit(EXAMPLES[n].result as Record<string, unknown>, "replayed");
      expect(Value.Check(TOOLS[n].result, without), n).toBe(false);
    }
  });

  it("every args schema is strict, to any depth", () => {
    for (const n of TOOL_NAMES) expect(openObjects(TOOLS[n].args), n).toEqual([]);
  });

  it("every tool has a model-facing description", () => {
    for (const n of TOOL_NAMES) expect(TOOLS[n].description.length, n).toBeGreaterThan(20);
  });
});

describe.each(TOOL_NAMES)("schema of %s", (name) => {
  const spec = TOOLS[name];
  const ex = EXAMPLES[name];

  it("accepts its minimal and full args and its result", () => {
    expect([...Value.Errors(spec.args, ex.min)]).toEqual([]);
    expect([...Value.Errors(spec.args, ex.full)]).toEqual([]);
    expect([...Value.Errors(spec.result, ex.result)]).toEqual([]);
  });

  it("rejects an unknown top-level field and accepts one in the result (additive minor versions)", () => {
    expect(Value.Check(spec.args, { ...(ex.min as object), surprise: 1 })).toBe(false);
    expect(Value.Check(spec.result, { ...(ex.result as object), surprise: 1 })).toBe(true);
  });

  const cases = INVALID.filter(([n]) => n === name);
  if (cases.length > 0) {
    it.each(cases.map(([, what, args]) => [what, args] as const))("rejects %s", (_what, args) => {
      expect(Value.Check(spec.args, args)).toBe(false);
    });
  }
});

describe("views (04 §1.3)", () => {
  const cases: [string, TSchema, Record<string, unknown>, Record<string, unknown>][] = [
    ["ThreadView", ThreadView, THREAD, { state: "paused" }],
    ["ThreadView", ThreadView, { ...THREAD, parent_thread_id: "t0", terminal_at: 5, state_cause: "x" }, { seq: 0 }],
    [
      "ReportView",
      ReportView,
      { report_id: E1, kind: "done", summary: "s", next: "n", head_sha: SHA, created_at: 1 },
      { kind: "blocked" },
    ],
    [
      "ObligationView",
      ObligationView,
      { kind: "decision", id: E1, status: "resolved", decision_id: E1, question: "q", created_at: 1 },
      { kind: "job" },
    ],
    ["WorkspaceView", WorkspaceView, { ...WORKSPACE, snapshot_skipped: { files: 1, bytes: 2 } }, { status: "gone" }],
    [
      "MessageView",
      MessageView,
      {
        message_id: E1,
        dir: "out",
        author: "coordinator",
        kind: "outcome",
        text: "t",
        created_at: 1,
        acks: [E2],
        in_reply_to_message_ids: [E2],
      },
      { author: "thread" },
    ],
    [
      "DecisionView",
      DecisionView,
      {
        decision_id: E1,
        thread_id: "t1",
        origin: "coordinator",
        question: "q",
        options: ["a", "b"],
        recommended: 1,
        reason: "r",
        status: "resolved",
        answer: 0,
        resolved_by: "operator",
        ticket_ids: ["tk1"],
        created_at: 1,
      },
      { options: ["a"] },
    ],
    [
      "StatusView",
      StatusView,
      {
        project_id: "p1",
        mode: { coord_mode: "normal", capped: false, safe: false },
        coordinator: "settled",
        threads: { running: 2, done: 1 },
        open_cards: 0,
        unseen: 3,
        cost_24h_usd: 1.5,
        reserve_24h_usd: 0,
        push_failing: false,
        uncertain_ops: 0,
        unkillable_runs: 0,
      },
      { coordinator: "asleep" },
    ],
  ];

  it.each(cases)("%s accepts a valid value and rejects a bad field", (_n, schema, valid, bad) => {
    expect([...Value.Errors(schema, valid)]).toEqual([]);
    expect(Value.Check(schema, { ...valid, ...bad })).toBe(false);
  });

  it("StatusView rejects a negative thread count", () => {
    const v = cases.find(([n]) => n === "StatusView")?.[2] ?? {};
    expect(Value.Check(StatusView, { ...v, threads: { running: -1 } })).toBe(false);
  });
});

describe("error mapping (04 §1.1)", () => {
  it('maps an error frame to "<code>: <message>"', () => {
    expect(toolErrorText({ code: "E_NEEDS_REPLY", message: "event 01J… is from the operator" })).toBe(
      "E_NEEDS_REPLY: event 01J… is from the operator",
    );
  });
});

describe("RelPath code check", () => {
  it.each([
    ["a/b.md", true],
    ["..a", true],
    [".hidden", true],
    ["a/../b", false],
    ["/a", false],
    ["a\0b", false],
    ["é", false], // NFD
    ["é", true],
  ])("%j → %s", (p, ok) => {
    expect(isRelPath(p)).toBe(ok);
  });
});

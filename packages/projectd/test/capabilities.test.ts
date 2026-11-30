// D273 (T1): the generated `<capabilities>` text comes from enforced facts only: the tool allowlists, the config keys
// it lists and the operator verbs that exist. The coordinator's rendered example is pinned as a snapshot.

import { OPERATOR_VERBS, ROLE_TOOLS } from "@pp/protocol";
import { describe, expect, it } from "vitest";
import { capabilitiesHash, renderCapabilities, welcomeSections } from "../src/prompts/index.ts";

const LOCAL = { deliverPush: false, pushRemote: "origin" };

describe("<capabilities> (D273 rule 4)", () => {
  it("names exactly each role's tool allowlist", () => {
    for (const role of ["coordinator", "readonly", "code"] as const) {
      const text = renderCapabilities(role, LOCAL);
      expect(text).toContain(`tools ${ROLE_TOOLS[role].join(", ")}`);
    }
  });

  it("the coordinator text, deliver.push off (snapshot)", () => {
    expect(renderCapabilities("coordinator", LOCAL)).toMatchInlineSnapshot(`
      "You (coordinator): tools reply, no_reply_needed, decision_request, decision_close, thread_start, thread_send, thread_read, thread_list, thread_restart, thread_cancel, thread_close, memory_get, memory_set, memory_delete, files_list, files_read, wake_me, checklist_set. No shell, no files of your own, no network.
      Thread types you can start:
      - readonly thread: tools memory_get, files_list, files_read, files_put, wake_me, checklist_set, report, ask_coordinator, propose_fact, web_fetch. No shell, no repository edits, no workspace (it reads the project root). Web: web_fetch only (public http(s) GET, no credentials, at most 256 KiB).
      - code thread: tools memory_get, files_list, files_read, files_put, wake_me, checklist_set, report, ask_coordinator, propose_fact, plus a shell (bash) in its own git worktree on its own branch (the project root itself if the project is not a git repository). Network from its shell is unverified.
      Finished work stays on this machine: nothing is pushed unless the operator runs \`pp deliver <thread>\`.
      Operator verbs that exist: \`pp send <text>\` (message the coordinator); \`pp status\` (see the project, open requests and cards); \`pp decide <card> <option>\` (answer a decision card); \`pp deliver <thread>\` (push a finished code thread's branch to the remote); \`pp attach <thread>\` (talk to a running thread); \`pp thread cancel|close|restart <thread>\` (end or restart a thread).
      Anything not listed here is unverified: have a thread check and report, or ask the operator."
    `);
  });

  it("deliver.push and the remote are the only facts that change the delivery line", () => {
    const on = renderCapabilities("coordinator", { deliverPush: true, pushRemote: "origin" });
    expect(on).toContain('pushes its branch to remote "origin"');
    expect(renderCapabilities("coordinator", { deliverPush: true, pushRemote: "none" })).toContain("nothing is pushed");
    expect(capabilitiesHash("coordinator", LOCAL)).not.toBe(
      capabilitiesHash("coordinator", { ...LOCAL, deliverPush: true }),
    );
  });

  it("names every operator verb of the shared table, and ends with the unverified rule", () => {
    const text = renderCapabilities("code", LOCAL);
    for (const v of OPERATOR_VERBS) expect(text).toContain(v.usage);
    expect(text.trimEnd().endsWith("have a thread check and report, or ask the operator.")).toBe(true);
  });

  it("travels in welcome.sections.capabilities", () => {
    const s = welcomeSections("code", { instructions: "", memory: [], repoContext: "", nowMs: 0, capabilities: LOCAL });
    expect(s.capabilities).toBe(renderCapabilities("code", LOCAL));
  });
});

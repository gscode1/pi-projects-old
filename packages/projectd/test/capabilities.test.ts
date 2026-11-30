// D273 (T1): the generated `<capabilities>` text comes from enforced facts only: the tool allowlists, the config keys
// it lists and the operator verbs that exist. The coordinator's rendered example is pinned as a snapshot.

import { OPERATOR_VERBS, ROLE_TOOLS } from "@pp/protocol";
import { describe, expect, it } from "vitest";
import { capabilitiesHash, renderCapabilities, welcomeSections } from "../src/prompts/index.ts";

const LOCAL = { pushRemote: "origin", sshAgent: true, passthrough: [] as string[] };

describe("<capabilities> (D273 rule 4)", () => {
  it("names exactly each role's tool allowlist", () => {
    for (const role of ["coordinator", "readonly", "code"] as const) {
      const text = renderCapabilities(role, LOCAL);
      expect(text).toContain(`tools ${ROLE_TOOLS[role].join(", ")}`);
    }
  });

  it("the coordinator text, snapshot", () => {
    expect(renderCapabilities("coordinator", LOCAL)).toMatchInlineSnapshot(`
      "You (coordinator): tools reply, no_reply_needed, decision_request, decision_close, thread_start, thread_send, thread_read, thread_list, thread_restart, thread_cancel, thread_close, memory_get, memory_set, memory_delete, files_list, files_read, wake_me, checklist_set. No shell, no files of your own, no network.
      Thread types you can start:
      - readonly thread: tools memory_get, files_list, files_read, files_put, wake_me, checklist_set, report, ask_coordinator, propose_fact, web_fetch. No shell, no repository edits, no workspace (it reads the project root). Web: web_fetch only (public http(s) GET, no credentials, at most 256 KiB).
      - code thread: tools memory_get, files_list, files_read, files_put, wake_me, checklist_set, report, ask_coordinator, propose_fact, plus a shell (bash) in its own git worktree on its own branch (the project root itself if the project is not a git repository). Its shell runs as the operator's OS user, so what that user can reach is reachable: files, the network, and the credentials in HOME (for example \`gh\` auth and git credential helpers). The operator's SSH agent socket is passed to it. No extra environment variables are passed. Whether a given remote or service accepts it is unverified until a thread tries.
      projectd pushes nothing by itself; the operator can run \`pp deliver <thread>\` to push a done thread's branch. A code thread may change state outside its worktree (push, open a pull request, deploy, post) in its own shell when asked. projectd checks only that its branch is on the remote (\`git ls-remote origin\`, read-only, when the thread is done); a URL or ID a thread reports is cited, not verified.
      Operator verbs that exist: \`pp send <text>\` (message the coordinator); \`pp status\` (see the project, open requests and cards); \`pp decide <card> <option>\` (answer a decision card); \`pp deliver <thread>\` (push a finished code thread's branch to the remote); \`pp attach <thread>\` (talk to a running thread); \`pp thread cancel|close|restart <thread>\` (end or restart a thread).
      Anything not listed here is unverified: have a thread check and report, or ask the operator."
    `);
  });

  it("the remote is the only live key that changes the delivery line; no deliver.push exists (D280)", () => {
    expect(renderCapabilities("coordinator", { ...LOCAL, pushRemote: null })).not.toContain("git ls-remote");
    expect(renderCapabilities("coordinator", LOCAL)).toContain("projectd pushes nothing by itself");
    expect(capabilitiesHash("coordinator", LOCAL)).not.toBe(
      capabilitiesHash("coordinator", { ...LOCAL, pushRemote: "up" }),
    );
  });

  it("code threads: shell as the OS user, ssh agent on/off and passthrough names only (D274)", () => {
    const on = renderCapabilities("coordinator", { ...LOCAL, passthrough: ["GH_TOKEN", "NPM_TOKEN"] });
    expect(on).toContain("runs as the operator's OS user");
    expect(on).toContain("SSH agent socket is passed");
    expect(on).toContain("Environment variables passed by the operator: GH_TOKEN, NPM_TOKEN.");
    const off = renderCapabilities("code", { ...LOCAL, sshAgent: false });
    expect(off).toContain("No SSH agent socket is passed");
    expect(off).toContain("No extra environment variables are passed.");
    expect(off).toContain("git ls-remote origin");
    expect(renderCapabilities("readonly", LOCAL)).not.toContain("SSH agent");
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

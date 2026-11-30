// What `pp init` writes besides config.toml (04 §5, D178-D181): the instructions.md template, the ntfy topic and the
// warnings the operator must see once. Pure functions, so the T1 tests can pin the text.

import { randomBytes } from "node:crypto";

/** 128 random bits as 32 hex characters: the ntfy topic is the only secret of a send-only channel (03 §5). */
export function generateNtfyTopic(bytes: (n: number) => Buffer = randomBytes): string {
  return bytes(16).toString("hex");
}

/** The operator-owned file the coordinator reads pinned (PRD §3.5). Comments only: an unedited file adds no rules. */
export function instructionsTemplate(root: string): string {
  return [
    "# Project instructions",
    "",
    `<!-- ${root} -->`,
    "<!-- Written by `pp init`. The coordinator reads this file pinned, as operator-authored text that ranks above",
    "     memory and repo context. A change is used only after you confirm it. Rules the coordinator must never break",
    "     belong in projectd config, not here: this file is guidance. Delete these comments and write your own. -->",
    "",
    "## Goals",
    "",
    "## How I like to work",
    "",
    "## Never do without asking",
    "",
  ].join("\n");
}

/** Shown on every init: the threat model (03 §5) and the missing irreversible gate (D3), and non-git (02 §5). */
export function initWarnings(vcs: "git" | "none"): string[] {
  const out: string[] = [];
  if (vcs === "none") {
    out.push("not a git repository: code threads need git (02 §5), and there is no snapshot or rollback without it");
  }
  out.push(
    "threat model (03 §5): a hostile thread, or code a code thread runs, acts as your OS user: it can read ~/.pi/agent/auth.json and your files, and use the network",
    "no irreversible gate in v1 (D3): a code thread can merge, force-push, deploy or send mail; protect with branch protection and scoped tokens",
    "threads can push and publish with your credentials when asked (D274), and a running code thread can use your SSH agent (threads.ssh_agent, on by default); also `gh` auth and git credential helpers in HOME, and any env named in threads.bash_env_passthrough",
  );
  return out;
}

/** D275: the text `pp init` prints and `pp doctor` warns with while no cost cap is set. */
export const NO_LIMIT_TEXT =
  "No spending limit is set. The coordinator and threads can use your provider account without a cap; projectd " +
  "records usage (`pp status`, `pp stats`) but stops nothing. To set one: `pp config set cost.project_cap <USD per " +
  "24 h>` and `pp config set cost.thread_cap <USD>`.";

/** D275: appended to the no-limit text when a mapped model has no price. */
export const UNPRICED_TEXT = "This model has no price, so dollars read $0; use `cost.project_token_cap`.";

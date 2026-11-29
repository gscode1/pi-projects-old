// Per-tool identity fields (02 §2, 04 §1.2; D28). The identity decides "same operation": a repeat with the same
// identity and the same args replays, with other args it is `E_CONFLICT`. Tools whose identity is "all args" can
// never conflict: different args are a new operation. Read tools write no `operations` row.

import { sha256Hex } from "../canonical.ts";

type Args = Readonly<Record<string, unknown>>;

/** `thread_start`'s normalised title: NFC, trimmed, inner whitespace collapsed, lower-cased (02 §2). */
export function normaliseTitle(title: string): string {
  return title.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase();
}

function str(args: Args, key: string): string {
  const v = args[key];
  if (typeof v !== "string") throw new TypeError(`identity field ${key} is not a string`);
  return v;
}

function filesPutIdentity(args: Args): { path: string; sha256: string } {
  const content = str(args, "content");
  const bytes = args["encoding"] === "base64" ? Buffer.from(content, "base64") : Buffer.from(content, "utf8");
  return { path: str(args, "path"), sha256: sha256Hex(bytes) };
}

const allArgs = (args: Args): unknown => args;
const none = (): unknown => ({});
const fields =
  (...keys: string[]) =>
  (args: Args): unknown =>
    Object.fromEntries(keys.map((k) => [k, args[k] ?? null]));

/** Every role tool that writes an `operations` row, with its identity function. */
export const OP_TOOL_IDENTITY = {
  reply: allArgs,
  no_reply_needed: none,
  decision_request: fields("question"),
  decision_close: fields("decision_id"),
  thread_start: (args: Args): unknown => ({ title: normaliseTitle(str(args, "title")) }),
  thread_send: allArgs,
  thread_restart: fields("thread_id"),
  thread_cancel: fields("thread_id"),
  thread_close: fields("thread_id"),
  memory_set: fields("key", "expected_revision"),
  memory_delete: fields("key", "expected_revision"),
  files_put: filesPutIdentity,
  wake_me: (args: Args): unknown => ({ target: args["target"] ?? "none" }),
  checklist_set: allArgs,
  report: none,
  ask_coordinator: fields("question"),
  propose_fact: allArgs,
} as const satisfies Record<string, (args: Args) => unknown>;

export type OpTool = keyof typeof OP_TOOL_IDENTITY;

/** Read tools: not identity-bound, no `operations` row (04 §1.1). */
export const READ_TOOLS = [
  "thread_read",
  "thread_list",
  "memory_get",
  "files_list",
  "files_read",
  "web_fetch",
] as const;

export function isOpTool(tool: string): tool is OpTool {
  return Object.hasOwn(OP_TOOL_IDENTITY, tool);
}

export function identityOf(tool: OpTool, args: Args): unknown {
  return OP_TOOL_IDENTITY[tool](args);
}

// The session shapes of the pi-pin resume check (M9-5, D257): what a resume must cope with (01 §3.5, S9).
import { batch, type Step, text, tool } from "@pp/faux/script";

export interface PiSessionCase {
  name: string;
  prompts: string[];
  /** The child is killed (SIGKILL) as its first tool starts: the file ends at a call with no result (S9). */
  killMidTool: boolean;
  steps(): Step[];
}

export const PI_SESSION_CASES: readonly PiSessionCase[] = [
  {
    name: "plain",
    prompts: ["say hello", "and once more"],
    killMidTool: false,
    steps: () => [text("hello from the previous pin"), text("once more")],
  },
  {
    name: "tools",
    prompts: ["look at the repo"],
    killMidTool: false,
    steps: () => [
      tool("ls", { path: "." }, "call-ls-1"),
      batch([tool("ls", { path: "." }, "call-ls-2"), tool("grep", { pattern: "x", path: "." }, "call-grep-1")]),
      text("looked at everything"),
    ],
  },
  {
    name: "killed-mid-bash",
    prompts: ["run the slow command"],
    killMidTool: true,
    steps: () => [
      tool("ls", { path: "." }, "call-ls-9"),
      tool("bash", { command: "sleep 120" }, "call-bash-9"),
      text("never"),
    ],
  },
];

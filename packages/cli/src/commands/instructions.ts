// `pp instructions show | edit | confirm [<hash>]` (04 §5, PRD §3.5, F5, D202-D205). Children are given the PINNED
// `instructions.md`; a change made any other way is unused until `confirm`. `confirm` needs no TTY, so it works over
// `ssh host pp instructions confirm`: it pins exactly the hash it names (default: the pending one `show` reports), and
// a file that changed meanwhile is refused (exit 5). `edit` opens `$EDITOR` on a temp copy, writes it back and confirms.

import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InstructionsShowResult } from "@pp/protocol";
import { CliError, EXIT, parseFlags, usage } from "../args.ts";
import type { Ctx, Result } from "../context.ts";
import { projectOf, withClient } from "../session.ts";
import type { Command } from "./command.ts";

const USAGE = "usage: pp instructions show | edit | confirm [<hash>]";
const short = (h: string): string => h.slice(0, 12);

function showLines(s: InstructionsShowResult): string[] {
  const lines = [`pinned   ${s.pinned_hash === null ? "none" : short(s.pinned_hash)}`];
  if (s.pending_hash === null) return [...lines, "pending  none", "", s.pinned_text.trimEnd()];
  return [
    ...lines,
    `pending  ${short(s.pending_hash)} (unused until: pp instructions confirm ${short(s.pending_hash)})`,
    "",
    "--- pinned (in use)",
    s.pinned_text.trimEnd(),
    "--- pending (instructions.md on disk)",
    s.text.trimEnd(),
  ];
}

async function confirm(ctx: Ctx, hash: string | undefined): Promise<Result> {
  return withClient(ctx, async (client): Promise<Result> => {
    let target = hash;
    if (target === undefined) {
      const s = await client.call("instructions.show", {});
      if (s.pending_hash === null) {
        return {
          data: { hash: s.pinned_hash, changed: false },
          lines: ["nothing to confirm: instructions.md is pinned"],
        };
      }
      target = s.pending_hash;
    }
    const r = await client.call("instructions.confirm", { hash: target });
    return {
      data: r,
      lines: [
        r.changed ? `instructions.md ${short(r.hash)} confirmed; new runs use it` : "already pinned; nothing changed",
      ],
    };
  });
}

async function edit(ctx: Ctx): Promise<Result> {
  const file = projectOf(ctx).paths.instructions;
  const editor = ctx.env["VISUAL"] ?? ctx.env["EDITOR"];
  if (editor === undefined || editor === "") throw usage("pp instructions edit needs $EDITOR (or $VISUAL)");
  const dir = mkdtempSync(join(tmpdir(), "pp-instructions-"));
  try {
    const tmp = join(dir, "instructions.md");
    if (existsSync(file)) copyFileSync(file, tmp);
    else writeFileSync(tmp, "");
    chmodSync(tmp, 0o600);
    const res = spawnSync("sh", ["-c", `${editor} "$1"`, "sh", tmp], { stdio: "inherit" });
    if (res.status !== 0) throw new CliError(EXIT.error, "E_EDITOR", `${editor} exited with ${String(res.status)}`);
    const next = readFileSync(tmp);
    if (existsSync(file) && readFileSync(file).equals(next)) {
      return { data: { changed: false }, lines: ["no change"] };
    }
    writeFileSync(file, next, { mode: 0o600 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return confirm(ctx, undefined);
}

async function run(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const [sub, ...rest] = argv;
  const p = parseFlags(rest, {});
  switch (sub) {
    case "show":
      if (p.positionals.length > 0) throw usage(USAGE);
      return withClient(ctx, async (client) => {
        const s = await client.call("instructions.show", {});
        return { data: s, lines: showLines(s) };
      });
    case "edit":
      if (p.positionals.length > 0) throw usage(USAGE);
      return edit(ctx);
    case "confirm":
      if (p.positionals.length > 1) throw usage(USAGE);
      return confirm(ctx, p.positionals[0]);
    default:
      throw usage(USAGE);
  }
}

export const instructions: Command = {
  name: "instructions",
  summary: "show, edit or confirm the pinned instructions.md",
  usage: ["instructions show", "instructions edit", "instructions confirm [<hash>]"],
  run,
};

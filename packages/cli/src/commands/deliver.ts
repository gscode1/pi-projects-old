// `pp deliver <thread> [--remote <r>] [--yes]` (04 §5; D39, D69, D194): the manual way to push a thread's `pp/*` branch,
// and the only retry path of a failed push. It prints the diff stat against the base, warns when the snapshot cap left
// uncommitted files out, then asks (no TTY needed, D32 reversed) before projectd's plain push; `--yes` skips the
// question. A `done` code thread, or a `closed` one whose branch exists, can be delivered.

import { CliError, EXIT, lastValue, parseFlags, usage } from "../args.ts";
import type { Ctx, Result } from "../context.ts";
import { withClient } from "../session.ts";
import type { Command } from "./command.ts";
import { threadRef } from "./refs.ts";

const short = (sha: string): string => sha.slice(0, 12);

async function run(ctx: Ctx, argv: readonly string[]): Promise<Result> {
  const p = parseFlags(argv, { bool: ["--yes"], value: ["--remote"] });
  if (p.positionals.length !== 1) throw usage("usage: pp deliver <thread> [--remote <r>] [--yes]");
  const thread_id = threadRef(p.positionals[0], "pp deliver");
  const remoteFlag = lastValue(p, "--remote");
  return withClient(ctx, async (client): Promise<Result> => {
    const pv = await client.call("deliver.preview", {
      thread_id,
      ...(remoteFlag === undefined ? {} : { remote: remoteFlag }),
    });
    // What the operator decides on goes to stdout in human mode; under --json stdout is the one result object.
    const show = ctx.json ? ctx.err : ctx.out;
    show(`${thread_id}: ${pv.branch} (${short(pv.snapshot_sha)}) -> ${pv.remote}`);
    show(pv.diff_stat.text === "" ? "no changes against the base" : pv.diff_stat.text);
    if (pv.snapshot_skipped !== undefined) {
      ctx.warn(`snapshot skipped: ${pv.snapshot_skipped.files} uncommitted files not included`);
    }
    const detail = {
      diff_stat: pv.diff_stat,
      ...(pv.snapshot_skipped === undefined ? {} : { snapshot_skipped: pv.snapshot_skipped }),
    };
    if (pv.pushed_sha === pv.snapshot_sha) {
      const data = {
        thread_id,
        branch: pv.branch,
        remote: pv.remote,
        pushed_sha: pv.pushed_sha,
        replayed: true,
        ...detail,
      };
      return { data, lines: [`${thread_id} is already on the remote at ${short(pv.pushed_sha)}`] };
    }
    if (!p.bools.has("--yes")) {
      const ok = await ctx.confirm(
        `Push ${pv.branch} (${short(pv.snapshot_sha)}) to ${pv.remote}? Plain push, never forced.`,
      );
      if (!ok)
        throw new CliError(
          EXIT.error,
          "E_DECLINED",
          "not confirmed; nothing was pushed (use --yes to skip the question)",
        );
    }
    const out = await client.call(
      "deliver",
      { thread_id, remote: pv.remote, snapshot_sha: pv.snapshot_sha },
      { timeoutMs: 150_000 },
    );
    return {
      data: { ...out, ...detail },
      lines: [`${thread_id} delivered: ${out.branch} at ${short(out.pushed_sha)} to ${out.remote}`],
    };
  });
}

export const deliver: Command = {
  name: "deliver",
  summary: "push a done or closed thread's branch (asks first)",
  usage: ["deliver <thread> [--remote <r>] [--yes]"],
  run,
};

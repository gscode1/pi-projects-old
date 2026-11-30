// `deliver.preview` and `deliver` (04 §3, §5; D39, D194): the operator-side push of a thread's `pp/*` branch. Both go
// through `WorkspaceService`, so the push is the one of D100-D102: plain `<sha>:refs/heads/<branch>`, never forced,
// scope `sys:deliver:<tid>:<sha>`.

import {
  DeliverParams,
  type DeliverPreviewResult,
  DeliverPreviewParams,
  type DeliverResult,
  PpError,
} from "@pp/protocol";
import { defineMethod, type MethodTable } from "../opsock/methods.ts";
import { type EnvSource, envOf, workspaceOf } from "./env.ts";

/** `--remote`, else `workspace.push_remote` (set by `pp init` when the project has an `origin`). */
function remoteFor(config: { get(key: string): unknown }, asked: string | undefined): string {
  if (asked !== undefined) return asked;
  const set = config.get("workspace.push_remote");
  if (typeof set !== "string") {
    throw new PpError("E_NOT_ALLOWED", "workspace.push_remote is not set; pass --remote <name>");
  }
  return set;
}

export function addDeliverMethods(table: MethodTable, source: EnvSource): MethodTable {
  table.set(
    "deliver.preview",
    defineMethod({
      gate: "none",
      params: DeliverPreviewParams,
      handle: async (_ctx, p): Promise<DeliverPreviewResult> => {
        const env = envOf(source);
        const remote = remoteFor(env.config, p.remote);
        const v = await workspaceOf(env).preview(p.thread_id, remote);
        return {
          thread_id: p.thread_id,
          branch: v.branch,
          remote,
          base_sha: v.baseSha,
          snapshot_sha: v.sha,
          diff_stat: v.diff,
          ...(v.skipped === undefined ? {} : { snapshot_skipped: v.skipped }),
          ...(v.pushedSha === undefined ? {} : { pushed_sha: v.pushedSha }),
        };
      },
    }),
  );

  table.set(
    "deliver",
    defineMethod({
      gate: "ancestry",
      params: DeliverParams,
      handle: async (_ctx, p): Promise<DeliverResult> => {
        const env = envOf(source);
        const ws = workspaceOf(env);
        const remote = remoteFor(env.config, p.remote);
        // The operator confirmed what the preview showed; a deliverable that moved since needs a new look.
        const v = await ws.preview(p.thread_id, remote);
        if (v.sha !== p.snapshot_sha && !v.sha.startsWith(p.snapshot_sha)) {
          throw new PpError(
            "E_CONFLICT",
            `${p.thread_id}'s deliverable moved to ${v.sha} since the preview; run pp deliver again`,
            {
              snapshot_sha: v.sha,
            },
          );
        }
        const out = await ws.deliver(p.thread_id, { remote, sha: v.sha, actor: "operator", notify: true });
        if ("pushError" in out) {
          const rejected = /\[rejected\]|non-fast-forward|protected branch/iu.test(out.pushError);
          throw new PpError(
            rejected ? "E_PUSH_REJECTED" : "E_GIT",
            `push of ${v.branch} to ${remote} failed: ${out.pushError}`,
          );
        }
        return { thread_id: p.thread_id, branch: v.branch, remote, pushed_sha: out.pushedSha, replayed: out.replayed };
      },
    }),
  );
  return table;
}

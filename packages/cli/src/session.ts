// The three ways a verb reaches projectd (02 §6.1, 04 §5), so no verb writes its own connect logic.
//   withClient         starts projectd on demand (unless `--no-start`), for verbs that write or must be live.
//   withRunningClient  never starts it; the callback gets undefined when projectd is not running.
//   readOnlyView       (ro) verbs: ask the live daemon if there is one, else read `project.db` read-only.

import type { OperatorClient } from "@pp/cli/client";
import type { Ctx } from "./context.ts";
import { connectIfRunning, connectOrStart } from "./daemon.ts";
import { type ResolvedProject, resolveProject } from "./project.ts";

export const projectOf = (ctx: Ctx): ResolvedProject => resolveProject(ctx.env, ctx.cwd, ctx.project);

export async function withClient<T>(
  ctx: Ctx,
  fn: (client: OperatorClient, project: ResolvedProject) => Promise<T>,
): Promise<T> {
  const project = projectOf(ctx);
  const client = await connectOrStart(ctx, project);
  try {
    return await fn(client, project);
  } finally {
    client.close();
  }
}

export async function withRunningClient<T>(
  ctx: Ctx,
  fn: (client: OperatorClient | undefined, project: ResolvedProject) => Promise<T>,
): Promise<T> {
  const project = projectOf(ctx);
  const client = await connectIfRunning(ctx, project);
  try {
    return await fn(client, project);
  } finally {
    client?.close();
  }
}

/** `live` runs against a running projectd; `fromDb` reads the same view from `project.db` (opened read-only). */
export async function readOnlyView<T>(
  ctx: Ctx,
  live: (client: OperatorClient, project: ResolvedProject) => Promise<T>,
  fromDb: (project: ResolvedProject) => T,
): Promise<{ value: T; running: boolean; project: ResolvedProject }> {
  return withRunningClient(ctx, async (client, project) =>
    client === undefined
      ? { value: fromDb(project), running: false, project }
      : { value: await live(client, project), running: true, project },
  );
}

// Which project a `pp` command means (02 §6.1): `--project <id|path>`, else the longest registered prefix of
// `realpath(cwd)` over `index.db` (`paths`, and each project's root). A miss is exit 2, "not in a project".

import { existsSync, realpathSync } from "node:fs";
import { sep } from "node:path";
import { dataRoot, type Env, isProjectId, openIndexDb, realClock, type StatePaths, statePaths } from "@pp/projectd";
import { CliError, EXIT } from "./args.ts";

export interface ResolvedProject {
  id: string;
  root: string;
  paths: StatePaths;
}

const notInProject = (where: string): CliError =>
  new CliError(EXIT.usage, "E_NOT_IN_PROJECT", `not in a project: ${where}; run pp init`);

/** `a` is `b` or lies under it. */
export function isUnder(a: string, b: string): boolean {
  return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep);
}

export function resolveProject(env: Env, cwd: string, flag?: string): ResolvedProject {
  const root = dataRoot(env);
  const indexDb = statePaths(root, "x").indexDb;
  if (!existsSync(indexDb)) throw notInProject(flag ?? cwd);
  const index = openIndexDb(indexDb, realClock);
  try {
    const projects = index.prepare("SELECT id, root FROM projects").all() as { id: string; root: string }[];
    const rootOf = (id: string): string | undefined => projects.find((p) => p.id === id)?.root;
    if (flag !== undefined && isProjectId(flag)) {
      const r = rootOf(flag);
      if (r !== undefined) return { id: flag, root: r, paths: statePaths(root, flag) };
    }
    let real: string;
    try {
      real = realpathSync(flag ?? cwd);
    } catch {
      throw notInProject(flag ?? cwd);
    }
    const candidates = [
      ...(index.prepare("SELECT path, project_id AS id FROM paths").all() as { path: string; id: string }[]),
      ...projects.map((p) => ({ path: p.root, id: p.id })),
    ];
    let best: { path: string; id: string } | undefined;
    for (const c of candidates) {
      if (isUnder(real, c.path) && (best === undefined || c.path.length > best.path.length)) best = c;
    }
    if (best === undefined) throw notInProject(real);
    return { id: best.id, root: rootOf(best.id) ?? best.path, paths: statePaths(root, best.id) };
  } finally {
    index.close();
  }
}

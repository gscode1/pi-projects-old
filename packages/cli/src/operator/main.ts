// `dist/pi-operator.js` (D129): the entry pi loads for the operator. The extension itself is `extension.ts`; this file
// only wires the real project discovery, the on-demand projectd start and the shared cursor file.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { cursorFilePath } from "@pp/cli/client";
import type { Ctx } from "../context.ts";
import { connectOrStart } from "../daemon.ts";
import { type ResolvedProject, resolveProject } from "../project.ts";
import { createOperator, type OperatorDeps } from "./extension.ts";

const env = process.env;

/** `connectOrStart` wants a `pp` context; the extension is a client that never prints, never `--no-start`. */
function ctxFor(cwd: string): Ctx {
  return {
    env,
    cwd,
    json: false,
    noStart: false,
    quiet: true,
    color: false,
    client: `pp-pi/${__PP_PKG_VERSION__}`,
    out: () => undefined,
    err: () => undefined,
    warn: () => undefined,
    confirm: () => Promise.resolve(false),
  };
}

export const realDeps: OperatorDeps<ResolvedProject> = {
  resolveProject: (cwd, flag) => resolveProject(env, cwd, flag),
  connect: (project, cwd) => connectOrStart(ctxFor(cwd), project),
  cursorFile: (project) => cursorFilePath(project.id, env),
};

export default function ppOperator(pi: ExtensionAPI): void {
  createOperator(pi, realDeps);
}

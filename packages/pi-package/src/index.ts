// The pi package that runs inside every child (03 §2). Stub until M3: the factory, tools and hooks land there.
import { PROTOCOL_VERSION } from "@pp/protocol";

export const PACKAGE_PROTOCOL = PROTOCOL_VERSION;

/** pi extension factory; M3 sends `hello` here and registers the tools named in `welcome` (04 §2, D60). */
export default function piProjects(): void {}

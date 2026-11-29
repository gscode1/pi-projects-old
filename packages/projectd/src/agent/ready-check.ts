// 03 §1.6 checks 3-5 on `rpc.ready`, before the first prompt (01 T3/K2): the one seam every launch calls after the
// handshake (checks 1-2, handshake.ts) passed. M3-5 owns the checks themselves (active tools == the `--tools` set,
// the package's `bash` source, `get_state` model and session file, no skills or prompts); until it lands every
// `ready` passes here. A non-null result is a `launch_rejected{reason}`: the caller kills and takes T4.

import type { ReadyPayload } from "@pp/protocol";
import type { ChildBackend } from "../backend/types.ts";
import type { LaunchRole } from "../host/launch.ts";

export interface ReadyCheckInput {
  role: LaunchRole;
  ready: ReadyPayload;
  backend: ChildBackend;
  /** The model map's `<provider>/<id>` for the role (check 5). */
  model: string;
  /** The child's `--session-dir` (check 5: `sessionFile` must lie under it). */
  sessionDir: string;
}

export interface ReadyRejection {
  reason: string;
  detail: string;
}

export type ReadyCheck = (i: ReadyCheckInput) => Promise<ReadyRejection | null>;

export const checkReady: ReadyCheck = () => Promise.resolve(null);

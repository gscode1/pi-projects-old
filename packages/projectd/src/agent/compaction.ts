// When projectd rotates the coordinator's context (01 K5, D14, 03 §2.2). The package cancels every coordinator
// compaction and reports `compaction_blocked{reason}`; projectd rotates at once on `overflow`, else at settle. pi
// calls that hook only when it finds history to compact (spike S13), so an overflow with too little history surfaces
// directly as an assistant error stop: projectd rotates on one that pi-ai's `isContextOverflow` matches too.
// K5 itself (the rotation) is the coordinator lifecycle's (M3-7); this module only classifies the signals.

import { type AssistantMessage, isContextOverflow } from "@earendil-works/pi-ai";

export type Rotation = "now" | "at_settle";

export type RotationSignal =
  | { kind: "compaction_blocked"; reason: string }
  /** An assistant `message_end` (01 §3.1 signal) that may be an overflow error stop. */
  | { kind: "message_end"; stopReason: string | null; errorMessage: string | null };

/** pi-ai's own overflow test over the fields an RPC `message_end` signal carries. */
export function isOverflowStop(e: { stopReason: string | null; errorMessage: string | null }): boolean {
  if (e.stopReason !== "error" || e.errorMessage === null) return false;
  // Case 1 of isContextOverflow reads only these for an error stop (no contextWindow: the silent cases need usage;
  // the Cerebras bodyless case needs the provider, which the signal does not carry).
  return isContextOverflow({ stopReason: "error", errorMessage: e.errorMessage } as AssistantMessage);
}

/** `null`: no rotation for this signal. */
export function rotationFor(s: RotationSignal): Rotation | null {
  if (s.kind === "compaction_blocked") return s.reason === "overflow" ? "now" : "at_settle";
  return isOverflowStop(s) ? "now" : null;
}

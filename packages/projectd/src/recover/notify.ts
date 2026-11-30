// The direct push of `safe` mode (02 §4 "Store failure") lives with the one ntfy sender (`outbox/ntfy.ts`, D237); it
// bypasses the outbox because the outbox lives in the store that just failed.
export { directNtfy, type NtfyTarget } from "../outbox/ntfy.ts";

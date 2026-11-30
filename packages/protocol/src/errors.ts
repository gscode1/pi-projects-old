// Error catalogue (04 §7.1, P57). Shape everywhere: {code, message, retryable, details?}. "Retryable" = the same
// call may succeed later unchanged.

export const ERROR_CODES = {
  E_SCHEMA: { retryable: false, meaning: "args fail the schema or raw-args check" },
  E_NOT_ALLOWED: { retryable: false, meaning: "role/type matrix, disallowed model, projectd card for decision_close" },
  E_STALE_RUN: { retryable: false, meaning: "wrong run_gen or after an accepted terminal tool" },
  E_TERMINAL_BATCH: { retryable: false, meaning: "sibling of a terminal tool in one batch" },
  E_FETCH_TO_SHELL: { retryable: false, meaning: "bash command pipes fetched text into a shell" },
  E_PROTECTED_PATH: { retryable: false, meaning: "tool call targets the state dir, ~/.pi, the operator socket or pp" },
  E_NOT_DELIVERED: { retryable: false, meaning: "ack outside this dispatch" },
  E_NEEDS_REPLY: { retryable: false, meaning: "an origin=operator id listed by a tool other than reply" },
  E_UNSETTLED: { retryable: false, meaning: "an open operator request nobody settled (D273)" },
  E_NO_OBLIGATION: { retryable: false, meaning: "report(waiting) without obligation" },
  E_NO_TICKET: { retryable: false, meaning: "bad ticket_id" },
  E_STATE: { retryable: false, meaning: "transition not allowed in the current state" },
  E_OVER_LIMIT: { retryable: false, meaning: "deadline/thread-cost wait, threads.starts_per_24h reached" },
  E_CAP: { retryable: false, meaning: "row, size or quota cap" },
  E_CAPPED: { retryable: true, meaning: "project in capped mode; admission refused" },
  E_FAULT: { retryable: true, meaning: "project fault set" },
  E_CONFLICT: { retryable: false, meaning: "same identity, other args" },
  E_UNCERTAIN: { retryable: false, meaning: "effect unknown" },
  E_STALE_REVISION: { retryable: false, meaning: "expected_revision mismatch" },
  E_RESERVED: { retryable: false, meaning: "reserved memory prefix" },
  E_SECRET: { retryable: false, meaning: "secret-shaped memory value" },
  E_INVALID_SOURCE: { retryable: false, meaning: "invalid memory source" },
  E_FETCH: { retryable: true, meaning: "web_fetch network error, HTTP error status or refused address" },
  E_GIT: { retryable: true, meaning: "git failure" },
  E_PUSH_REJECTED: { retryable: false, meaning: "non-fast-forward or protected branch" },
  E_PATH: { retryable: false, meaning: "path outside allowed dir" },
  E_NOT_FOUND: { retryable: false, meaning: "unknown id" },
  E_TOO_LARGE: { retryable: false, meaning: "over limit" },
  E_STORE: { retryable: true, meaning: "store write failed, safe mode" },
  E_UNAVAILABLE: { retryable: true, meaning: "supervisor unreachable" },
  E_TIMEOUT: { retryable: true, meaning: "did not answer in time" },
  E_PROTO: { retryable: false, meaning: "protocol major mismatch" },
  E_UNKNOWN_METHOD: { retryable: false, meaning: "unknown method" },
  E_ANCESTRY: { retryable: false, meaning: "ancestry check failed" },
  E_CONFIG: { retryable: false, meaning: "invalid config value or test hook in a release build" },
  E_INTERNAL: { retryable: true, meaning: "bug, incl. a store constraint violation" },
} as const satisfies Record<string, { retryable: boolean; meaning: string }>;

export type ErrorCode = keyof typeof ERROR_CODES;

export interface ErrorBody {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}

export function isErrorCode(code: string): code is ErrorCode {
  return Object.hasOwn(ERROR_CODES, code);
}

/** The catalogue fixes `retryable` per code, so callers cannot get it wrong. */
export function errorBody(code: ErrorCode, message: string, details?: Record<string, unknown>): ErrorBody {
  const body: ErrorBody = { code, message, retryable: ERROR_CODES[code].retryable };
  if (details !== undefined) body.details = details;
  return body;
}

export class PpError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown> | undefined;
  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "PpError";
    this.code = code;
    this.details = details;
  }
  get retryable(): boolean {
    return ERROR_CODES[this.code].retryable;
  }
  toBody(): ErrorBody {
    return errorBody(this.code, this.message, this.details);
  }
}

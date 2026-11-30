// The one ntfy sender (02 §1.3, 03 §5, D237). The outbox loop and the `safe`-mode direct push both go through
// `postNtfy`, so the payload rule and the secret handling live in one place.

import { readFileSync } from "node:fs";

export interface NtfyTarget {
  enabled: boolean;
  url: string;
  topic: string;
  tokenFile: string;
}

/** 03 §5: ntfy is send-only and the payload says only how many items need the operator, never what they are. */
const ITEMS_BODY = /^\d+ items? need you$/u;
/** The `safe`-mode text (02 §4): it names no project content either. */
export const SAFE_BODY = "projectd is in safe mode: its store cannot be written";

export function isContentFree(body: string): boolean {
  return ITEMS_BODY.test(body) || body === SAFE_BODY;
}

const TIMEOUT_MS = 5_000;

/**
 * One POST. Throws a `NtfyError` whose message is a fixed class ("http 500", "timeout", ...): never the URL, the topic
 * or the token, because the message is stored in `outbox.last_error` and logged.
 */
export async function postNtfy(target: NtfyTarget, body: string, fetchFn: typeof fetch = fetch): Promise<void> {
  if (!isContentFree(body)) throw new NtfyError("body is not content-free", false);
  if (target.url === "" || target.topic === "") throw new NtfyError("no url or topic configured", true);
  const headers: Record<string, string> = { Title: "pi-projects" };
  if (target.tokenFile !== "") {
    try {
      headers["Authorization"] = `Bearer ${readFileSync(target.tokenFile, "utf8").trim()}`;
    } catch {
      throw new NtfyError("token file unreadable", true);
    }
  }
  let res: Response;
  try {
    res = await fetchFn(`${target.url.replace(/\/+$/u, "")}/${encodeURIComponent(target.topic)}`, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    throw new NtfyError((e as { name?: string } | null)?.name === "TimeoutError" ? "timeout" : "network error", true);
  }
  if (!res.ok) throw new NtfyError(`http ${res.status}`, true);
}

export class NtfyError extends Error {
  /** false: retrying cannot help (the body itself is refused). */
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = "NtfyError";
    this.retryable = retryable;
  }
}

/** The `safe`-mode push: never rejects and never throws, so a failing push cannot make the failure it reports worse. */
export function directNtfy(target: () => NtfyTarget, fetchFn: typeof fetch = fetch): (text: string) => Promise<void> {
  return async (text) => {
    try {
      const t = target();
      if (!t.enabled) return;
      await postNtfy(t, text, fetchFn);
    } catch {
      // best effort
    }
  };
}

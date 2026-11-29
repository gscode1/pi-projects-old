// The direct push of `safe` mode (02 §4 "Store failure"): one best-effort POST to the configured ntfy topic that
// bypasses the outbox, because the outbox lives in the store that just failed. The body carries no project text
// (03 §5): it says only that projectd needs attention.

import { readFileSync } from "node:fs";

export interface NtfyTarget {
  enabled: boolean;
  url: string;
  topic: string;
  tokenFile: string;
}

const TIMEOUT_MS = 5_000;

/** Never rejects and never throws: a failing push must not make the failure it reports worse. */
export function directNtfy(target: () => NtfyTarget, fetchFn: typeof fetch = fetch): (text: string) => Promise<void> {
  return async (text) => {
    try {
      const t = target();
      if (!t.enabled || t.url === "" || t.topic === "") return;
      const headers: Record<string, string> = { Title: "pi-projects" };
      if (t.tokenFile !== "") headers["Authorization"] = `Bearer ${readFileSync(t.tokenFile, "utf8").trim()}`;
      await fetchFn(`${t.url.replace(/\/+$/u, "")}/${encodeURIComponent(t.topic)}`, {
        method: "POST",
        headers,
        body: text,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      // best effort
    }
  };
}

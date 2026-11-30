// How the operator extension draws its entries (D129). Entries are `appendEntry` data: stored in the session, drawn here,
// never part of the model context (pi gives a `custom` entry no context message).

import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

export const ENTRY = { post: "pp-post", sent: "pp-sent", note: "pp-note" } as const;

/** A post of the coordinator or projectd (a `MessageView`, 04 §1.3). */
export interface PostData {
  id: string;
  author: string;
  kind: string;
  text: string;
  at: number;
}
/** The operator's own line: pi does not echo a handled line. */
export interface SentData {
  text: string;
}
export interface NoteData {
  level: "info" | "error";
  text: string;
}

const two = (n: number): string => String(n).padStart(2, "0");
const clock = (ms: number): string => {
  const d = new Date(ms);
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
};

export function postLine(d: PostData, theme: Theme): string {
  const kind = d.kind === "info" || d.kind === "chat" ? "" : ` [${d.kind}]`;
  const head = theme.fg(d.kind === "card" ? "warning" : "accent", `${d.author}${kind}`);
  return `${theme.fg("dim", clock(d.at))} ${head}: ${d.text}`;
}

export function registerRenderers(pi: ExtensionAPI): void {
  pi.registerEntryRenderer<PostData>(ENTRY.post, (entry, _o, theme) =>
    entry.data === undefined ? undefined : new Text(postLine(entry.data, theme), 1, 0),
  );
  pi.registerEntryRenderer<SentData>(ENTRY.sent, (entry, _o, theme) =>
    entry.data === undefined
      ? undefined
      : new Text(`${theme.fg("dim", "you → coordinator:")} ${entry.data.text}`, 1, 0),
  );
  pi.registerEntryRenderer<NoteData>(ENTRY.note, (entry, _o, theme) =>
    entry.data === undefined
      ? undefined
      : new Text(theme.fg(entry.data.level === "error" ? "error" : "dim", `pp: ${entry.data.text}`), 1, 0),
  );
}

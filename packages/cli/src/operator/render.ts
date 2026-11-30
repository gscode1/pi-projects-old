// How the operator extension draws its entries (D129). Entries are `appendEntry` data: stored in the session, drawn here,
// never part of the model context (pi gives a `custom` entry no context message).

import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Box, type Component, Markdown, type MarkdownTheme, Text } from "@earendil-works/pi-tui";

export const ENTRY = { post: "pp-post", sent: "pp-sent", note: "pp-note" } as const;

/** A post of the coordinator or projectd (a `MessageView`, 04 §1.3). */
export interface PostData {
  id: string;
  author: string;
  kind: string;
  text: string;
  at: number; // kept in the entry for the session record; never drawn
}
/** The operator's own line: pi does not echo a handled line. */
export interface SentData {
  text: string;
}
export interface NoteData {
  level: "info" | "error";
  text: string;
}

// Speaker is told by colour and block style alone, as in a native pi session (D270): no timestamp, no label, no arrow.
// The markdown theme is built from the `theme` pi hands the renderer with the same tokens pi's own message components use.
function markdownTheme(theme: Theme): MarkdownTheme {
  return {
    heading: (t) => theme.fg("mdHeading", t),
    link: (t) => theme.fg("mdLink", t),
    linkUrl: (t) => theme.fg("mdLinkUrl", t),
    code: (t) => theme.fg("mdCode", t),
    codeBlock: (t) => theme.fg("mdCodeBlock", t),
    codeBlockBorder: (t) => theme.fg("mdCodeBlockBorder", t),
    quote: (t) => theme.fg("mdQuote", t),
    quoteBorder: (t) => theme.fg("mdQuoteBorder", t),
    hr: (t) => theme.fg("mdHr", t),
    listBullet: (t) => theme.fg("mdListBullet", t),
    bold: (t) => theme.bold(t),
    italic: (t) => theme.italic(t),
    underline: (t) => theme.underline(t),
    strikethrough: (t) => theme.strikethrough(t),
  };
}

/** The operator's own line, drawn as pi draws a user message. */
export function sentComponent(d: SentData, theme: Theme): Component {
  return new Markdown(d.text, 1, 1, markdownTheme(theme), {
    color: (t) => theme.fg("userMessageText", t),
    bgColor: (t) => theme.bg("userMessageBg", t),
  });
}

/** A post: a coordinator reply like an assistant message, a card as a notice block, projectd notices dim. */
export function postComponent(d: PostData, theme: Theme): Component {
  if (d.kind === "card") {
    const box = new Box(1, 1, (t) => theme.bg("customMessageBg", t));
    box.addChild(new Text(theme.fg("customMessageText", d.text), 0, 0));
    return box;
  }
  if (d.author === "coordinator") return new Markdown(d.text, 1, 0, markdownTheme(theme));
  return new Text(theme.fg("dim", d.text), 1, 0);
}

export function registerRenderers(pi: ExtensionAPI): void {
  pi.registerEntryRenderer<PostData>(ENTRY.post, (entry, _o, theme) =>
    entry.data === undefined ? undefined : postComponent(entry.data, theme),
  );
  pi.registerEntryRenderer<SentData>(ENTRY.sent, (entry, _o, theme) =>
    entry.data === undefined ? undefined : sentComponent(entry.data, theme),
  );
  pi.registerEntryRenderer<NoteData>(ENTRY.note, (entry, _o, theme) =>
    entry.data === undefined
      ? undefined
      : new Text(theme.fg(entry.data.level === "error" ? "error" : "dim", entry.data.text), 1, 0),
  );
}

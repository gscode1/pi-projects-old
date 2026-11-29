// Response bodies → the text `web_fetch` returns (03 §2.3, D109): HTML is reduced to its readable text, other text
// types pass through, and every result is cleaned so it fits a frame and cannot carry terminal control bytes.

/** Media types `web_fetch` returns as text. Everything else is refused (03 §2.3: "other types refused"). */
export function textKind(contentType: string): "html" | "text" | undefined {
  const mt = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  if (mt === "text/html" || mt === "application/xhtml+xml") return "html";
  if (mt.startsWith("text/")) return "text";
  if (/^application\/([a-z0-9.+-]+\+)?(json|xml|yaml|x-yaml|toml|javascript|ecmascript|x-ndjson)$/.test(mt)) {
    return "text";
  }
  return undefined;
}

/** The `charset` parameter of a Content-Type, or undefined. */
export function charsetOf(contentType: string): string | undefined {
  const m = /;\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType);
  return m?.[1]?.toLowerCase();
}

/** Decodes with the declared charset when the runtime knows it, else UTF-8; invalid bytes become U+FFFD. */
export function decodeBody(bytes: Uint8Array, charset: string | undefined): string {
  if (charset !== undefined) {
    try {
      return new TextDecoder(charset).decode(bytes);
    } catch {
      // An unknown label: fall through to UTF-8, the web's default.
    }
  }
  return new TextDecoder("utf-8").decode(bytes);
}

const NAMED: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  copy: "©",
  reg: "®",
  trade: "™",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  laquo: "«",
  raquo: "»",
  middot: "·",
  bull: "•",
  times: "×",
  euro: "€",
  pound: "£",
  yen: "¥",
  deg: "°",
  para: "¶",
  sect: "§",
};

function codePoint(n: number): string {
  // Surrogates and out-of-range values would make invalid strings; NUL and C0/C1 controls are dropped later.
  if (!Number.isFinite(n) || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff) || n === 0) return "\ufffd";
  return String.fromCodePoint(n);
}

export function decodeEntities(s: string): string {
  return s.replace(/&(#[xX][0-9a-fA-F]{1,6}|#\d{1,7}|[a-zA-Z]{2,8});/g, (whole, ref: string) => {
    if (ref.startsWith("#x") || ref.startsWith("#X")) return codePoint(parseInt(ref.slice(2), 16));
    if (ref.startsWith("#")) return codePoint(parseInt(ref.slice(1), 10));
    return NAMED[ref] ?? NAMED[ref.toLowerCase()] ?? whole;
  });
}

const DROP = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "math",
  "iframe",
  "object",
  "canvas",
  "select",
  "button",
]);
const BLOCK = new Set(
  (
    "p div section article main header footer nav aside ul ol dl table thead tbody tfoot tr blockquote pre form " +
    "fieldset figure figcaption details summary h1 h2 h3 h4 h5 h6 hr address dt dd br"
  ).split(" "),
);

/**
 * The readable text of an HTML document: title first, then the body with block structure as line breaks, list items
 * as `- `, and each http(s) link's target after its text as `<url>` (resolved against `base`), so a research thread
 * can follow it. A single linear scan (no backtracking regex over the body, so a hostile page cannot stall projectd);
 * not a full HTML parser, which is fine because the output is fenced data either way.
 */
export function htmlToText(html: string, base: string): string {
  const out: string[] = [];
  let title = "";
  let inTitle = false;
  let href: string | undefined;
  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf("<", i);
    const text = lt === -1 ? html.slice(i) : html.slice(i, lt);
    if (inTitle) title += text;
    else out.push(text);
    if (lt === -1) break;
    if (html.startsWith("<!--", lt)) {
      const close = html.indexOf("-->", lt + 4);
      i = close === -1 ? n : close + 3;
      continue;
    }
    const m = /^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)/.exec(html.slice(lt, lt + 40));
    if (m === null) {
      // `<!DOCTYPE`, `<![CDATA[`, `<?xml` or a bare `<`: skip a declaration, keep a bare `<` as text.
      if (/^<[!?]/.test(html.slice(lt, lt + 2))) {
        const gt = html.indexOf(">", lt);
        i = gt === -1 ? n : gt + 1;
      } else {
        if (!inTitle) out.push("<");
        i = lt + 1;
      }
      continue;
    }
    const gt = html.indexOf(">", lt);
    const tagEnd = gt === -1 ? n : gt + 1;
    const closing = m[1] === "/";
    const name = (m[2] ?? "").toLowerCase();
    const attrs = html.slice(lt + m[0].length, gt === -1 ? n : gt);
    i = tagEnd;
    if (name === "title") {
      inTitle = !closing;
      continue;
    }
    if (!closing && DROP.has(name)) {
      // Not `toLowerCase().indexOf`: lowering can change a string's length, and the indices must stay in `html`.
      const closeRe = new RegExp(`</${name}`, "gi");
      closeRe.lastIndex = tagEnd;
      const close = closeRe.exec(html)?.index ?? -1;
      if (close === -1) i = n;
      else {
        const after = html.indexOf(">", close);
        i = after === -1 ? n : after + 1;
      }
      out.push(" ");
      continue;
    }
    if (name === "a") {
      if (closing) {
        if (href !== undefined) out.push(` <${href}>`);
        href = undefined;
      } else {
        const h = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
        const raw = h?.[1] ?? h?.[2] ?? h?.[3];
        href = raw === undefined ? undefined : resolveLink(decodeEntities(raw.trim()), base);
      }
      continue;
    }
    if (!closing && name === "li") out.push("\n- ");
    else if (!closing && (name === "td" || name === "th")) out.push(" | ");
    else if (BLOCK.has(name)) out.push("\n");
  }
  const body = decodeEntities(out.join(""))
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v\u00a0]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const t = decodeEntities(title).replace(/\s+/g, " ").trim();
  return t === "" ? body : `${t}\n\n${body}`;
}

function resolveLink(raw: string, base: string): string | undefined {
  if (raw === "" || raw.startsWith("#")) return undefined;
  try {
    const u = new URL(raw, base);
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    u.hash = "";
    return u.href;
  } catch {
    return undefined;
  }
}

/**
 * Drops C0/C1 controls except tab and newline, and normalizes line ends. Keeps the JSON form of the result within a
 * small multiple of its UTF-8 size (a control char would be six bytes as `\u00XX`), so a capped result fits a frame.
 */
export function cleanText(s: string): string {
  // eslint-disable-next-line no-control-regex -- matching control characters is the point here
  return s.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, "");
}

/** Cuts `s` to at most `maxBytes` of UTF-8 on a character boundary. */
export function capUtf8(s: string, maxBytes: number): { text: string; cut: boolean } {
  const buf = Buffer.from(s, "utf8");
  if (buf.byteLength <= maxBytes) return { text: s, cut: false };
  let end = maxBytes;
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) end--;
  return { text: buf.subarray(0, end).toString("utf8"), cut: true };
}

// The operator's pi extension (D129, 04 §5): `/pp`, `/pp-decide`, chat mode and the `--pp-chat` flag. It runs inside the
// operator's OWN interactive pi, never in a projectd child (children run `-ne`). Registration invariant, enforced by a
// test: two commands, one flag, one `input` handler, no tool, no `sendMessage`/`sendUserMessage`, no `context`
// handler. Everything the operator sees (echo, posts, errors, notices) is written with `appendEntry`, which pi keeps
// out of the model context; so no model can ever read the coordinator's replies or send it a message.

import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type OperatorClient, pullFromCursor } from "@pp/cli/client";
import { PpError } from "@pp/protocol";
import type { DecisionView, MessageView } from "@pp/protocol";
import { CliError } from "../args.ts";
import { ENTRY, type NoteData, type PostData, registerRenderers, type SentData } from "./render.ts";

/** What the extension needs from the outside: project discovery, the socket and the cursor file (`pp/client`). */
export interface OperatorDeps<P extends { id: string }> {
  /** D115: `flag` (`/pp @<project>`) or the longest registered prefix of `cwd`. Throws when there is none. */
  resolveProject(cwd: string, flag: string | undefined): P;
  /** Connects, starting projectd on demand; says `pp-pi/<ver>` and pi's pid in `hello`. */
  connect(project: P, cwd: string): Promise<OperatorClient>;
  cursorFile(project: P): string;
}

const PAGE = 50;
const POLL_WAIT_MS = 25_000;
const BACKOFF_START_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
const SEEN_MAX = 2_000;

const CHAT_NOTICE =
  "chat mode on: every line you type goes to the coordinator, not to a model. Left as pi does them: built-in " +
  "slash commands (/model, /compact, /quit), !cmd and !!cmd (your own shell), and lines typed during compaction " +
  "(queued, then sent when pi flushes the queue). /pp off leaves chat mode.";

export function errorText(e: unknown): string {
  if (e instanceof PpError || e instanceof CliError) return `${e.code}: ${e.message}`;
  return e instanceof Error ? e.message : String(e);
}

const isUnavailable = (e: unknown): boolean => e instanceof PpError && e.code === "E_UNAVAILABLE";
const fatalForPoll = (e: unknown): boolean =>
  (e instanceof PpError && (e.code === "E_ANCESTRY" || e.code === "E_PROTO")) ||
  (e instanceof CliError && e.code === "E_NOT_IN_PROJECT");

export function createOperator<P extends { id: string }>(pi: ExtensionAPI, deps: OperatorDeps<P>): void {
  let mode = false;
  /** `--pp-chat`: the mode cannot be turned off, so a typed line can never reach a model. */
  let locked = false;
  let cwd = process.cwd();
  let ui: ExtensionContext["ui"] | undefined;
  /** `/pp @<project>`: this session's binding; unset means "the project of pi's cwd". */
  let flag: string | undefined;
  let bound: { key: string; project: P } | undefined;
  let client: OperatorClient | undefined;
  let connecting: Promise<OperatorClient> | undefined;
  /** Bumped on shutdown and on a rebind: a poll loop of an older generation ends. */
  let generation = 0;
  let polling = false;
  let wake: (() => void) | undefined;
  const shown = new Set<string>();

  registerRenderers(pi);

  const note = (text: string, level: NoteData["level"] = "info"): void => {
    pi.appendEntry<NoteData>(ENTRY.note, { level, text });
  };

  function project(): P {
    const key = `${cwd}\n${flag ?? ""}`;
    if (bound?.key !== key) bound = { key, project: deps.resolveProject(cwd, flag) };
    return bound.project;
  }

  function dropClient(): void {
    const c = client;
    client = undefined;
    connecting = undefined;
    c?.close();
  }

  async function getClient(p: P): Promise<OperatorClient> {
    if (client !== undefined) return client;
    connecting ??= deps.connect(p, cwd).then(
      (c) => {
        client = c;
        void c.closed.then(() => {
          if (client === c) {
            client = undefined;
            connecting = undefined;
          }
        });
        return c;
      },
      (e: unknown) => {
        connecting = undefined;
        throw e;
      },
    );
    return connecting;
  }

  /** One call; a connection that projectd closed since the last one (a restart) is replaced once. */
  async function call<T>(p: P, fn: (c: OperatorClient) => Promise<T>): Promise<T> {
    try {
      return await fn(await getClient(p));
    } catch (e) {
      if (!isUnavailable(e)) throw e;
      dropClient();
      return fn(await getClient(p));
    }
  }

  function setStatus(): void {
    if (ui === undefined) return;
    try {
      let text: string | undefined;
      if (mode) {
        try {
          text = `pp chat: ${project().id}`;
        } catch {
          text = "pp chat: (no project)";
        }
      }
      ui.setStatus("pp", text);
    } catch {
      // a UI that went away with its session
    }
  }

  /** Writes the posts that are new to this session; returns how many. */
  function show(items: readonly MessageView[]): number {
    let n = 0;
    for (const m of items) {
      if (shown.has(m.message_id)) continue;
      shown.add(m.message_id);
      if (shown.size > SEEN_MAX) shown.delete(shown.values().next().value ?? "");
      pi.appendEntry<PostData>(ENTRY.post, {
        id: m.message_id,
        author: m.author,
        kind: m.kind,
        text: m.text,
        at: m.created_at,
      });
      n++;
    }
    return n;
  }

  function sleep(ms: number, gen: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        if (wake === done) wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, ms);
      wake = done;
      if (gen !== generation) done();
    });
  }

  /** The `replies.pull` long-poll (D129): one loop per session, from the first send or pull until shutdown. */
  function ensurePoller(): void {
    if (polling) return;
    let p: P;
    try {
      p = project();
    } catch (e) {
      note(errorText(e), "error");
      return;
    }
    polling = true;
    const gen = generation;
    void (async () => {
      let backoff = BACKOFF_START_MS;
      let failures = 0;
      let lastError = "";
      try {
        while (gen === generation) {
          try {
            const c = await getClient(p);
            await pullFromCursor(
              c,
              deps.cursorFile(p),
              { limit: PAGE, wait_ms: POLL_WAIT_MS, mark_seen: true },
              (items) => void show(items),
            );
            backoff = BACKOFF_START_MS;
            failures = 0;
            lastError = "";
          } catch (e) {
            if (gen !== generation) break;
            const text = errorText(e);
            failures++;
            // One failure is a projectd restart that the next connect heals; say it only when it persists or is final.
            if (text !== lastError && (failures > 1 || fatalForPoll(e))) note(`replies: ${text}`, "error");
            lastError = text;
            if (fatalForPoll(e)) break;
            dropClient();
            await sleep(backoff, gen);
            backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
          }
        }
      } finally {
        if (gen === generation) polling = false;
      }
    })();
  }

  function stop(): void {
    generation++;
    polling = false;
    wake?.();
    dropClient();
  }

  async function pullOnce(): Promise<void> {
    const p = project();
    let total = 0;
    let page: { items: MessageView[] };
    do {
      page = await call(p, (c) =>
        pullFromCursor(c, deps.cursorFile(p), { limit: PAGE, mark_seen: true }, (items) => {
          total += show(items);
        }),
      );
    } while (page.items.length === PAGE);
    if (total === 0) note("no new posts");
  }

  async function sendText(text: string): Promise<void> {
    pi.appendEntry<SentData>(ENTRY.sent, { text });
    try {
      const p = project();
      await call(p, (c) => c.call("message.send", { text, client_msg_id: randomUUID() }));
      ensurePoller();
    } catch (e) {
      note(`not sent: ${errorText(e)}`, "error");
    }
  }

  function rebind(name: string): boolean {
    let next: P;
    try {
      next = deps.resolveProject(cwd, name);
    } catch (e) {
      note(errorText(e), "error");
      return false;
    }
    if (bound?.project.id !== next.id || flag !== name) {
      stop();
      flag = name;
      bound = { key: `${cwd}\n${name}`, project: next };
    }
    note(`talking to project ${next.id}`);
    setStatus();
    return true;
  }

  const rememberCtx = (ctx: ExtensionContext): void => {
    cwd = ctx.cwd;
    ui = ctx.ui;
  };

  pi.registerFlag("pp-chat", {
    description: "Start in pp chat mode: every typed line goes to the coordinator (the launcher `pp chat` sets it)",
    type: "boolean",
  });

  pi.on("session_start", (_event, ctx) => {
    rememberCtx(ctx);
    generation++;
    polling = false;
    mode = pi.getFlag("pp-chat") === true;
    locked = mode;
    setStatus();
    if (mode) ensurePoller();
  });

  pi.on("session_shutdown", (_event, ctx) => {
    rememberCtx(ctx);
    stop();
    mode = false;
    setStatus();
    ui = undefined;
  });

  pi.registerCommand("pp", {
    description: "/pp [@project] <text> sends to the coordinator; /pp pulls new posts; /pp on|off toggles chat mode",
    handler: async (args, ctx) => {
      rememberCtx(ctx);
      const raw = args.trim();
      if (raw === "on") {
        mode = true;
        setStatus();
        note(CHAT_NOTICE);
        ensurePoller();
        return;
      }
      if (raw === "off") {
        if (locked) {
          note("pp chat always sends to the coordinator and cannot be turned off; quit pi to leave", "error");
          return;
        }
        mode = false;
        setStatus();
        note("chat mode off: typed lines go to pi's model again");
        return;
      }
      let rest = raw;
      const at = /^@(\S+)(?:\s+([\s\S]*))?$/.exec(raw);
      if (at !== null) {
        if (!rebind(at[1] ?? "")) return;
        rest = (at[2] ?? "").trim();
      }
      try {
        if (rest !== "") await sendText(rest);
        else {
          await pullOnce();
          ensurePoller();
        }
      } catch (e) {
        note(errorText(e), "error");
      }
    },
  });

  pi.registerCommand("pp-decide", {
    description: "/pp-decide <card> <option> [text] answers a decision card (option: its number or its label)",
    handler: async (args, ctx) => {
      rememberCtx(ctx);
      const m = /^(\S+)\s+(\S+)(?:\s+([\s\S]+))?$/.exec(args.trim());
      if (m === null) {
        note("usage: /pp-decide <card> <option> [text]", "error");
        return;
      }
      const [, card = "", option = "", text] = m;
      try {
        const p = project();
        const res = await call(p, async (c) => {
          const { decisions } = await c.call("decisions.list", {});
          const d = pickCard(decisions, card);
          return c.call("decision.answer", {
            decision_id: d.decision_id,
            option: pickOption(d, option),
            ...(text !== undefined && text.trim() !== "" ? { text: text.trim() } : {}),
          });
        });
        note(`${res.status}: ${res.note}`, res.status === "resolved" ? "info" : "error");
        ensurePoller();
      } catch (e) {
        note(errorText(e), "error");
      }
    },
  });

  pi.on("input", async (event) => {
    if (!mode || event.source !== "interactive") return { action: "continue" };
    // Fail closed: while the mode is on nothing below may return `continue`, so no line reaches a model.
    try {
      const text = event.text.trim();
      if (text === "") return { action: "handled" };
      if (text.startsWith("/")) {
        note("chat mode: slash text is not sent; use /pp <text> for a line that starts with /, or /pp off", "error");
        return { action: "handled" };
      }
      await sendText(text);
    } catch (e) {
      note(`not sent: ${errorText(e)}`, "error");
    }
    return { action: "handled" };
  });
}

/** A card by its id or by a unique prefix of it (ULIDs are long). */
function pickCard(decisions: readonly DecisionView[], arg: string): DecisionView {
  const want = arg.toUpperCase();
  const exact = decisions.find((d) => d.decision_id === want);
  if (exact !== undefined) return exact;
  const prefix = decisions.filter((d) => d.decision_id.startsWith(want));
  if (prefix.length === 1 && prefix[0] !== undefined) return prefix[0];
  if (prefix.length > 1) throw new CliError(2, "E_USAGE", `card ${arg} is ambiguous (${String(prefix.length)} match)`);
  throw new PpError("E_NOT_FOUND", `no card ${arg}`);
}

/** An option by its index or its label (exact, then unique prefix; case-insensitive). */
function pickOption(d: DecisionView, arg: string): number {
  if (/^\d+$/.test(arg)) return Number.parseInt(arg, 10);
  const want = arg.toLowerCase();
  const labels = d.options.map((o) => o.toLowerCase());
  let at = labels.indexOf(want);
  if (at < 0) {
    const hits = labels.flatMap((l, i) => (l.startsWith(want) ? [i] : []));
    if (hits.length === 1) at = hits[0] ?? -1;
  }
  if (at < 0) {
    const list = d.options.map((o, i) => `[${String(i)}] ${o}`).join(", ");
    throw new CliError(2, "E_USAGE", `no option ${JSON.stringify(arg)} on this card: ${list}`);
  }
  return at;
}

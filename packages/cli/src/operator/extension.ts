// The operator's pi extension (D129, 04 §5): `/pp`, `/pp-decide`, chat mode and the `--pp-chat` flag. It runs inside the
// operator's OWN interactive pi, never in a projectd child (children run `-ne`). Registration invariant, enforced by a
// test: two commands, one flag, one `input` handler, no tool, no shortcut, no `sendMessage`/`sendUserMessage`, no
// `context` handler. `/pp threads` (D271) adds a read-only watch panel: it never calls `attach.input`. Everything the operator sees (echo, posts, errors, notices) is written with `appendEntry`, which pi keeps
// out of the model context; so no model can ever read the coordinator's replies or send it a message.

import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { decide, namesCard, type OperatorClient, pullFromCursor } from "@pp/cli/client";
import { PpError, THREAD_STATES } from "@pp/protocol";
import type { MessageView, StatusView, ThreadView } from "@pp/protocol";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { CliError } from "../args.ts";
import { activityFromStatus, formatActivity, type Activity } from "./activity.ts";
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
const WATCH_LINES = 8;
// Full status reads include historical data: limit each chat to four snapshots per minute.
const ACTIVITY_INTERVAL_MS = 15_000;
const ACTIVITY_TIMEOUT_MS = 5_000;
const TERMINAL = new Set<string>(["done", "failed", "cancelled", "closed"]);
const LIVE_STATES = THREAD_STATES.filter((st) => !TERMINAL.has(st));
const STOP_WATCHING = "Stop watching";
const WATCH_KEY = "pp-watch";

/** Footer parts (D271): zero counts are dropped. */
function countParts(n: number, m: number): string[] {
  return [...(n > 0 ? [`${n} active`] : []), ...(m > 0 ? [`${m} needs you`] : [])];
}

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
  /** The last `status` read: non-terminal threads, open cards, the coordinator's model (D271, D272). */
  let counts = { active: 0, cards: 0, model: undefined as string | undefined };
  let activity: Activity = { freshness: "initial" };
  let activityToken = 0;
  let activityWake: (() => void) | undefined;
  let activityConnectionWake: (() => void) | undefined;
  let activityBackingOff = false;
  let footerRender: (() => void) | undefined;
  /** `/pp threads`: one watch at a time, on its own second connection (D271). */
  let watch: { threadId: string; conn: OperatorClient } | undefined;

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
    if (c !== undefined) activityConnectionWake?.();
    c?.close();
  }

  function checkCurrent(gen: number): void {
    if (gen !== generation) throw new Error("project binding changed");
  }

  async function getClient(p: P, gen: number): Promise<OperatorClient> {
    checkCurrent(gen);
    if (client !== undefined) return client;
    if (connecting === undefined) {
      const pending = deps.connect(p, cwd).then(
        (c) => {
          if (gen !== generation || connecting !== pending) {
            c.close();
            throw new Error("project binding changed");
          }
          client = c;
          if (mode && activity.freshness === "disconnected" && !activityBackingOff) activityWake?.();
          void c.closed.then(() => {
            if (client === c) {
              client = undefined;
              activityConnectionWake?.();
              if (mode) {
                activity = { freshness: "disconnected" };
                setStatus();
                if (!activityBackingOff) activityWake?.();
              }
              if (connecting === pending) connecting = undefined;
            }
          });
          return c;
        },
        (e: unknown) => {
          if (connecting === pending) connecting = undefined;
          throw e;
        },
      );
      connecting = pending;
    }
    const c = await connecting;
    checkCurrent(gen);
    return c;
  }

  /** One call; a connection that projectd closed since the last one (a restart) is replaced once. */
  async function call<T>(p: P, fn: (c: OperatorClient, check: () => void) => Promise<T>): Promise<T> {
    const gen = generation;
    const check = (): void => checkCurrent(gen);
    let used: OperatorClient | undefined;
    try {
      used = await getClient(p, gen);
      check();
      const result = await fn(used, check);
      check();
      return result;
    } catch (e) {
      check();
      if (!isUnavailable(e)) throw e;
      if (used !== undefined && client === used) dropClient();
      const c = await getClient(p, gen);
      check();
      const result = await fn(c, check);
      check();
      return result;
    }
  }

  function setStatus(): void {
    if (ui === undefined) return;
    try {
      const tail = countParts(counts.active, counts.cards);
      let text: string | undefined;
      if (mode) {
        let id: string;
        try {
          id = project().id;
        } catch {
          id = "(no project)";
        }
        text = formatActivity(id, activity, 200);
      } else if (tail.length > 0) {
        text = ["pp:", tail.join(" · ")].join(" ");
      }
      ui.setStatus("pp", text);
      footerRender?.();
    } catch {
      // a UI that went away with its session
    }
  }

  /** One `status` read for the footer counts; a failure keeps the last numbers (the poller says when projectd is gone). */
  async function refreshCounts(): Promise<void> {
    if (mode) return;
    try {
      const p = project();
      const gen = generation;
      let st: StatusView;
      try {
        st = await (await getClient(p, gen)).call("status", {});
      } catch (e) {
        // A shutdown or rebind closed the connection under us: do not open a new one for a footer.
        if (gen !== generation || mode || !isUnavailable(e)) return;
        st = await call(p, (c) => c.call("status", {}));
      }
      if (gen !== generation || mode) return;
      let active = 0;
      for (const [state, n] of Object.entries(st.threads)) if (!TERMINAL.has(state)) active += n ?? 0;
      counts = { active, cards: st.open_cards, model: st.coordinator_model };
      setStatus();
    } catch {
      // keep the last counts
    }
  }

  /** `pp chat` only (D272): pi's own footer shows an unknown model and 0%, which means nothing in a window with no model. */
  function installFooter(): void {
    ui?.setFooter((tui, theme) => {
      footerRender = () => tui.requestRender();
      return {
        render: (width: number): string[] => {
          let id: string;
          try {
            id = project().id;
          } catch {
            id = "(no project)";
          }
          const text = formatActivity(id, activity, Math.max(0, width - 1));
          return [truncateToWidth(theme.fg("dim", ` ${text}`), width)];
        },
        invalidate: () => undefined,
        dispose: () => {
          footerRender = undefined;
        },
      };
    });
  }

  function paintWatch(threadId: string, state: string, title: string, lines: readonly string[]): void {
    try {
      ui?.setWidget(WATCH_KEY, [`watching ${threadId} · ${state} · ${title}`, ...lines.slice(-WATCH_LINES)]);
    } catch {
      // a UI that went away with its session
    }
  }

  function stopWatch(): void {
    const w = watch;
    watch = undefined;
    w?.conn.close();
    try {
      ui?.setWidget(WATCH_KEY, undefined);
    } catch {
      // a UI that went away with its session
    }
  }

  /** Read-only: `attach.open` only, never `attach.input`, `thread.cancel`, `thread.close` or `thread.restart`. */
  async function startWatch(p: P, t: ThreadView): Promise<void> {
    stopWatch();
    const conn = await deps.connect(p, cwd);
    const mine = { threadId: t.thread_id, conn };
    watch = mine;
    const lines: string[] = [];
    let tail = "";
    let state: string = t.state;
    const paint = (): void => {
      if (watch === mine) paintWatch(t.thread_id, state, t.title, tail === "" ? lines : [...lines, tail]);
    };
    paint();
    try {
      const res = await conn.request(
        "attach.open",
        { thread_id: t.thread_id },
        {
          onEvent: (m, pl) => {
            if (watch !== mine) return;
            if (m === "attach.state") state = String(pl["state"]);
            else if (m === "attach.output" && typeof pl["text"] === "string") {
              const parts = (tail + pl["text"]).split("\n");
              tail = parts.pop() ?? "";
              lines.push(...parts);
              if (lines.length > WATCH_LINES) lines.splice(0, lines.length - WATCH_LINES);
            }
            paint();
          },
        },
      );
      if (watch !== mine) return;
      stopWatch();
      note(`${t.thread_id} ${String((res as { state?: unknown } | null)?.state ?? state)}: watch ended`);
    } catch (e) {
      if (watch !== mine) return; // our own detach closes the socket
      stopWatch();
      note(`watch ${t.thread_id}: ${errorText(e)}`, "error");
    }
  }

  async function threadsPicker(): Promise<void> {
    if (ui === undefined) return;
    const p = project();
    const { threads } = await call(p, (c) => c.call("threads.list", { states: [...LIVE_STATES] }));
    const rows = new Map<string, ThreadView>();
    for (const t of threads) rows.set(`${t.thread_id} · ${t.state} · ${t.title}`, t);
    const options = [...(watch === undefined ? [] : [STOP_WATCHING]), ...rows.keys()];
    if (options.length === 0) {
      note("no live threads");
      return;
    }
    const pick = await ui.select("Threads", options);
    if (pick === undefined) return;
    if (pick === STOP_WATCHING) {
      stopWatch();
      return;
    }
    const t = rows.get(pick);
    if (t !== undefined) void startWatch(p, t);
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
      void refreshCounts();
      try {
        while (gen === generation) {
          let c: OperatorClient | undefined;
          try {
            c = await getClient(p, gen);
            await pullFromCursor(
              c,
              deps.cursorFile(p),
              { limit: PAGE, wait_ms: POLL_WAIT_MS, mark_seen: true, checkCurrent: () => checkCurrent(gen) },
              (items) => void show(items),
            );
            void refreshCounts();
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
            if (c !== undefined && client === c) dropClient();
            await sleep(backoff, gen);
            backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
          }
        }
      } finally {
        if (gen === generation) polling = false;
      }
    })();
  }

  /** A separate serial status loop: replies can remain quiet indefinitely. */
  function startActivity(): void {
    if (!mode) return;
    const token = ++activityToken;
    const gen = generation;
    activityBackingOff = false;
    void (async () => {
      let backoff = ACTIVITY_INTERVAL_MS;
      while (mode && token === activityToken && gen === generation) {
        let c: OperatorClient | undefined;
        try {
          const p = project();
          c = await getClient(p, gen);
          if (!mode || token !== activityToken || gen !== generation) break;
          if (client !== c) continue;
          // A confirmed transport change abandons this wait; the old request retains its own timeout.
          // Promise.race attaches rejection handlers even if the old request settles later.
          const changed = Symbol("connection changed");
          let signal: (() => void) | undefined;
          const connectionChanged = new Promise<typeof changed>((resolve) => {
            signal = () => resolve(changed);
            activityConnectionWake = signal;
          });
          let st: StatusView | typeof changed;
          try {
            st = await Promise.race([c.call("status", {}, { timeoutMs: ACTIVITY_TIMEOUT_MS }), connectionChanged]);
          } finally {
            if (activityConnectionWake === signal) activityConnectionWake = undefined;
          }
          if (!mode || token !== activityToken || gen !== generation) break;
          if (st === changed) {
            if (client !== undefined) continue;
            throw new Error("connection closed");
          }
          if (client !== c) {
            if (client !== undefined) continue;
            throw new Error("connection closed");
          }
          if (st.project_id !== p.id) throw new Error("project changed");
          activity = activityFromStatus(st);
          backoff = ACTIVITY_INTERVAL_MS;
          setStatus();
        } catch {
          if (!mode || token !== activityToken || gen !== generation) break;
          if (c !== undefined && client !== c) {
            // A late result from a replaced connection cannot paint over its successor.
            if (client !== undefined) continue;
            activity = { freshness: "disconnected" };
            backoff = ACTIVITY_INTERVAL_MS;
          } else {
            activity = { freshness: c === undefined ? "disconnected" : "stale" };
            backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
            activityBackingOff = true;
          }
          // A status failure is not proof that the shared transport is unhealthy.
          setStatus();
        }
        await new Promise<void>((resolve) => {
          const done = (): void => {
            clearTimeout(timer);
            if (activityWake === done) activityWake = undefined;
            resolve();
          };
          const timer = setTimeout(done, backoff);
          activityWake = done;
          if (!mode || token !== activityToken || gen !== generation) done();
        });
        if (token === activityToken) activityBackingOff = false;
      }
    })();
  }

  function stopActivity(): void {
    activityToken++;
    activityBackingOff = false;
    activityConnectionWake?.();
    activityWake?.();
    activity = { freshness: "initial" };
    counts = { active: 0, cards: 0, model: undefined };
  }

  function stop(): void {
    generation++;
    stopActivity();
    polling = false;
    wake?.();
    stopWatch();
    dropClient();
  }

  async function pullOnce(): Promise<void> {
    const p = project();
    const gen = generation;
    let total = 0;
    let page: { items: MessageView[] };
    do {
      checkCurrent(gen);
      page = await call(p, (c, checkCurrent) =>
        pullFromCursor(c, deps.cursorFile(p), { limit: PAGE, mark_seen: true, checkCurrent }, (items) => {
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
      const clientMsgId = randomUUID();
      await call(p, (c) => c.call("message.send", { text, client_msg_id: clientMsgId }));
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
      if (mode) startActivity();
    }
    note(`talking to project ${next.id}`);
    setStatus();
    return true;
  }

  const rememberCtx = (ctx: ExtensionContext): void => {
    if (cwd !== ctx.cwd) {
      stop();
      bound = undefined;
      cwd = ctx.cwd;
      if (mode) startActivity();
    }
    ui = ctx.ui;
  };

  pi.registerFlag("pp-chat", {
    description: "Start in pp chat mode: every typed line goes to the coordinator (the launcher `pp chat` sets it)",
    type: "boolean",
  });

  pi.on("session_start", (_event, ctx) => {
    rememberCtx(ctx);
    stop();
    mode = pi.getFlag("pp-chat") === true;
    locked = mode;
    counts = { active: 0, cards: 0, model: undefined };
    setStatus();
    if (locked) installFooter();
    if (mode) {
      ensurePoller();
      startActivity();
    }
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
        if (!mode) {
          // Cancel any legacy footer read before starting the serial activity loop.
          dropClient();
          mode = true;
          startActivity();
        }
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
        stopActivity();
        dropClient();
        setStatus();
        note("chat mode off: typed lines go to pi's model again");
        return;
      }
      if (raw === "threads") {
        try {
          await threadsPicker();
        } catch (e) {
          note(errorText(e), "error");
        }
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
      void refreshCounts();
    },
  });

  pi.registerCommand("pp-decide", {
    description:
      "/pp-decide [<card>] <option> [text] answers a decision card (card: its thread or id, else the only open card; " +
      "option: its number or its label)",
    handler: async (args, ctx) => {
      rememberCtx(ctx);
      const line = args.trim();
      if (line === "") {
        note("usage: /pp-decide [<card>] <option> [text]", "error");
        return;
      }
      // Splits off one word; the text keeps its own spacing and lines.
      const word = (s: string): [string, string] => {
        const m = /^(\S+)\s*([\s\S]*)$/.exec(s);
        return [m?.[1] ?? "", m?.[2] ?? ""];
      };
      try {
        const p = project();
        const res = await call(p, async (c) => {
          const [first, after] = word(line);
          const named = after !== "" && (await namesCard(c, first));
          const [option, text] = named ? word(after) : [first, after];
          return decide(c, named ? first : undefined, option, text === "" ? undefined : text);
        });
        note(`${res.status}: ${res.note}`, res.status === "resolved" ? "info" : "error");
        ensurePoller();
      } catch (e) {
        note(errorText(e), "error");
      }
      void refreshCounts();
    },
  });

  pi.on("input", async (event, ctx) => {
    rememberCtx(ctx);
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

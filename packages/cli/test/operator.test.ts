// M6-3 (T1): the operator extension (D129) against a fake ExtensionAPI and a real operator socket (projectd's own
// `OperatorSocket` over a real project store): `/pp`, bare `/pp`, `/pp-decide`, `@project` rebinding, chat mode, the
// `--pp-chat` flag and the registration invariant.

import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { cursorFilePath, OperatorClient, pullFromCursor, readCursor } from "@pp/cli/client";
import { buildArgv, coreMethods, defineMethod } from "@pp/projectd";
import { opsockFixture, type OpsockFixture } from "@pp/projectd/test/opsock-harness";
import {
  AttachOpenParams,
  DecisionAnswerParams,
  DecisionsListParams,
  PpError,
  StatusParams,
  ThreadsListParams,
} from "@pp/protocol";
import type { DecisionAnswerResult, DecisionView, ThreadView } from "@pp/protocol";
import Type from "typebox";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { CliError, EXIT } from "../src/args.ts";
import { createOperator, type OperatorDeps } from "../src/operator/extension.ts";
import { ENTRY, postComponent, sentComponent } from "../src/operator/render.ts";

type Handler = (...a: never[]) => unknown;
interface Entry {
  customType: string;
  data: { text?: string; level?: string; author?: string; id?: string };
}

/** Records what the extension registers and uses. Any member outside `ALLOWED` is a breach of the D129 invariant. */
const ALLOWED = new Set(["registerCommand", "registerFlag", "getFlag", "on", "registerEntryRenderer", "appendEntry"]);

const UI_ALLOWED = new Set(["setStatus", "notify", "select", "setWidget"]);

class FakePi {
  commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
  flags: string[] = [];
  events: string[] = [];
  handlers = new Map<string, Handler>();
  renderers: string[] = [];
  entries: Entry[] = [];
  used = new Set<string>();
  flagValues: Record<string, boolean> = {};
  api: ExtensionAPI;

  constructor() {
    const target: Record<string, unknown> = {
      registerCommand: (name: string, o: { handler: (a: string, c: ExtensionContext) => Promise<void> }) =>
        this.commands.set(name, o.handler),
      registerFlag: (name: string) => this.flags.push(name),
      getFlag: (name: string) => this.flagValues[name],
      on: (event: string, h: Handler) => {
        this.events.push(event);
        this.handlers.set(event, h);
        return () => undefined;
      },
      registerEntryRenderer: (type: string) => this.renderers.push(type),
      appendEntry: (customType: string, data: Entry["data"]) => this.entries.push({ customType, data }),
    };
    this.api = new Proxy(target, {
      get: (t, prop) => {
        this.used.add(String(prop));
        return t[String(prop)];
      },
    }) as unknown as ExtensionAPI;
  }

  notes(): string[] {
    return this.entries.filter((e) => e.customType === ENTRY.note).map((e) => `${e.data.level}: ${e.data.text}`);
  }
  posts(): string[] {
    return this.entries.filter((e) => e.customType === ENTRY.post).map((e) => e.data.text ?? "");
  }
  sent(): string[] {
    return this.entries.filter((e) => e.customType === ENTRY.sent).map((e) => e.data.text ?? "");
  }
}

/** What the extension asks of `ctx.ui` (D271, D272): anything outside `allowed` is a breach of the invariant. */
class FakeUi {
  used = new Set<string>();
  widgets: Record<string, string[] | undefined> = {};
  footers = 0;
  footer: ((tui: unknown, theme: unknown, data: unknown) => { render(w: number): string[] }) | undefined;
  selected: { title: string; options: string[] }[] = [];
  /** What the next `select` returns: an option text, or a predicate over the options. */
  pick: (options: string[]) => string | undefined = () => undefined;
  api: ExtensionContext["ui"];
  constructor(status: Record<string, string | undefined>) {
    const target: Record<string, unknown> = {
      setStatus: (k: string, t: string | undefined) => (status[k] = t),
      notify: () => undefined,
      select: (title: string, options: string[]) => {
        this.selected.push({ title, options });
        return Promise.resolve(this.pick(options));
      },
      setWidget: (k: string, c: string[] | undefined) => (this.widgets[k] = c),
      setFooter: (f: FakeUi["footer"]) => {
        this.footers++;
        this.footer = f;
      },
    };
    this.api = new Proxy(target, {
      get: (t, prop) => {
        this.used.add(String(prop));
        return t[String(prop)];
      },
    }) as unknown as ExtensionContext["ui"];
  }
  /** The footer as pi would draw it (theme tokens pass through), or undefined while pi's own footer is in place. */
  footerText(): string | undefined {
    const theme = { fg: (_c: string, t: string) => t };
    return this.footer?.({ requestRender: () => undefined }, theme, {})
      .render(200)
      .join("\n");
  }
}

interface Rig {
  pi: FakePi;
  status: Record<string, string | undefined>;
  clients: OperatorClient[];
  ctx: ExtensionContext;
  cursor: string;
  fixtures: Record<string, OpsockFixture>;
  ui: FakeUi;
  pp(text: string): Promise<void>;
  decide(text: string): Promise<void>;
  input(text: string, o?: { source?: string; streamingBehavior?: string }): Promise<unknown>;
  start(): void;
  shutdown(): void;
}

/** One session of the extension over `projects` (each a real operator socket); `known` lists the resolvable ids. */
async function rig(
  projects: Record<string, OpsockFixture>,
  o: {
    resolve?: OperatorDeps<{ id: string }>["resolveProject"];
    connect?: OperatorDeps<{ id: string }>["connect"];
    /** `--pp-chat`. */
    chat?: boolean;
  } = {},
): Promise<Rig> {
  const pi = new FakePi();
  const status: Record<string, string | undefined> = {};
  const clients: OperatorClient[] = [];
  const state = join(Object.values(projects)[0]?.dir ?? ".", "state");
  const ui = new FakeUi(status);
  pi.flagValues["pp-chat"] = o.chat === true;
  const ctx = { cwd: "/work/p1", ui: ui.api } as unknown as ExtensionContext;
  const deps: OperatorDeps<{ id: string }> = {
    resolveProject:
      o.resolve ??
      ((_cwd, flag) => {
        const id = flag ?? "p1";
        if (!(id in projects))
          throw new CliError(EXIT.usage, "E_NOT_IN_PROJECT", `not in a project: ${id}; run pp init`);
        return { id };
      }),
    connect:
      o.connect ??
      (async (p) => {
        const f = projects[p.id];
        if (f === undefined) throw new Error(`no fixture ${p.id}`);
        const c = await OperatorClient.connect({ socketPath: f.socketPath, client: "pp-pi/test" });
        clients.push(c);
        onTestFinished(() => c.close());
        return c;
      }),
    cursorFile: (p) => cursorFilePath(p.id, { XDG_STATE_HOME: state }),
  };
  createOperator(pi.api, deps);
  const command = (name: string) => {
    const h = pi.commands.get(name);
    if (h === undefined) throw new Error(`no command ${name}`);
    return h;
  };
  const r: Rig = {
    pi,
    status,
    clients,
    ctx,
    ui,
    cursor: cursorFilePath("p1", { XDG_STATE_HOME: state }),
    fixtures: projects,
    pp: (text) => command("pp")(text, ctx),
    decide: (text) => command("pp-decide")(text, ctx),
    input: async (text, ev = {}) =>
      (pi.handlers.get("input") as (e: unknown, c: unknown) => Promise<unknown>)(
        { type: "input", text, source: "interactive", ...ev },
        ctx,
      ),
    start: () => (pi.handlers.get("session_start") as (e: unknown, c: unknown) => void)({ type: "session_start" }, ctx),
    shutdown: () =>
      (pi.handlers.get("session_shutdown") as (e: unknown, c: unknown) => void)({ type: "session_shutdown" }, ctx),
  };
  onTestFinished(() => r.shutdown());
  r.start();
  return r;
}

const inRows = (f: OpsockFixture) =>
  f.db.prepare("SELECT channel, author, text FROM messages WHERE dir = 'in' ORDER BY id").all();

describe("operator extension: registration invariant (D129)", () => {
  it("registers two commands, one flag, one input handler, no tool, and never touches sendMessage", async () => {
    const f = await opsockFixture();
    const r = await rig({ p1: f });
    expect([...r.pi.commands.keys()].sort()).toEqual(["pp", "pp-decide"]);
    expect(r.pi.flags).toEqual(["pp-chat"]);
    expect(r.pi.events.filter((e) => e === "input")).toHaveLength(1);
    expect(r.pi.events.sort()).toEqual(["input", "session_shutdown", "session_start"]);
    expect(r.pi.events).not.toContain("context");
    // Every use of the pi API goes through the proxy: nothing outside the allowed six, so no registerTool and no
    // sendMessage / sendUserMessage / setActiveTools even by reference.
    expect([...r.pi.used].filter((m) => !ALLOWED.has(m))).toEqual([]);
    expect([...r.pi.used].filter((m) => /tool|sendMessage|sendUserMessage/i.test(m))).toEqual([]);
    expect(r.pi.renderers.sort()).toEqual(["pp-note", "pp-post", "pp-sent"]);
    // No shortcut, no tool, no custom footer outside `pp chat` (D271, D272).
    expect([...r.pi.used].filter((m) => /shortcut/i.test(m))).toEqual([]);
    expect(r.ui.footers).toBe(0);
    await r.pp("threads");
    expect([...r.ui.used].filter((m) => !UI_ALLOWED.has(m))).toEqual([]);
  });
});

describe("operator extension: /pp and /pp-decide against a real operator socket", () => {
  it("/pp <text> sends one message over message.send, echoes it, and the poller shows the reply", async () => {
    const f = await opsockFixture();
    const r = await rig({ p1: f });
    await r.pp("  hello coordinator ");
    expect(inRows(f)).toEqual([{ channel: "cli", author: "operator", text: "hello coordinator" }]);
    expect(r.pi.sent()).toEqual(["hello coordinator"]);
    // The long-poll started with the first /pp: a post that arrives later is drawn without another command.
    f.post("hi operator");
    await vi.waitFor(() => expect(r.pi.posts()).toEqual(["hi operator"]));
    expect(r.pi.entries.find((e) => e.customType === ENTRY.post)?.data).toMatchObject({ author: "coordinator" });
    await vi.waitFor(() => expect(readCursor(r.cursor)).toMatch(/^m:/));
  });

  it("bare /pp pulls unseen posts once; the cursor file is the one pp inbox uses", async () => {
    const f = await opsockFixture();
    f.post("one");
    f.post("two");
    const r = await rig({ p1: f });
    await r.pp("");
    expect(r.pi.posts()).toEqual(["one", "two"]);
    expect(r.pi.notes()).toEqual([]);
    // Nothing is left for `pp inbox` (the same pullFromCursor over the same file) ...
    const inbox = await f.connect();
    expect((await pullFromCursor(inbox, r.cursor, { limit: 200, mark_seen: true }, () => undefined)).items).toEqual([]);
    await r.pp("");
    expect(r.pi.notes()).toEqual(["info: no new posts"]);
  });

  it("a post that pp inbox already took is not shown again", async () => {
    const f = await opsockFixture();
    f.post("taken by pp inbox");
    const r = await rig({ p1: f });
    const inbox = await f.connect();
    expect(
      (await pullFromCursor(inbox, r.cursor, { limit: 200, mark_seen: true }, () => undefined)).items,
    ).toHaveLength(1);
    await r.pp("");
    expect(r.pi.posts()).toEqual([]);
    expect(r.pi.notes()).toEqual(["info: no new posts"]);
  });

  it("/pp-decide answers a card by id prefix and option label or number, with text", async () => {
    const answers: unknown[] = [];
    const card: DecisionView = {
      decision_id: "01HZZZZZZZZZZZZZZZZZZZZZZZ",
      origin: "coordinator",
      question: "Ship it?",
      options: ["ship", "hold", "cancel thread"],
      recommended: 0,
      reason: "r",
      status: "open",
      ticket_ids: [],
      created_at: 1,
    };
    const methods = coreMethods();
    methods.set(
      "decisions.list",
      defineMethod({ gate: "none", params: DecisionsListParams, handle: () => ({ decisions: [card] }) }),
    );
    methods.set(
      "decision.answer",
      defineMethod({
        gate: "ancestry",
        params: DecisionAnswerParams,
        handle: (_c, p): DecisionAnswerResult => {
          answers.push(p);
          return { status: "resolved", note: `answered: ${card.options[p.option] ?? "?"}` };
        },
      }),
    );
    const f = await opsockFixture({ methods });
    const r = await rig({ p1: f });
    await r.decide("01HZZZ Hold");
    await r.decide("01HZZZZZZZZZZZZZZZZZZZZZZZ 0 because of the audit");
    await r.decide("01HZZZ nope");
    await r.decide("01H 1");
    await r.decide("");
    expect(answers).toEqual([
      { decision_id: card.decision_id, option: 1 },
      { decision_id: card.decision_id, option: 0, text: "because of the audit" },
      { decision_id: card.decision_id, option: 1 },
    ]);
    expect(r.pi.notes()).toEqual([
      "info: resolved: answered: hold",
      "info: resolved: answered: ship",
      expect.stringMatching(/^error: E_SCHEMA: unknown option "nope"; 0 ship, 1 hold/),
      "info: resolved: answered: hold",
      "error: usage: /pp-decide [<card>] <option> [text]",
    ]);
  });

  it("/pp-decide names a card by its thread, or answers the only open card; several open need a name (D288)", async () => {
    const answers: unknown[] = [];
    const view = (id: string, thread: string, options: string[]): DecisionView => ({
      decision_id: id,
      thread_id: thread,
      origin: "projectd",
      question: `Question for ${thread}?`,
      options,
      recommended: 0,
      reason: "r",
      status: "open",
      ticket_ids: [],
      created_at: 1,
    });
    let cards = [view("01HAAAAAAAAAAAAAAAAAAAAAAA", "t3", ["resume", "re-brief", "cancel the thread"])];
    const methods = coreMethods();
    methods.set(
      "decisions.list",
      defineMethod({ gate: "none", params: DecisionsListParams, handle: () => ({ decisions: cards }) }),
    );
    methods.set(
      "decision.answer",
      defineMethod({
        gate: "ancestry",
        params: DecisionAnswerParams,
        handle: (_c, p): DecisionAnswerResult => {
          answers.push(p);
          return { status: "resolved", note: "answered" };
        },
      }),
    );
    const f = await opsockFixture({ methods });
    const r = await rig({ p1: f });
    await r.decide("t3 re-brief focus on\nthe parser");
    await r.decide("0");
    await r.decide("cancel");
    cards = [...cards, view("01HBBBBBBBBBBBBBBBBBBBBBBB", "t4", ["yes", "no"])];
    await r.decide("1");
    await r.decide("t4 yes");
    expect(answers).toEqual([
      { decision_id: "01HAAAAAAAAAAAAAAAAAAAAAAA", option: 1, text: "focus on\nthe parser" },
      { decision_id: "01HAAAAAAAAAAAAAAAAAAAAAAA", option: 0 },
      { decision_id: "01HAAAAAAAAAAAAAAAAAAAAAAA", option: 2 },
      { decision_id: "01HBBBBBBBBBBBBBBBBBBBBBBB", option: 0 },
    ]);
    expect(r.pi.notes()[3]).toMatch(/^error: E_NOT_FOUND: 2 open cards; name one \(thread or id\):\n {2}t3 {2}01HAAA/);
  });

  it("/pp @project rebinds the session to another project", async () => {
    const f1 = await opsockFixture();
    const f2 = await opsockFixture();
    const r = await rig({ p1: f1, p2: f2 });
    await r.pp("to one");
    await r.pp("@p2 to two");
    await r.pp("still two");
    expect(inRows(f1)).toEqual([{ channel: "cli", author: "operator", text: "to one" }]);
    expect(inRows(f2).map((m) => (m as { text: string }).text)).toEqual(["to two", "still two"]);
    // The poller moved with the binding: a post of p2 shows, one of p1 does not.
    f1.post("from one");
    f2.post("from two");
    await vi.waitFor(() => expect(r.pi.posts()).toContain("from two"));
    expect(r.pi.posts()).not.toContain("from one");
    await r.pp("@nowhere text");
    expect(r.pi.notes().at(-1)).toMatch(/^error: E_NOT_IN_PROJECT/);
    await r.pp("back on two");
    expect(inRows(f2)).toHaveLength(3);
  });

  it("no project: an error entry, nothing thrown, nothing sent", async () => {
    const f = await opsockFixture();
    const r = await rig(
      { p1: f },
      {
        resolve: () => {
          throw new CliError(EXIT.usage, "E_NOT_IN_PROJECT", "not in a project: /x; run pp init");
        },
      },
    );
    await expect(r.pp("hello")).resolves.toBeUndefined();
    await expect(r.pp("")).resolves.toBeUndefined();
    expect(r.pi.notes().every((n) => /^error: (not sent: )?E_NOT_IN_PROJECT/.test(n))).toBe(true);
    expect(r.pi.notes().length).toBeGreaterThanOrEqual(2);
    expect(inRows(f)).toEqual([]);
  });

  it("the poller stops on session_shutdown: its connection closes and later posts are not drawn", async () => {
    const f = await opsockFixture();
    const r = await rig({ p1: f });
    await r.pp("start");
    const [c] = r.clients;
    expect(c).toBeDefined();
    r.shutdown();
    await c?.closed;
    f.post("after shutdown");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(r.pi.posts()).toEqual([]);
    expect(r.clients).toHaveLength(1);
  });

  it("a projectd restart: the connection is replaced on the next send", async () => {
    const f = await opsockFixture();
    const r = await rig({ p1: f });
    await r.pp("one");
    r.clients[0]?.close();
    await r.clients[0]?.closed;
    await r.pp("two");
    expect(inRows(f).map((m) => (m as { text: string }).text)).toEqual(["one", "two"]);
    expect(r.pi.notes().filter((n) => n.startsWith("error"))).toEqual([]);
  });
});

describe("operator extension: chat mode (D129)", () => {
  it("/pp on and /pp off toggle the mode and set and clear the footer status", async () => {
    const f = await opsockFixture();
    const r = await rig({ p1: f });
    expect(r.status["pp"]).toBeUndefined();
    await r.pp("on");
    expect(r.status["pp"]).toBe("pp chat: p1 · connecting");
    expect(r.pi.notes()[0]).toMatch(/chat mode on.*\/model.*!cmd.*compaction/);
    await r.pp("off");
    expect(r.status["pp"]).toBeUndefined();
    expect(await r.input("not for the coordinator")).toEqual({ action: "continue" });
    expect(inRows(f)).toEqual([]);
  });

  it("a line while on is one message.send, one echo entry, and handled (idle, steer and follow-up)", async () => {
    const f = await opsockFixture();
    const r = await rig({ p1: f });
    await r.pp("on");
    for (const ev of [{}, { streamingBehavior: "steer" }, { streamingBehavior: "followUp" }]) {
      expect(await r.input(`line ${JSON.stringify(ev)}`, ev)).toEqual({ action: "handled" });
    }
    expect(inRows(f).map((m) => (m as { text: string }).text)).toEqual([
      "line {}",
      'line {"streamingBehavior":"steer"}',
      'line {"streamingBehavior":"followUp"}',
    ]);
    expect(r.pi.sent()).toHaveLength(3);
    // The first line started the long-poll: the reply is drawn.
    f.post("reply");
    await vi.waitFor(() => expect(r.pi.posts()).toEqual(["reply"]));
  });

  it("a typed option is chat, never a card answer: '0' and 'yes' are message.send only (D288)", async () => {
    const answers: unknown[] = [];
    const methods = coreMethods();
    methods.set(
      "decision.answer",
      defineMethod({
        gate: "ancestry",
        params: DecisionAnswerParams,
        handle: (_c, p): DecisionAnswerResult => {
          answers.push(p);
          return { status: "resolved", note: "answered" };
        },
      }),
    );
    const f = await opsockFixture({ methods });
    const r = await rig({ p1: f });
    await r.pp("on");
    expect(await r.input("0")).toEqual({ action: "handled" });
    expect(await r.input("yes")).toEqual({ action: "handled" });
    expect(inRows(f).map((m) => (m as { text: string }).text)).toEqual(["0", "yes"]);
    expect(answers).toEqual([]);
  });

  it("fails closed: a failed send is an error entry and still handled, never continue", async () => {
    const f = await opsockFixture();
    // E_ANCESTRY: the test process counts as a child of projectd.
    f.live.current = { pids: new Set([process.pid]), pgids: new Set(), shellPgids: new Set() };
    const refused = await rig({ p1: f });
    await refused.pp("on");
    expect(await refused.input("under a thread's bash")).toEqual({ action: "handled" });
    expect(refused.pi.notes().some((n) => /^error: not sent: E_ANCESTRY/.test(n))).toBe(true);
    expect(refused.pi.notes().some((n) => /^error: replies: E_ANCESTRY/.test(n))).toBe(true);
    expect(inRows(f)).toEqual([]);

    const f2 = await opsockFixture();
    const down = await rig(
      { p1: f2 },
      { connect: () => Promise.reject(new PpError("E_UNAVAILABLE", "projectd is not running (--no-start)")) },
    );
    await down.pp("on");
    expect(await down.input("daemon down")).toEqual({ action: "handled" });
    expect(down.pi.notes().some((n) => /^error: not sent: E_UNAVAILABLE/.test(n))).toBe(true);

    const none = await rig(
      { p1: f2 },
      {
        resolve: () => {
          throw new CliError(EXIT.usage, "E_NOT_IN_PROJECT", "not in a project");
        },
      },
    );
    await none.pp("on");
    expect(none.status["pp"]).toBe("pp chat: (no project) · disconnected");
    expect(await none.input("no project")).toEqual({ action: "handled" });
    expect(none.pi.notes().some((n) => /^error: not sent: E_NOT_IN_PROJECT/.test(n))).toBe(true);
  });

  it("refuses slash text with a notice and does not send it; empty lines are swallowed", async () => {
    const f = await opsockFixture();
    const r = await rig({ p1: f });
    await r.pp("on");
    expect(await r.input("/skill:review x")).toEqual({ action: "handled" });
    expect(await r.input("   ")).toEqual({ action: "handled" });
    expect(r.pi.notes().at(-1)).toMatch(/^error: chat mode: slash text is not sent/);
    expect(inRows(f)).toEqual([]);
  });

  it("rpc and extension sources pass through, in both modes", async () => {
    const f = await opsockFixture();
    const r = await rig({ p1: f });
    expect(await r.input("hi", { source: "rpc" })).toEqual({ action: "continue" });
    await r.pp("on");
    expect(await r.input("hi", { source: "rpc" })).toEqual({ action: "continue" });
    expect(await r.input("hi", { source: "extension" })).toEqual({ action: "continue" });
    expect(inRows(f)).toEqual([]);
  });

  it("--pp-chat starts the mode on and /pp off refuses; one-shot /pp works in both modes", async () => {
    const f = await opsockFixture();
    const pi = new FakePi();
    pi.flagValues["pp-chat"] = true;
    // Build by hand: the flag must be set before session_start.
    const status: Record<string, string | undefined> = {};
    const ctx = {
      cwd: "/w",
      ui: { setStatus: (k: string, t?: string) => (status[k] = t), setFooter: () => undefined },
    } as unknown as ExtensionContext;
    createOperator(pi.api, {
      resolveProject: () => ({ id: "p1" }),
      connect: async () => {
        const c = await f.connect();
        return c;
      },
      cursorFile: () => join(f.dir, "cursor"),
    });
    (pi.handlers.get("session_start") as (e: unknown, c: unknown) => void)({}, ctx);
    onTestFinished(() => (pi.handlers.get("session_shutdown") as (e: unknown, c: unknown) => void)({}, ctx));
    expect(status["pp"]).toBe("pp chat: p1 · connecting");
    const input = pi.handlers.get("input") as (e: unknown, c: unknown) => Promise<unknown>;
    const cmd = (n: string, a: string) => pi.commands.get(n)?.(a, ctx);
    await cmd("pp", "off");
    expect(status["pp"]).toBe("pp chat: p1 · connecting");
    expect(pi.notes().at(-1)).toMatch(/^error: pp chat always sends to the coordinator and cannot be turned off/);
    expect(await input({ text: "a typed line", source: "interactive" }, ctx)).toEqual({ action: "handled" });
    await cmd("pp", "a slash command line");
    expect(inRows(f).map((m) => (m as { text: string }).text)).toEqual(["a typed line", "a slash command line"]);
    // The mode also switches on in a normal pi, where the one-shot form works either way.
    const g = await opsockFixture();
    const plain = await rig({ p1: g });
    await plain.pp("one-shot while off");
    await plain.pp("on");
    await plain.pp("one-shot while on");
    expect(inRows(g).map((m) => (m as { text: string }).text)).toEqual(["one-shot while off", "one-shot while on"]);
  });
});

describe("operator extension: children never load it (D129, 03 §3.3)", () => {
  it("every child role is launched with -ne and only the child package as -e", () => {
    for (const role of ["coordinator", "readonly", "code"] as const) {
      const argv = buildArgv({ role, ppPackage: "/dist/package/index.js", agentDir: "/a", sessionDir: "/s" });
      expect(argv).toContain("-ne");
      expect(argv.flatMap((a, i) => (a === "-e" ? [argv[i + 1]] : []))).toEqual(["/dist/package/index.js"]);
      expect(argv.join(" ")).not.toContain("pi-operator");
    }
  });
});

/** A socket whose `status`, `threads.list` and `attach.open` are scripted; `attach.input` and thread verbs are traps. */
async function threadsFixture(init: { active: number; cards: number; model?: string }) {
  const st = { ...init };
  const live: ThreadView[] = [];
  const calls: string[] = [];
  const streams = new Map<string, { emit: (text: string) => void; end: (state: string) => void }>();
  const methods = coreMethods();
  const trap = (name: "attach.input" | "thread.cancel" | "thread.close" | "thread.restart") =>
    methods.set(
      name,
      defineMethod({
        gate: "none",
        params: Type.Any(),
        handle: () => {
          calls.push(name);
          return {};
        },
      }),
    );
  for (const n of ["attach.input", "thread.cancel", "thread.close", "thread.restart"] as const) trap(n);
  methods.set(
    "status",
    defineMethod({
      gate: "none",
      params: StatusParams,
      handle: () => ({
        project_id: "p1",
        mode: { coord_mode: "normal", capped: false, safe: false },
        coordinator: "idle",
        ...(st.model === undefined ? {} : { coordinator_model: st.model }),
        threads: { running: st.active, done: 5, failed: 1 },
        open_cards: st.cards,
        unseen: 0,
        cost_24h_usd: 0,
        reserve_24h_usd: 0,
        push_failing: false,
        uncertain_ops: 0,
        unkillable_runs: 0,
      }),
    }),
  );
  methods.set(
    "threads.list",
    defineMethod({ gate: "none", params: ThreadsListParams, handle: () => ({ threads: live }) }),
  );
  methods.set(
    "attach.open",
    defineMethod({
      gate: "none",
      params: AttachOpenParams,
      handle: (ctx, p) => {
        calls.push(`attach.open ${p.thread_id}`);
        ctx.emit("attach.state", { thread_id: p.thread_id, state: "running" });
        return new Promise((resolve) => {
          streams.set(p.thread_id, {
            emit: (text) => ctx.emit("attach.output", { text }),
            end: (state) => resolve({ state }),
          });
          ctx.signal.addEventListener("abort", () => resolve({ state: "running" }), { once: true });
        });
      },
    }),
  );
  const f = await opsockFixture({ methods });
  const thread = (n: number, title: string): ThreadView => ({
    thread_id: `t${n}`,
    seq: n,
    title,
    type: "code",
    state: "running",
    state_since: 1,
    active_ms: 0,
    deadline_ms: 1,
    restarts_used: 0,
    extensions: 0,
    cap_raises: 0,
    cost_usd: 0,
    created_at: 1,
  });
  return { f, st, live, calls, streams, thread };
}
/** Polls (no fixed sleep) until the extension's background reads have drawn what the test expects. */
async function eventually(check: () => void, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    try {
      return check();
    } catch (e) {
      if (Date.now() > end) throw e;
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}

describe("operator extension: footer counts and /pp threads (D271)", () => {
  it(
    "the footer shows active threads and cards, drops zero parts, and clears when idle and off",
    { timeout: 25_000 },
    async () => {
      const t = await threadsFixture({ active: 0, cards: 0 });
      const r = await rig({ p1: t.f });
      await r.pp("on");
      await eventually(() => expect(r.status["pp"]).toBe("pp chat: p1 · coord idle"));
      t.st.active = 2;
      t.st.cards = 1;
      // No replies or commands are needed for an activity refresh.
      await eventually(() => expect(r.status["pp"]).toBe("pp chat: p1 · 1 needs you · coord idle · 2 running"), 18_000);
      await r.pp("off");
      await r.pp("");
      await eventually(() => expect(r.status["pp"]).toBe("pp: 2 active · 1 needs you"));
      t.st.active = 0;
      t.st.cards = 0;
      await r.pp("");
      await eventually(() => expect(r.status["pp"]).toBeUndefined());
    },
  );

  it("/pp threads lists live threads, a pick shows the last 8 lines in a widget, and it never writes", async () => {
    const t = await threadsFixture({ active: 2, cards: 0 });
    t.live.push(t.thread(1, "fix the parser"), t.thread(2, "write docs"));
    const r = await rig({ p1: t.f });
    r.ui.pick = (o) => o.find((x) => x.startsWith("t1"));
    await r.pp("threads");
    expect(r.ui.selected).toEqual([
      { title: "Threads", options: ["t1 · running · fix the parser", "t2 · running · write docs"] },
    ]);
    await eventually(() => expect(t.streams.has("t1")).toBe(true));
    t.streams.get("t1")?.emit(Array.from({ length: 12 }, (_, i) => `line ${i}\n`).join(""));
    await eventually(() =>
      expect(r.ui.widgets["pp-watch"]).toEqual([
        "watching t1 · running · fix the parser",
        ...Array.from({ length: 8 }, (_, i) => `line ${i + 4}`),
      ]),
    );
    expect(r.pi.entries.filter((e) => e.customType !== ENTRY.note)).toEqual([]);

    // Switch: the first watch is replaced, and "Stop watching" is the first row while watching.
    r.ui.pick = (o) => o.find((x) => x.startsWith("t2"));
    await r.pp("threads");
    expect(r.ui.selected[1]?.options[0]).toBe("Stop watching");
    await eventually(() => expect(r.ui.widgets["pp-watch"]?.[0]).toBe("watching t2 · running · write docs"));

    // Thread end: the widget is cleared and one note says so.
    t.streams.get("t2")?.end("done");
    await eventually(() => expect(r.ui.widgets["pp-watch"]).toBeUndefined());
    expect(r.pi.notes()).toEqual(["info: t2 done: watch ended"]);
    expect(t.calls.filter((c) => !c.startsWith("attach.open"))).toEqual([]);
  });

  it("Stop watching clears the widget; shutdown closes the watch connection", async () => {
    const t = await threadsFixture({ active: 1, cards: 0 });
    t.live.push(t.thread(1, "a"));
    const r = await rig({ p1: t.f });
    r.ui.pick = (o) => o.find((x) => x.startsWith("t1"));
    await r.pp("threads");
    await eventually(() => expect(r.ui.widgets["pp-watch"]).toBeDefined());
    r.ui.pick = (o) => o.find((x) => x === "Stop watching");
    await r.pp("threads");
    expect(r.ui.widgets["pp-watch"]).toBeUndefined();

    r.ui.pick = (o) => o.find((x) => x.startsWith("t1"));
    await r.pp("threads");
    await eventually(() => expect(r.ui.widgets["pp-watch"]).toBeDefined());
    expect(r.clients).toHaveLength(3); // the session's connection, and one per watch
    r.shutdown();
    await eventually(() => expect(r.ui.widgets["pp-watch"]).toBeUndefined());
    await Promise.all(r.clients.slice(1).map((c) => c.closed));
  });

  it("says so when no thread is live", async () => {
    const t = await threadsFixture({ active: 0, cards: 0 });
    const r = await rig({ p1: t.f });
    await r.pp("threads");
    expect(r.pi.notes()).toEqual(["info: no live threads"]);
    expect(r.ui.selected).toEqual([]);
  });
});

describe("operator extension: activity lifecycle", () => {
  it.each(["success", "failure"] as const)(
    "ignores a late %s from a replaced connection and retries promptly",
    async (outcome) => {
      const t = await threadsFixture({ active: 0, cards: 0 });
      let disconnect: (() => void) | undefined;
      let finish: ((value: unknown) => void) | undefined;
      let fail: ((reason: Error) => void) | undefined;
      let made = 0;
      let secondReads = 0;
      const connect = async (): Promise<OperatorClient> => {
        const number = ++made;
        return {
          close: vi.fn(),
          closed: new Promise<void>((resolve) => {
            if (number === 1) disconnect = resolve;
          }),
          call: (method: string) => {
            if (method === "message.send") return Promise.resolve({});
            if (method !== "status") return new Promise(() => undefined);
            if (number === 1)
              return new Promise((resolve, reject) => {
                finish = resolve;
                fail = reject;
              });
            secondReads++;
            return Promise.resolve({
              project_id: "p1",
              coordinator: "streaming",
              threads: { running: 2 },
              open_cards: 0,
            });
          },
        } as unknown as OperatorClient;
      };
      const r = await rig({ p1: t.f }, { connect });
      await r.pp("on");
      await eventually(() => expect(finish).toBeDefined());
      disconnect?.();
      await eventually(() => expect(r.status["pp"]).toBe("pp chat: p1 · disconnected"));
      await r.input("send on replacement");
      expect(made).toBe(2);
      // B must refresh while A's request is still pending, not merely after A settles.
      await eventually(() => expect(r.status["pp"]).toBe("pp chat: p1 · coord streaming · 2 running"), 1_000);
      expect(secondReads).toBe(1);
      if (outcome === "success")
        finish?.({ project_id: "p1", coordinator: "idle", threads: { stalled: 9 }, open_cards: 0 });
      else fail?.(new Error("late status failure"));
      await Promise.resolve();
      await Promise.resolve();
      expect(r.status["pp"]).toBe("pp chat: p1 · coord streaming · 2 running");
      expect(secondReads).toBe(1);
    },
  );

  it("does not replace disconnected with stale after a late failure", async () => {
    const t = await threadsFixture({ active: 0, cards: 0 });
    let disconnect: (() => void) | undefined;
    let fail: ((e: Error) => void) | undefined;
    const connect = async (): Promise<OperatorClient> =>
      ({
        close: vi.fn(),
        closed: new Promise<void>((resolve) => {
          disconnect = resolve;
        }),
        call: (method: string) =>
          method === "status"
            ? new Promise((_resolve, reject) => {
                fail = reject;
              })
            : new Promise(() => undefined),
      }) as unknown as OperatorClient;
    const r = await rig({ p1: t.f }, { connect });
    await r.pp("on");
    await eventually(() => expect(fail).toBeDefined());
    disconnect?.();
    await eventually(() => expect(r.status["pp"]).toBe("pp chat: p1 · disconnected"));
    fail?.(new Error("late failure"));
    await Promise.resolve();
    await Promise.resolve();
    expect(r.status["pp"]).toBe("pp chat: p1 · disconnected");
  });

  it("keeps delivery and the shared socket alive when a real status request times out", async () => {
    const methods = coreMethods();
    let reads = 0;
    methods.set(
      "status",
      defineMethod({
        gate: "none",
        params: StatusParams,
        handle: () => {
          reads++;
          return new Promise(() => undefined);
        },
      }),
    );
    const f = await opsockFixture({ methods });
    const r = await rig({ p1: f });
    await r.pp("on");
    await eventually(() => expect(reads).toBe(1));
    await r.input("before timeout");
    f.post("reply while status hangs");
    await eventually(() => expect(r.pi.posts()).toContain("reply while status hangs"));
    await eventually(() => expect(r.status["pp"]).toBe("pp chat: p1 · stale"), 7_000);
    expect(r.clients).toHaveLength(1);
    await r.input("after timeout");
    expect(inRows(f).map((row) => (row as { text: string }).text)).toEqual(["before timeout", "after timeout"]);
    expect(r.clients).toHaveLength(1);
  });

  it("bounds status calls and backs off serially on timeouts", async () => {
    const t = await threadsFixture({ active: 0, cards: 0 });
    const calls: unknown[] = [];
    const closes: ReturnType<typeof vi.fn>[] = [];
    let disconnect: (() => void) | undefined;
    const connect = async (): Promise<OperatorClient> => {
      const close = vi.fn();
      closes.push(close);
      return {
        close,
        closed: new Promise<void>((resolve) => {
          if (closes.length === 1) disconnect = resolve;
        }),
        call: (method: string, _params: unknown, opts: unknown) => {
          if (method === "message.send") return Promise.resolve({});
          if (method !== "status") return new Promise(() => undefined);
          calls.push(opts);
          return Promise.reject(new PpError("E_TIMEOUT", "status timeout"));
        },
      } as unknown as OperatorClient;
    };
    const r = await rig({ p1: t.f }, { connect });
    vi.useFakeTimers();
    try {
      await r.pp("on");
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toEqual([{ timeoutMs: 5_000 }]);
      expect(closes[0]).not.toHaveBeenCalled();
      expect(r.status["pp"]).toBe("pp chat: p1 · stale");
      disconnect?.();
      await vi.advanceTimersByTimeAsync(0);
      await r.input("reconnect during backoff");
      await vi.advanceTimersByTimeAsync(0);
      expect(closes).toHaveLength(2);
      expect(calls).toHaveLength(1);
      const entries = r.pi.entries.length;
      await vi.advanceTimersByTimeAsync(29_999);
      expect(calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(calls).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(calls).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toHaveLength(4);
      expect(closes).toHaveLength(2);
      expect(closes[0]).not.toHaveBeenCalled();
      expect(closes[1]).not.toHaveBeenCalled();
      expect(r.pi.entries).toHaveLength(entries);
    } finally {
      r.shutdown();
      vi.useRealTimers();
    }
  });

  it("refreshes immediately on reconnect and ignores a late reply after shutdown", async () => {
    const t = await threadsFixture({ active: 0, cards: 0 });
    let disconnect: (() => void) | undefined;
    let late: ((value: unknown) => void) | undefined;
    let made = 0;
    const connect = async (): Promise<OperatorClient> => {
      const number = ++made;
      const closed = new Promise<void>((resolve) => {
        if (number === 1) disconnect = resolve;
      });
      return {
        close: vi.fn(),
        closed,
        call: (method: string) => {
          if (method !== "status") return new Promise(() => undefined);
          if (number === 1)
            return Promise.resolve({ project_id: "p1", coordinator: "idle", threads: {}, open_cards: 0 });
          return new Promise((resolve) => {
            late = resolve;
          });
        },
      } as unknown as OperatorClient;
    };
    const r = await rig({ p1: t.f }, { connect });
    await r.pp("on");
    await eventually(() => expect(r.status["pp"]).toBe("pp chat: p1 · coord idle"));
    disconnect?.();
    await eventually(() => expect(r.status["pp"]).toBe("pp chat: p1 · disconnected"));
    await eventually(() => expect(late).toBeDefined());
    r.shutdown();
    expect(r.status["pp"]).toBeUndefined();
    late?.({ project_id: "p1", coordinator: "streaming", threads: { running: 8 }, open_cards: 0 });
    await Promise.resolve();
    expect(r.status["pp"]).toBeUndefined();
  });

  it("fences an old project's status across a rebind", async () => {
    const t1 = await threadsFixture({ active: 0, cards: 0 });
    const t2 = await threadsFixture({ active: 0, cards: 0 });
    const pending = new Map<string, (value: unknown) => void>();
    const connect = async (p: { id: string }): Promise<OperatorClient> =>
      ({
        close: vi.fn(),
        closed: new Promise<void>(() => undefined),
        call: (method: string) => {
          if (method === "status") return new Promise((resolve) => pending.set(p.id, resolve));
          if (method === "message.send") return Promise.resolve({});
          return new Promise(() => undefined);
        },
      }) as unknown as OperatorClient;
    const r = await rig({ p1: t1.f, p2: t2.f }, { connect });
    await r.pp("on");
    await eventually(() => expect(pending.has("p1")).toBe(true));
    await r.pp("@p2 hello");
    await eventually(() => expect(pending.has("p2")).toBe(true));
    pending.get("p1")?.({ project_id: "p1", coordinator: "idle", threads: { stalled: 9 }, open_cards: 0 });
    await Promise.resolve();
    expect(r.status["pp"]).toBe("pp chat: p2 · connecting");
    pending.get("p2")?.({ project_id: "p2", coordinator: "streaming", threads: { running: 1 }, open_cards: 0 });
    await eventually(() => expect(r.status["pp"]).toBe("pp chat: p2 · coord streaming · 1 running"));
  });

  it("ignores a late status after mode off and does not write it into the new session", async () => {
    const t = await threadsFixture({ active: 0, cards: 0 });
    const pending: ((value: unknown) => void)[] = [];
    const connections: { close: ReturnType<typeof vi.fn> }[] = [];
    const connect = async (): Promise<OperatorClient> => {
      const c = {
        close: vi.fn(),
        closed: new Promise<void>(() => undefined),
        call: (method: string) =>
          method === "status" ? new Promise((resolve) => pending.push(resolve)) : new Promise(() => undefined),
      };
      connections.push(c);
      return c as unknown as OperatorClient;
    };
    const r = await rig({ p1: t.f }, { connect });
    await r.pp("on");
    await eventually(() => expect(pending).toHaveLength(1));
    await r.pp("off");
    expect(connections[0]?.close).toHaveBeenCalled();
    expect(r.status["pp"]).toBeUndefined();
    await r.pp("on");
    await eventually(() => expect(pending).toHaveLength(2));
    const snapshot = {
      project_id: "p1",
      coordinator: "idle",
      threads: { stalled: 9 },
      open_cards: 0,
    };
    pending[0]?.(snapshot);
    await Promise.resolve();
    expect(r.status["pp"]).toBe("pp chat: p1 · connecting");
    pending[1]?.({ ...snapshot, threads: { running: 2 } });
    await eventually(() => expect(r.status["pp"]).toBe("pp chat: p1 · coord idle · 2 running"));
  });
});

describe("operator extension: the pp chat footer (D272)", () => {
  it("--pp-chat replaces pi's footer with project, coordinator model and counts", { timeout: 25_000 }, async () => {
    const t = await threadsFixture({ active: 2, cards: 1, model: "anthropic/claude-x" });
    const r = await rig({ p1: t.f }, { chat: true });
    expect(r.ui.footers).toBe(1);
    expect(r.ui.footerText()).toBe(" pp chat: p1 · connecting");
    await eventually(() =>
      expect(r.ui.footerText()).toBe(" pp chat: p1 · 1 needs you · coord idle · 2 running · model anthropic/claude-x"),
    );
    t.st.active = 0;
    t.st.cards = 0;
    await eventually(
      () => expect(r.ui.footerText()).toBe(" pp chat: p1 · coord idle · model anthropic/claude-x"),
      18_000,
    );
  });

  it("/pp on in a normal pi leaves pi's footer alone", async () => {
    const t = await threadsFixture({ active: 1, cards: 0, model: "m/x" });
    const r = await rig({ p1: t.f });
    await r.pp("on");
    await eventually(() => expect(r.ui.footers).toBe(0));
    expect(r.ui.used.has("setFooter")).toBe(false);
  });
});

describe("operator extension: rendering (D270)", () => {
  // Tags each token so the styling the renderer asks of pi's theme is visible in the output.
  const theme = {
    fg: (c: string, t: string) => `<${c}>${t}</${c}>`,
    bg: (c: string, t: string) => `<bg:${c}>${t}</bg:${c}>`,
    bold: (t: string) => t,
    italic: (t: string) => t,
    underline: (t: string) => t,
    strikethrough: (t: string) => t,
  } as never;
  const draw = (c: { render(w: number): readonly string[] }): string => c.render(80).join("\n");
  const post = (author: string, kind: string, text: string) => ({ id: "x", author, kind, text, at: 1_700_000_000_000 });
  const noLabels = (out: string): void => {
    expect(out).not.toMatch(/\d\d:\d\d|you|coordinator:|projectd:|\[card\]|card|→/i);
  };

  it("draws the operator's line as a user message: user tokens, no label, no arrow", () => {
    const out = draw(sentComponent({ text: "hello there" }, theme));
    expect(out).toContain("userMessageText");
    expect(out).toContain("userMessageBg");
    expect(out).toContain("hello");
    noLabels(out.replace(/hello there/g, ""));
  });

  it("draws a coordinator reply as an assistant message: plain text, no label, no time", () => {
    const out = draw(postComponent(post("coordinator", "chat", "Done with it"), theme));
    expect(out).toContain("Done with it");
    expect(out).not.toContain("userMessage");
    noLabels(out.replace(/Done with it/g, ""));
  });

  it("draws projectd notices dim and unlabelled", () => {
    const out = draw(postComponent(post("projectd", "info", "While you were away: 2 threads ended"), theme));
    expect(out).toContain("<dim>");
    expect(out).toContain("While you were away");
    noLabels(out.replace(/While you were away: 2 threads ended/g, ""));
  });

  it("draws a card as a notice block that keeps the question, options and how to answer", () => {
    const text = "Pick a database\n1. sqlite\n2. postgres\nAnswer with /pp-decide 01ABC 1";
    const out = draw(postComponent(post("coordinator", "card", text), theme));
    expect(out).toContain("customMessageBg");
    for (const part of ["Pick a database", "1. sqlite", "2. postgres", "/pp-decide 01ABC 1"])
      expect(out).toContain(part);
    noLabels(out.replace(/Pick a database|\/pp-decide 01ABC/g, ""));
  });
});

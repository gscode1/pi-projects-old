// Minimal prototype of the pi-projects package for the spike (plan §2 harness sketch; 03 §2, 04 §2):
// fd-3 agent channel with the D60 handshake, role tools that forward to the supervisor, the bash override with the
// register-before-run gate (D35), the batch rule (D21), the nudge (01 §4) and compaction cancel (D14).
// Probe switches arrive in `welcome.probe`, so one package serves every probe.
import { spawn } from "node:child_process";
import net from "node:net";
import { createBashToolDefinition, type ExtensionAPI, getShellConfig, VERSION } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { encodeFrame, FrameDecoder } from "../../src/lib/frame.ts";
import { GATE } from "../../src/lib/gate.ts";

type Frame = {
  v: 1;
  id: number;
  t: "req" | "res" | "evt";
  m?: string;
  p?: Record<string, unknown>;
  ok?: boolean;
  r?: unknown;
  e?: { code: string; message: string };
};
type Limits = {
  req_timeout_ms: number;
  gate_ack_timeout_ms: number;
  bash_default_timeout_s: number;
  bash_max_timeout_s: number;
  shell_kill_grace_ms: number;
};
type ProbeOpts = { batch_rule?: boolean; nudge?: boolean; compaction_cancel?: boolean; crash_tool?: boolean };
type Welcome = {
  role: "coordinator" | "thread";
  thread_type?: "readonly" | "code";
  tool_names: string[];
  limits: Limits;
  probe?: ProbeOpts;
};

const ALLOWED_BASH_ENV = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TMPDIR",
  "TERM",
];
const WELCOME_WAIT_MS = 5000; // fixed (03 §2)

export default async function probePkg(pi: ExtensionAPI) {
  // (1) Open fd 3 and install the EOF handler first (D60, FB5).
  const sock = new net.Socket({ fd: 3, readable: true, writable: true });
  const groups = new Set<number>();
  const killGroups = () => {
    for (const pgid of groups) {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {
        // ESRCH: group already gone
      }
    }
  };
  let exiting = false;
  const onEof = () => {
    if (exiting) return;
    exiting = true;
    killGroups();
    process.exit(1);
  };
  sock.on("end", onEof);
  sock.on("close", onEof);
  sock.on("error", onEof);
  process.on("exit", killGroups);

  let nextId = 1;
  const pending = new Map<number, (f: Frame) => void>();
  let onWelcome: ((w: Welcome) => void) | undefined;
  let delivered = new Set<string>();
  const decoder = new FrameDecoder();
  sock.on("data", (chunk: Buffer) => {
    let frames: unknown[];
    try {
      frames = decoder.push(chunk);
    } catch {
      sock.destroy();
      return;
    }
    for (const raw of frames) {
      const f = raw as Frame;
      if (f.t === "res") {
        pending.get(f.id)?.(f);
        pending.delete(f.id);
      } else if (f.t === "evt" && f.m === "welcome") {
        onWelcome?.(f.p as unknown as Welcome);
      } else if (f.t === "evt" && f.m === "run_start") {
        const list = (f.p?.delivered ?? []) as { event_id: string }[];
        delivered = new Set(list.map((d) => d.event_id));
      }
    }
  });
  const send = (t: "req" | "evt", m: string, p: Record<string, unknown>): number => {
    const id = nextId++;
    sock.write(encodeFrame({ v: 1, id, t, m, p }));
    return id;
  };
  const request = (m: string, p: Record<string, unknown>, timeoutMs: number): Promise<Frame> =>
    new Promise((resolve, reject) => {
      const id = send("req", m, p);
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("E_UNAVAILABLE: supervisor did not answer"));
      }, timeoutMs);
      pending.set(id, (f) => {
        clearTimeout(timer);
        resolve(f);
      });
    });

  // (2) hello, (3) await welcome for 5 s or throw.
  const welcomeP = new Promise<Welcome>((resolve, reject) => {
    onWelcome = resolve;
    setTimeout(() => reject(new Error("pi-projects: no welcome within 5 s")), WELCOME_WAIT_MS).unref();
  });
  send("evt", "hello", { proto: "1.0", pkg_version: "0.0.0-probe", pi_version: VERSION, build: "test" });
  const welcome = await welcomeP;
  const limits = welcome.limits;
  const opts = welcome.probe ?? {};
  const terminal = new Set(
    welcome.role === "coordinator" ? ["reply", "decision_request", "no_reply_needed"] : ["report"],
  );

  // Per-run state, reset on each prompt (`input`); a nudge continuation is not a new prompt.
  let terminalAccepted = false;
  let nudged = false;
  let lastAssistant: { content: { type: string; name?: string; id?: string }[] } | undefined;
  pi.on("input", () => {
    terminalAccepted = false;
    nudged = false;
    return { action: "continue" as const };
  });
  pi.on("message_end", (ev) => {
    const msg = ev.message as { role: string; content: { type: string; name?: string; id?: string }[] };
    if (msg.role === "assistant") lastAssistant = msg;
  });

  // (4) Register the role tools named in welcome.
  const schemas: Record<string, ReturnType<typeof Type.Object>> = {
    report: Type.Object({
      kind: Type.Union([
        Type.Literal("waiting"),
        Type.Literal("done"),
        Type.Literal("failed"),
        Type.Literal("checkpoint"),
      ]),
      summary: Type.String(),
    }),
    reply: Type.Object({ text: Type.String(), event_ids: Type.Optional(Type.Array(Type.String())) }),
    no_reply_needed: Type.Object({ event_ids: Type.Array(Type.String()) }),
  };
  for (const name of welcome.tool_names) {
    if (name === "bash") continue;
    pi.registerTool({
      name,
      label: name,
      description: `pi-projects role tool ${name} (probe prototype)`,
      parameters: schemas[name] ?? Type.Object({}, { additionalProperties: true }),
      async execute(toolCallId, args) {
        const res = await request(name, { tool_call_id: toolCallId, args }, limits.req_timeout_ms);
        if (!res.ok) throw new Error(`${res.e?.code}: ${res.e?.message}`);
        const r = (res.r ?? {}) as { unacked?: string[] };
        if (Array.isArray(r.unacked)) delivered = new Set(r.unacked);
        const isTerminal = terminal.has(name);
        if (isTerminal) terminalAccepted = true;
        return {
          content: [{ type: "text" as const, text: JSON.stringify(res.r ?? {}) }],
          details: res.r,
          terminate: isTerminal,
        };
      },
    });
  }
  if (opts.crash_tool) {
    pi.registerTool({
      name: "crash",
      label: "crash",
      description: "probe only: make the pi process fail from a timer (throw, exit or abort)",
      parameters: Type.Object({
        how: Type.Union([Type.Literal("throw"), Type.Literal("exit"), Type.Literal("abort")]),
      }),
      async execute(_id, args: { how: "throw" | "exit" | "abort" }) {
        setTimeout(() => {
          if (args.how === "exit") process.exit(70);
          if (args.how === "abort") process.abort();
          throw new Error("pp probe crash");
        }, 50);
        return { content: [{ type: "text" as const, text: `crashing (${args.how})` }], details: {} };
      },
    });
  }

  if (welcome.tool_names.includes("bash")) {
    const ppBashOperations = (toolCallId: string) => ({
      exec: (
        command: string,
        cwd: string,
        o: { onData: (d: Buffer) => void; signal?: AbortSignal; timeout?: number; env?: NodeJS.ProcessEnv },
      ) =>
        new Promise<{ exitCode: number | null }>((resolve, reject) => {
          const sh = getShellConfig();
          if (sh.commandTransport === "stdin")
            return reject(new Error("pi-projects: shells that read the command from stdin are not supported"));
          if (o.signal?.aborted) return reject(new Error("aborted"));
          const child = spawn(sh.shell, [...sh.args, GATE + command], {
            cwd,
            detached: true,
            stdio: ["ignore", "pipe", "pipe", "pipe"],
            env: o.env,
          });
          const pgid = child.pid;
          if (pgid === undefined) return reject(new Error("spawn failed"));
          groups.add(pgid);
          child.stdout?.on("data", o.onData);
          child.stderr?.on("data", o.onData);
          let timedOut = false;
          let aborted = false;
          let termTimer: NodeJS.Timeout | undefined;
          const termThenKill = () => {
            try {
              process.kill(-pgid, "SIGTERM");
            } catch {
              // ESRCH: already gone
            }
            termTimer = setTimeout(() => {
              try {
                process.kill(-pgid, "SIGKILL");
              } catch {
                // ESRCH: already gone
              }
            }, limits.shell_kill_grace_ms);
          };
          const timeoutTimer = o.timeout
            ? setTimeout(() => ((timedOut = true), termThenKill()), o.timeout * 1000)
            : undefined;
          const onAbort = () => ((aborted = true), termThenKill());
          o.signal?.addEventListener("abort", onAbort, { once: true });
          // Resolve like pi's waitForChildProcess: after exit, once both pipes end or stay quiet for 100 ms.
          let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
          let ended = 0;
          let quiet: NodeJS.Timeout | undefined;
          const finish = () => {
            if (!exited) return;
            clearTimeout(quiet);
            clearTimeout(timeoutTimer);
            clearTimeout(termTimer);
            o.signal?.removeEventListener("abort", onAbort);
            send("evt", "shell_exit", { pgid, code: exited.code, signal: exited.signal });
            if (aborted) return reject(new Error("aborted"));
            if (timedOut) return reject(new Error(`timeout:${o.timeout}`));
            const n = exited.signal
              ? 128 + ({ SIGTERM: 15, SIGKILL: 9, SIGINT: 2, SIGHUP: 1 } as Record<string, number>)[exited.signal]!
              : exited.code;
            resolve({ exitCode: n });
          };
          const rearm = () => {
            if (!exited) return;
            clearTimeout(quiet);
            quiet = setTimeout(finish, 100);
          };
          child.stdout?.on("end", () => ++ended === 2 && finish());
          child.stderr?.on("end", () => ++ended === 2 && finish());
          child.stdout?.on("data", rearm);
          child.stderr?.on("data", rearm);
          child.once("exit", (code, signal) => {
            exited = { code, signal };
            if (ended === 2) finish();
            else rearm();
          });
          // Register before run (D35): the shell is blocked on the gate until the supervisor acks.
          request("shell_start", { tool_call_id: toolCallId, pgid }, limits.gate_ack_timeout_ms).then(
            (res) => {
              const gate = child.stdio[3] as net.Socket;
              if (res.ok) {
                gate.end("go\n");
              } else {
                try {
                  process.kill(-pgid, "SIGKILL");
                } catch {
                  // ESRCH: already gone
                }
                reject(new Error(`${res.e?.code}: ${res.e?.message}`));
              }
            },
            () => {
              try {
                process.kill(-pgid, "SIGKILL");
              } catch {
                // ESRCH: already gone
              }
              reject(new Error("supervisor unavailable"));
            },
          );
        }),
    });
    const base = createBashToolDefinition(process.cwd());
    pi.registerTool({
      ...base,
      name: "bash",
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        const def = createBashToolDefinition(ctx?.cwd ?? process.cwd(), {
          exposeSessionEnvironment: false,
          spawnHook: (c) => ({
            ...c,
            env: Object.fromEntries(ALLOWED_BASH_ENV.filter((k) => c.env[k] !== undefined).map((k) => [k, c.env[k]])),
          }),
          operations: ppBashOperations(toolCallId),
        });
        return def.execute(toolCallId, params, signal, onUpdate, ctx);
      },
    });
  }

  pi.on("tool_call", (event) => {
    if (event.toolName === "bash") {
      const input = event.input as { timeout?: number };
      input.timeout = Math.min(input.timeout ?? limits.bash_default_timeout_s, limits.bash_max_timeout_s);
    }
    if (!opts.batch_rule) return;
    if (terminalAccepted) {
      send("evt", "run_label", { kind: "terminal_reject", tool_call_id: event.toolCallId });
      return {
        block: true,
        reason: "E_TERMINAL_BATCH: not executed: a terminal call was already accepted",
        terminate: true,
      };
    }
    const batch = (lastAssistant?.content ?? []).filter((c) => c.type === "toolCall");
    const hasTerminal = batch.some((c) => c.name !== undefined && terminal.has(c.name));
    if (hasTerminal && !terminal.has(event.toolName)) {
      send("evt", "run_label", { kind: "terminal_reject", tool_call_id: event.toolCallId });
      return {
        block: true,
        reason: "E_TERMINAL_BATCH: not executed: the terminal call must be last and alone",
        terminate: true,
      };
    }
    return undefined;
  });

  if (opts.nudge) {
    pi.on("agent_before_settle", (event) => {
      const unfinished = welcome.role === "coordinator" ? delivered.size > 0 : !terminalAccepted;
      if (nudged || !unfinished) return undefined;
      nudged = true;
      send("evt", "run_label", { kind: "nudge_fired" });
      const text =
        welcome.role === "coordinator"
          ? `Ack the delivered events ${[...delivered].join(", ")} with reply or no_reply_needed.`
          : "End the run with report(...).";
      return {
        entries: [
          ...event.entries,
          { type: "custom_message" as const, customType: "pp-nudge", content: text, display: false },
        ],
        continue: true,
      };
    });
  }

  if (opts.compaction_cancel) {
    pi.on("session_before_compact", (event) => {
      send("evt", "compaction_blocked", { reason: event.reason });
      return { cancel: true };
    });
  }

  pi.on("session_shutdown", () => killGroups());

  // (5) ready from session_start, when getActiveTools works.
  pi.on("session_start", () => {
    send("evt", "ready", {
      active_tools: pi.getActiveTools(),
      tools: pi.getAllTools().map((t) => ({ name: t.name, source: t.sourceInfo?.path ?? null })),
    });
  });
}

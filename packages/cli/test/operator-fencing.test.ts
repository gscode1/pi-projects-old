import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { OperatorClient } from "@pp/cli/client";
import { PpError } from "@pp/protocol";
import { describe, expect, it, vi } from "vitest";
import { createOperator } from "../src/operator/extension.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function harness(connect: (p: { id: string }) => Promise<OperatorClient>) {
  const commands = new Map<string, (s: string, ctx: ExtensionContext) => Promise<void>>();
  const events = new Map<string, (event: unknown, ctx: ExtensionContext) => void>();
  const pi = {
    registerCommand: (name: string, o: { handler: (s: string, ctx: ExtensionContext) => Promise<void> }) =>
      commands.set(name, o.handler),
    registerFlag: () => undefined,
    registerEntryRenderer: () => undefined,
    getFlag: () => false,
    on: (name: string, fn: (event: unknown, ctx: ExtensionContext) => void) => events.set(name, fn),
    appendEntry: () => undefined,
  } as unknown as ExtensionAPI;
  const ctx = { cwd: "/work/p1", ui: { setStatus: () => undefined } } as unknown as ExtensionContext;
  createOperator(pi, { resolveProject: (_cwd, flag) => ({ id: flag ?? "p1" }), connect, cursorFile: () => "unused" });
  events.get("session_start")?.({}, ctx);
  return {
    pp: (s: string) => {
      const handler = commands.get("pp");
      if (handler === undefined) throw new Error("missing pp command");
      return handler(s, ctx);
    },
    stop: () => events.get("session_shutdown")?.({}, ctx),
  };
}

function fakeClient(call: (...args: never[]) => unknown) {
  const close = vi.fn();
  const client = { call, close, closed: new Promise<void>(() => undefined) } as unknown as OperatorClient;
  return { client, close };
}

describe("operator async fencing", () => {
  it("closes a stale pending connection without dispatching to it or replacing the new project", async () => {
    const old = deferred<OperatorClient>();
    const oldClient = fakeClient(vi.fn());
    const calls: string[] = [];
    const fresh = fakeClient(
      vi.fn((method: string) => {
        calls.push(method);
        return method === "message.send" ? Promise.resolve({}) : new Promise(() => undefined);
      }),
    );
    const h = harness((p) => (p.id === "p1" ? old.promise : Promise.resolve(fresh.client)));
    const first = h.pp("old");
    await h.pp("@p2 new");
    old.resolve(oldClient.client);
    await first;
    await h.pp("again");
    expect(oldClient.close).toHaveBeenCalledOnce();
    expect(oldClient.client.call).not.toHaveBeenCalled();
    expect(calls.filter((m) => m === "message.send")).toHaveLength(2);
    h.stop();
  });

  it("reuses a message id after an unavailable response", async () => {
    const ids: string[] = [];
    const make = (fail: boolean) =>
      fakeClient(
        vi.fn((method: string, params: { client_msg_id: string }) => {
          if (method !== "message.send") return new Promise(() => undefined);
          ids.push(params.client_msg_id);
          return fail ? Promise.reject(new PpError("E_UNAVAILABLE", "disconnected")) : Promise.resolve({});
        }),
      );
    const one = make(true),
      two = make(false);
    let n = 0;
    const h = harness(async () => (++n === 1 ? one.client : two.client));
    await h.pp("hello");
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
    h.stop();
  });
});

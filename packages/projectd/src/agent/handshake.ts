// projectd's half of the D60 handshake (04 §2, 03 §1.6 checks 1-2): `hello` → version check → `welcome` → `ready`.
// 01 `rpc.hello` / `rpc.ready` in `run_state=launching`. A failed check is `launch_rejected{reason}`; the caller then
// kills (03 §4.2), writes the audit row and takes 01 T4 (`int.fault_set(config)`). The start window (R0) is the
// caller's: it aborts the returned promise through `signal`. Checks 3-5 on `ready` (tool set, bash source, get_state,
// get_commands) are in launch-check.ts, whose `launchHandshake` runs both halves; this module only validates frames.

import {
  HelloPayload,
  type Payload,
  PROTOCOL_MAJOR,
  PROTOCOL_VERSION,
  ReadyPayload,
  type WelcomePayload,
} from "@pp/protocol";
import { Value } from "typebox/value";
import type { AuditEntry } from "../audit/audit.ts";
import type { AgentChannel } from "./channel.ts";
import type { LaunchCheckReason } from "./launch-check.ts";

export type LaunchRejectReason =
  /** The start window ended before `hello` (the package did not load) or before `ready`. */
  | "no_hello"
  | "no_ready"
  /** The channel closed (EOF, stream error, invalid frame) during the handshake. */
  | "channel_closed"
  /** A frame other than the next handshake frame, or an invalid payload. */
  | "protocol"
  /** 03 §1.6 check 2. */
  | "proto"
  | "pkg_version"
  | "pi_version"
  | "build"
  /** 03 §1.6 checks 3-5 (`launch-check.ts`). */
  | LaunchCheckReason;

export interface HandshakeExpect {
  /** projectd's bundled package version (`PKG_VERSION`). */
  pkgVersion: string;
  /** The pi pin (`PI_PIN`). */
  piVersion: string;
  /** projectd's own build (`BUILD`). */
  build: "release" | "test";
}

export type HandshakeResult =
  { ok: true; hello: HelloPayload; ready: ReadyPayload } | { ok: false; reason: LaunchRejectReason; detail: string };

/** `welcome` without `proto`, which projectd always sets to its own version. */
export type WelcomeBody = Omit<WelcomePayload, "proto">;

const major = (proto: string): number => Number.parseInt(proto.split(".")[0] ?? "", 10);

/** 03 §1.6 check 2 (04 §2 step 2): major, package version, pi version, build. Null when `hello` passes. */
export function checkHello(
  hello: HelloPayload,
  expect: HandshakeExpect,
): { reason: LaunchRejectReason; detail: string } | null {
  if (major(hello.proto) !== PROTOCOL_MAJOR) {
    return { reason: "proto", detail: `hello.proto ${hello.proto}, projectd speaks ${PROTOCOL_VERSION}` };
  }
  if (hello.pkg_version !== expect.pkgVersion) {
    return { reason: "pkg_version", detail: `hello.pkg_version ${hello.pkg_version}, expected ${expect.pkgVersion}` };
  }
  if (hello.pi_version !== expect.piVersion) {
    return { reason: "pi_version", detail: `hello.pi_version ${hello.pi_version}, expected ${expect.piVersion}` };
  }
  if (hello.build !== expect.build) {
    return { reason: "build", detail: `hello.build ${hello.build}, projectd is ${expect.build}` };
  }
  return null;
}

/**
 * Runs the handshake on a fresh channel. `welcome` is sent only after `hello` passes check 2 (a rejected child never
 * learns its role or limits). `log` events are allowed at any point; any other frame out of order rejects.
 */
export function runHandshake(
  channel: AgentChannel,
  expect: HandshakeExpect,
  welcome: WelcomeBody,
  opts: { signal?: AbortSignal } = {},
): Promise<HandshakeResult> {
  return new Promise((resolve) => {
    let hello: HelloPayload | undefined;
    let done = false;
    const finish = (r: HandshakeResult) => {
      if (done) return;
      done = true;
      unsubscribe();
      opts.signal?.removeEventListener("abort", onAbort);
      resolve(r);
    };
    const reject = (reason: LaunchRejectReason, detail: string) => finish({ ok: false, reason, detail });
    const onAbort = () =>
      hello === undefined
        ? reject("no_hello", "no hello within the start window")
        : reject("no_ready", "no ready within the start window");

    const onEvent = (m: string, p: Payload) => {
      if (m === "log") return;
      if (hello === undefined) {
        if (m !== "hello") return reject("protocol", `expected hello, got ${m}`);
        if (!Value.Check(HelloPayload, p)) return reject("protocol", "invalid hello payload");
        const bad = checkHello(p, expect);
        if (bad !== null) return reject(bad.reason, bad.detail);
        hello = p;
        channel
          .sendEvent("welcome", { proto: PROTOCOL_VERSION, ...welcome })
          .catch((err: unknown) => reject("channel_closed", `welcome not sent: ${String(err)}`));
        return;
      }
      if (m !== "ready") return reject("protocol", `expected ready, got ${m}`);
      if (!Value.Check(ReadyPayload, p)) return reject("protocol", "invalid ready payload");
      finish({ ok: true, hello, ready: p });
    };
    const unsubscribe = channel.onEvent(onEvent);
    void channel.closed.then((c) =>
      reject("channel_closed", `agent channel ${c.reason}${c.detail === undefined ? "" : `: ${c.detail}`}`),
    );
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** The audit row of a rejected launch (03 §1.6, 02 `audit`). */
export function launchRejectedAudit(
  runId: string,
  rejected: { reason: LaunchRejectReason; detail: string },
  runGen?: number,
): AuditEntry {
  const e: AuditEntry = {
    actor: "projectd",
    action: "launch_rejected",
    subject: runId,
    detail: { reason: rejected.reason, detail: rejected.detail },
  };
  if (runGen !== undefined) e.runGen = runGen;
  return e;
}

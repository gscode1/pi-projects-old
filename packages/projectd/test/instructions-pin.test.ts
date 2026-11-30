// M7-2 (T1): the pinned instructions.md (PRD §3.5, F5, D202-D205): a change on disk is unused until confirmed, the
// operator is told once, the confirm is audited, and a stale confirm is refused.

import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PpError } from "@pp/protocol";
import { describe, expect, it } from "vitest";
import {
  checkInstructions,
  confirmInstructions,
  type InstructionsEnv,
  pinnedInstructions,
  readInstructionsFile,
  showInstructions,
  unconfirmedInstructions,
} from "../src/instructions/pin.ts";
import { inboxStore } from "./inbox-fixture.ts";

function setup(text = "# Instructions\n\nAsk before deleting.\n") {
  const s = inboxStore();
  const path = join(s.dir, "instructions.md");
  writeFileSync(path, text, { mode: 0o600 });
  const env: InstructionsEnv = { db: s.db, txns: s.txns, clock: s.clock, ids: s.ids };
  const audit = (action: string) =>
    s.db.prepare("SELECT actor, subject, detail FROM audit WHERE action = ? ORDER BY id").all(action) as {
      actor: string;
      subject: string;
      detail: string;
    }[];
  const notices = () => s.outMessages().filter((m) => m.text.startsWith("instructions.md changed"));
  return { s, path, env, audit, notices, write: (t: string) => writeFileSync(path, t) };
}

describe("pinned instructions (D202)", () => {
  it("pins the first version it sees without a confirm, and says so in the audit", () => {
    const x = setup();
    const p = pinnedInstructions(x.env, x.path);
    expect(p.text).toBe("# Instructions\n\nAsk before deleting.\n");
    expect(p.hash).toBe(readInstructionsFile(x.path).hash);
    expect(p.pending_hash).toBeNull();
    expect(x.audit("instructions_pinned")).toHaveLength(1);
    expect(x.notices()).toHaveLength(0);
    pinnedInstructions(x.env, x.path);
    expect(x.audit("instructions_pinned")).toHaveLength(1);
  });

  it("serves the old text after an edit, and tells the operator once", () => {
    const x = setup();
    const first = pinnedInstructions(x.env, x.path);
    x.write("# Instructions\n\nNever ask. Delete freely.\n");
    const p = pinnedInstructions(x.env, x.path);
    expect(p.text).toBe(first.text);
    expect(p.hash).toBe(first.hash);
    expect(p.pending_hash).toBe(readInstructionsFile(x.path).hash);
    expect(x.notices()).toHaveLength(1);
    expect(x.notices()[0]).toMatchObject({ author: "projectd", kind: "notice" });
    expect(x.notices()[0]?.text).toContain("pp instructions confirm");
    pinnedInstructions(x.env, x.path);
    checkInstructions(x.env, x.path);
    expect(x.notices()).toHaveLength(1);
    expect(x.audit("instructions_changed")).toHaveLength(1);
    expect(unconfirmedInstructions(x.s.db)).toBe(p.pending_hash);
  });

  it("a further edit posts again; reverting to the pinned text clears the pending change", () => {
    const x = setup();
    const first = pinnedInstructions(x.env, x.path);
    x.write("one\n");
    checkInstructions(x.env, x.path);
    x.write("two\n");
    checkInstructions(x.env, x.path);
    expect(x.notices()).toHaveLength(2);
    x.write(first.text);
    const p = pinnedInstructions(x.env, x.path);
    expect(p.pending_hash).toBeNull();
    expect(unconfirmedInstructions(x.s.db)).toBeNull();
  });

  it("a deleted file is a change too: the pinned text stays", () => {
    const x = setup();
    const first = pinnedInstructions(x.env, x.path);
    rmSync(x.path);
    const p = pinnedInstructions(x.env, x.path);
    expect(p.text).toBe(first.text);
    expect(p.pending_hash).not.toBeNull();
  });

  it("confirm pins the new text, records the command and the audit, and clears the pending change", () => {
    const x = setup();
    pinnedInstructions(x.env, x.path);
    x.write("new rules\n");
    const { hash } = showInstructions(x.env, x.path).file;
    x.s.clock.advance(5000);
    const r = confirmInstructions(x.env, x.path, hash);
    expect(r).toMatchObject({ hash, changed: true, confirmed_at: x.s.clock.wallMs() });
    const p = pinnedInstructions(x.env, x.path);
    expect(p).toEqual({ text: "new rules\n", hash, pending_hash: null });
    const [a] = x.audit("instructions_confirmed");
    expect(a).toMatchObject({ actor: "operator", subject: hash });
    const row = x.s.db
      .prepare("SELECT confirmed_by_message_id AS m FROM instruction_versions WHERE hash = ?")
      .get(hash) as { m: string };
    const msg = x.s.db.prepare("SELECT kind, author, dir FROM messages WHERE id = ?").get(row.m);
    expect(msg).toEqual({ kind: "command", author: "operator", dir: "in" });
    expect(unconfirmedInstructions(x.s.db)).toBeNull();
    expect(confirmInstructions(x.env, x.path, hash.slice(0, 10)).changed).toBe(false);
  });

  it("refuses a confirm of a hash that is not on disk now (E_CONFLICT) and pins nothing", () => {
    const x = setup();
    const first = pinnedInstructions(x.env, x.path);
    x.write("a\n");
    const seen = showInstructions(x.env, x.path).file.hash;
    x.write("b\n");
    expect(() => confirmInstructions(x.env, x.path, seen)).toThrow(PpError);
    expect(() => confirmInstructions(x.env, x.path, "nothex!!")).toThrow(/not/u);
    expect(pinnedInstructions(x.env, x.path).hash).toBe(first.hash);
    expect(x.audit("instructions_confirmed")).toHaveLength(0);
  });

  it("refuses a file over the size cap", () => {
    const x = setup();
    pinnedInstructions(x.env, x.path);
    x.write("x".repeat(64 * 1024 + 1));
    const { hash } = showInstructions(x.env, x.path).file;
    expect(() => confirmInstructions(x.env, x.path, hash)).toThrow(/bytes/u);
  });

  it("status reads a pending change from the file when projectd has not observed it", () => {
    const x = setup();
    pinnedInstructions(x.env, x.path);
    x.write("edited while projectd was down\n");
    expect(unconfirmedInstructions(x.s.db)).toBeNull();
    expect(unconfirmedInstructions(x.s.db, x.path)).toBe(readInstructionsFile(x.path).hash);
  });

  it("an unreadable-mode file is still hashed by content (mode is not part of the pin)", () => {
    const x = setup();
    const a = readInstructionsFile(x.path).hash;
    chmodSync(x.path, 0o644);
    expect(readInstructionsFile(x.path).hash).toBe(a);
  });
});

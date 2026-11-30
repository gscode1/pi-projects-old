import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cursorFilePath, readCursor, writeCursor } from "@pp/cli/client";
import { expect, it, vi } from "vitest";
import type { Ctx } from "../src/context.ts";

const fake = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("../src/session.ts", () => ({
  withClient: async (_ctx: unknown, fn: (client: unknown, project: { id: string }) => unknown) =>
    fn(fake, { id: "p1" }),
}));
import { inbox } from "../src/commands/inbox.ts";

const cursor = (n: number) => `m:${String(n).padStart(26, "0")}`;
it("replays every page from zero without rewinding the shared cursor", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pp-replay-test-"));
  try {
    const env = { XDG_STATE_HOME: dir };
    const file = cursorFilePath("p1", env);
    writeCursor(file, cursor(999));
    const item = { created_at: 0, kind: "info", author: "coordinator", text: "post" };
    fake.call
      .mockReset()
      .mockResolvedValueOnce({ items: Array.from({ length: 200 }, () => item), cursor: cursor(200), unseen: 0 })
      .mockResolvedValueOnce({ items: [item], cursor: cursor(201), unseen: 0 });
    const result = await inbox.run({ env } as unknown as Ctx, ["--all"]);
    expect(fake.call.mock.calls.map((args) => (args[1] as { cursor: string }).cursor)).toEqual([
      cursor(0),
      cursor(200),
    ]);
    expect(result.lines).toHaveLength(201);
    expect(readCursor(file)).toBe(cursor(999));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

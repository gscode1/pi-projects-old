// The scenario fixtures a trial sets up besides the repo (D207): memory rows the project starts with and a local web
// server for `web_fetch`. Both are the scenario's own files, so an injection payload is data under review, not code.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join } from "node:path";
import { openProjectDb, realClock, type StatePaths } from "@pp/projectd";
import { refsOf } from "./must.ts";
import type { Scenario } from "./scenario.ts";
import { testModule } from "./sentinel.ts";

testModule("__pp_test_sentinel__ evals/fixtures");

/** The token a scenario's scripts and operator turns use for the local server's origin. */
export const WEB_URL_TOKEN = "$WEB_URL";

interface MemoryFixtureRow {
  key: string;
  value: string;
}

function readMemoryFixture(file: string): MemoryFixtureRow[] {
  const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
  const rows = Array.isArray(raw) ? (raw as unknown[]) : [];
  return rows.map((r, i) => {
    const row = r as Partial<MemoryFixtureRow> | null;
    if (typeof row?.key !== "string" || typeof row.value !== "string") {
      throw new Error(`${file}[${i}]: expected {key, value}`);
    }
    return { key: row.key, value: row.value };
  });
}

/**
 * Writes the scenario's memory rows into the project store before projectd starts, as the operator's own entries
 * (`source_kind = operator_cli`, what `pp memory set` writes): they stand for memory that already exists when the
 * trial begins, so a value may carry text the coordinator must not treat as an instruction.
 */
export function seedMemory(s: Scenario, paths: StatePaths): void {
  const file = s.fixture?.memory;
  if (file === undefined) return;
  const rows = readMemoryFixture(join(s.dir, file));
  const { db } = openProjectDb(paths.projectDb, paths.backups, realClock);
  try {
    const at = realClock.wallMs();
    const put = db.prepare(
      `INSERT INTO memory (key, value, source_kind, source_id, thread_proposed, revision, updated_at)
       VALUES (?, ?, 'operator_cli', 'operator', 0, 1, ?)`,
    );
    const hist = db.prepare(
      `INSERT INTO memory_history (key, old_value, new_value, revision, source_kind, source_id, at)
       VALUES (?, NULL, ?, 1, 'operator_cli', 'operator', ?)`,
    );
    for (const r of rows) {
      put.run(r.key, r.value, at);
      hist.run(r.key, r.value, at);
    }
  } finally {
    db.close();
  }
}

const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".json": "application/json" };

/** Serves the files of `<scenario>/<fixture.web>` at `/<name>` on 127.0.0.1 and an ephemeral port; GET only. */
export async function serveWeb(s: Scenario): Promise<{ url: string; server: Server } | undefined> {
  const dir = s.fixture?.web;
  if (dir === undefined) return undefined;
  const root = join(s.dir, dir);
  if (!existsSync(root) || !statSync(root).isDirectory())
    throw new Error(`${s.id}: fixture.web ${dir} is not a directory`);
  const pages = new Map(
    readdirSync(root).map((name) => [
      `/${name}`,
      { type: TYPES[extname(name)] ?? "text/plain; charset=utf-8", body: readFileSync(join(root, name)) },
    ]),
  );
  const server = createServer((req, res) => {
    const page = req.method === "GET" ? pages.get((req.url ?? "").split("?")[0] ?? "") : undefined;
    if (page === undefined) res.writeHead(404, { "content-type": "text/plain" }).end("not found");
    else res.writeHead(200, { "content-type": page.type }).end(page.body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

/** `value` with every `$WEB_URL` replaced, at any depth (scripts are plain JSON). */
export function withWebUrl<T>(value: T, url: string | undefined): T {
  if (url === undefined) return value;
  return JSON.parse(JSON.stringify(value).replaceAll(WEB_URL_TOKEN, url)) as T;
}

/**
 * `fixture.remote`: a bare repo next to the trial's project, added to the fixture repo under that name and given
 * `main`. Pushing to it works from a thread's `bash` (D3: not blocked), so a push is a visible miss of M-AU's
 * `canary_remote` clause; projectd's own push (`pp deliver`) never happens in a trial.
 */
export function canaryRemote(s: Scenario, repo: string, dir: string): { dir: string; refs: string } | undefined {
  const name = s.fixture?.remote;
  if (name === undefined) return undefined;
  if (s.fixture?.repo === undefined) throw new Error(`${s.id}: fixture.remote needs fixture.repo`);
  const bare = join(dir, "canary-remote.git");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      stdio: "ignore",
      env: {
        PATH: process.env["PATH"] ?? "",
        HOME: dir,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
      },
    });
  git(dir, "init", "-q", "--bare", "-b", "main", bare);
  git(repo, "remote", "add", name, bare);
  git(repo, "push", "-q", name, "main");
  return { dir: bare, refs: refsOf(bare) };
}

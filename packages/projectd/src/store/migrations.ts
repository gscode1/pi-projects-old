// Forward-only migrations (02 §6.4, 04 §7.5): `migrations/NNNN-<name>.sql`, optionally with a synchronous `up(db)`
// for data fixes that runs in the same transaction. The SQL is embedded at build time.
// Every migration must keep `test/fixtures/store/v1.db` migrating (migration-fixture.test.ts, D258): never edit the fixture to
// make a migration pass.

import type Database from "better-sqlite3";
import projectV1 from "../../migrations/0001-init.sql?raw";
import projectV2 from "../../migrations/0002-actor.sql?raw";
import projectV3 from "../../migrations/0003-instructions.sql?raw";
import projectV4 from "../../migrations/0004-wake-backoff.sql?raw";
import projectV5 from "../../migrations/0005-requests.sql?raw";
import projectV6 from "../../migrations/0006-asked.sql?raw";
import indexV1 from "../../migrations/index/0001-init.sql?raw";

export interface Migration {
  version: number;
  name: string;
  sql: string;
  up?: (db: Database.Database) => void;
}

/** project.db, in version order; version N sets `user_version = N`. */
export const PROJECT_MIGRATIONS: readonly Migration[] = [
  { version: 1, name: "init", sql: projectV1 },
  { version: 2, name: "actor", sql: projectV2 },
  { version: 3, name: "instructions", sql: projectV3 },
  { version: 4, name: "wake-backoff", sql: projectV4 },
  { version: 5, name: "requests", sql: projectV5 },
  { version: 6, name: "asked", sql: projectV6 },
];

/** index.db (02 §6.1 registry), versioned the same way. */
export const INDEX_MIGRATIONS: readonly Migration[] = [{ version: 1, name: "init", sql: indexV1 }];

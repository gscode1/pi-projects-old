// `config.get`, `config.set` and `config.reload` (04 §3, §6; D196). `set` writes the revisioned `settings` row (02 §7)
// and audits it; the value is validated by building the whole effective config with it, so cross-field rules hold. A
// config that does not validate leaves the old one in place (`E_CONFIG`).

import {
  CONFIG_KEYS,
  type ConfigEntry,
  ConfigGetParams,
  type ConfigGetResult,
  ConfigReloadParams,
  type ConfigReloadResult,
  ConfigSetParams,
  type ConfigSetResult,
  PpError,
  type Reload,
  REMOVED_KEYS,
} from "@pp/protocol";
import { writeAudit } from "../audit/audit.ts";
import { ConfigError, type EffectiveConfig } from "../config/load.ts";
import { defineMethod, type MethodTable } from "../opsock/methods.ts";
import type { Db } from "../store/db.ts";
import { type EnvSource, envOf, type OperatorVerbEnv } from "./env.ts";

const ORDER: Record<Reload, number> = { live: 0, spawn: 1, restart: 2 };
const strictest = (a: Reload, b: Reload): Reload => (ORDER[b] > ORDER[a] ? b : a);

interface SettingRow {
  key: string;
  value: string;
  revision: number;
}

const settingRows = (db: Db): SettingRow[] =>
  db.prepare("SELECT key, value, revision FROM settings").all() as SettingRow[];

/** `ConfigError` → `E_CONFIG` naming every issue; other errors pass. */
function build(env: OperatorVerbEnv, settings: { key: string; value: string }[]): EffectiveConfig {
  try {
    return env.buildConfig(settings);
  } catch (e) {
    if (e instanceof ConfigError) throw new PpError("E_CONFIG", e.message, { issues: [...e.issues] });
    throw e;
  }
}

export function configGet(db: Db, config: EffectiveConfig, p: ConfigGetParams): ConfigGetResult {
  const revisions = new Map(settingRows(db).map((r) => [r.key, r.revision]));
  const keys = p.key === undefined ? Object.keys(CONFIG_KEYS).sort() : [p.key];
  const entries: ConfigEntry[] = keys.map((key) => {
    const def = CONFIG_KEYS[key];
    if (def === undefined) throw new PpError("E_NOT_FOUND", `unknown config key ${key}`);
    const value = p.defaults === true ? def.default : config.get(key);
    return {
      key,
      value: value ?? null,
      source: p.defaults === true ? "default" : (config.sourceOf(key) ?? "unset"),
      reload: def.reload,
      revision: revisions.get(key) ?? 0,
    };
  });
  return { entries };
}

export function addConfigMethods(table: MethodTable, source: EnvSource): MethodTable {
  table.set(
    "config.get",
    defineMethod({
      gate: "none",
      params: ConfigGetParams,
      handle: (ctx, p) => {
        const env = envOf(source);
        return configGet(ctx.deps.db, env.config, p);
      },
    }),
  );

  table.set(
    "config.set",
    defineMethod({
      gate: "ancestry",
      params: ConfigSetParams,
      handle: (_ctx, p): ConfigSetResult => {
        const env = envOf(source);
        const def = CONFIG_KEYS[p.key];
        const removed = REMOVED_KEYS[p.key];
        if (removed !== undefined) {
          throw new PpError("E_CONFIG", `${p.key} was removed (${removed.decision}): ${removed.why}`);
        }
        if (def === undefined) {
          // The loader's did-you-mean is the useful message.
          build(env, [{ key: p.key, value: JSON.stringify(p.value) }]);
          throw new PpError("E_CONFIG", `unknown config key ${p.key}`);
        }
        let next: EffectiveConfig | undefined;
        const revision = env.txns.tx("tool_call", (db) => {
          const rows = settingRows(db);
          const cur = rows.find((r) => r.key === p.key);
          if ((cur?.revision ?? 0) !== p.expected_revision) {
            throw new PpError(
              "E_STALE_REVISION",
              `${p.key} is at revision ${cur?.revision ?? 0}, not ${p.expected_revision}`,
              {
                revision: cur?.revision ?? 0,
              },
            );
          }
          const value = JSON.stringify(p.value);
          const settings = [...rows.filter((r) => r.key !== p.key), { key: p.key, value }];
          next = build(env, settings);
          const rev = (cur?.revision ?? 0) + 1;
          db.prepare(
            `INSERT INTO settings (key, value, revision, updated_at, updated_by) VALUES (?, ?, ?, ?, 'operator')
             ON CONFLICT (key) DO UPDATE SET value = excluded.value, revision = excluded.revision,
               updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
          ).run(p.key, value, rev, env.clock.wallMs());
          writeAudit(db, env.clock, {
            actor: "operator",
            origin: "operator",
            action: "config_set",
            subject: p.key,
            detail: { revision: rev, value: p.value, reload: def.reload },
          });
          return rev;
        });
        if (next !== undefined) env.config.replaceWith(next);
        return { key: p.key, revision, reload: def.reload };
      },
    }),
  );

  table.set(
    "config.reload",
    defineMethod({
      gate: "ancestry",
      params: ConfigReloadParams,
      handle: (ctx): ConfigReloadResult => {
        const env = envOf(source);
        const next = build(env, settingRows(ctx.deps.db));
        const before = env.config.toJSON();
        const after = next.toJSON();
        const changed = Object.keys({ ...before, ...after })
          .filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]))
          .sort();
        env.config.replaceWith(next);
        const reload = changed.reduce<Reload>((acc, k) => strictest(acc, CONFIG_KEYS[k]?.reload ?? "live"), "live");
        if (changed.length > 0) {
          env.txns.tx("tool_call", (db) =>
            writeAudit(db, env.clock, {
              actor: "operator",
              origin: "operator",
              action: "config_reload",
              detail: { changed, reload },
            }),
          );
        }
        return { changed, reload };
      },
    }),
  );
  return table;
}

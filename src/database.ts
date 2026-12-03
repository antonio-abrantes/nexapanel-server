import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const databaseName = 'nexapanel.sqlite';
export const keyName = 'secrets.key';

const migrations = [
  {
    version: 1,
    sql: 
      "CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, password TEXT NOT NULL, created_at INTEGER NOT NULL);" +
      "CREATE TABLE sessions (hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), csrf TEXT NOT NULL, expires_at INTEGER NOT NULL);" +
      "CREATE INDEX sessions_expiry ON sessions(expires_at);" +
      "CREATE TABLE devices (id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('panel','agent')), device_id TEXT NOT NULL, name TEXT NOT NULL, credential_hash TEXT UNIQUE, revoked_at INTEGER, capabilities TEXT, limits_json TEXT, app_version TEXT, last_seen INTEGER, created_at INTEGER NOT NULL, UNIQUE(kind,device_id));" +
      "CREATE TABLE pairings (id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('panel','agent')), device_id TEXT NOT NULL, name TEXT NOT NULL, secret_hash TEXT NOT NULL, idem TEXT NOT NULL, code TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected','expired','revoked','consumed')), UNIQUE(kind,device_id,idem));" +
      "CREATE UNIQUE INDEX pairings_code_active ON pairings(code) WHERE status IN ('pending','approved');" +
      "CREATE INDEX pairings_expiry ON pairings(expires_at);" +
      "CREATE TABLE profiles (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);" +
      "CREATE TABLE profile_drafts (profile_id TEXT PRIMARY KEY REFERENCES profiles(id), edit_version INTEGER NOT NULL, draft TEXT NOT NULL, updated_at INTEGER NOT NULL);" +
      "CREATE TABLE revisions (profile_id TEXT NOT NULL REFERENCES profiles(id), revision INTEGER NOT NULL, hash TEXT NOT NULL, bytes BLOB NOT NULL, action_versions TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, PRIMARY KEY(profile_id, revision));" +
      "CREATE TABLE assignments (panel_id TEXT PRIMARY KEY REFERENCES devices(id), profile_id TEXT NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY(profile_id,revision) REFERENCES revisions(profile_id,revision));" +
      "CREATE TABLE applied_snapshots (panel_id TEXT PRIMARY KEY REFERENCES devices(id), profile_id TEXT NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY(profile_id,revision) REFERENCES revisions(profile_id,revision));" +
      "CREATE TABLE secrets (id TEXT PRIMARY KEY, encrypted BLOB NOT NULL, created_at INTEGER NOT NULL);",
  },
  {
    version: 2,
    sql: "CREATE TABLE clock_settings (id INTEGER PRIMARY KEY CHECK(id = 1), label TEXT NOT NULL, " +
      "latitude REAL NOT NULL, longitude REAL NOT NULL, timezone TEXT NOT NULL);",
  },
  {
    version: 3,
    sql: "CREATE TABLE snapshot_rejections (panel_id TEXT PRIMARY KEY REFERENCES devices(id), snapshot_hash TEXT NOT NULL, code TEXT NOT NULL);",
  },
  {
    version: 4,
    sql: "CREATE TABLE deleted_revisions (profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE, revision INTEGER NOT NULL, page_ids TEXT NOT NULL, PRIMARY KEY(profile_id, revision));",
  },
  {
    version: 5,
    sql: "CREATE TABLE sources (id TEXT PRIMARY KEY, config TEXT NOT NULL, credentials BLOB NOT NULL, version INTEGER NOT NULL);",
  },
  {
    version: 6,
    sql: "CREATE TABLE actions (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, version INTEGER NOT NULL, enabled INTEGER NOT NULL, confirmation INTEGER NOT NULL, allowed_panels TEXT NOT NULL, timeout_ms INTEGER NOT NULL, encrypted BLOB NOT NULL);" +
      "CREATE TABLE action_executions (panel_id TEXT NOT NULL, request_id TEXT NOT NULL, session_id TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, execution_state TEXT NOT NULL, feedback_state TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(panel_id,request_id));" +
      "CREATE INDEX action_execution_created ON action_executions(created_at);",
  },
  {
    version: 7,
    sql: "ALTER TABLE actions ADD COLUMN mode TEXT NOT NULL DEFAULT 'trigger';" +
      "CREATE TABLE action_states (action_id TEXT PRIMARY KEY REFERENCES actions(id), version INTEGER NOT NULL, " +
      "value TEXT NOT NULL CHECK(value IN ('on','off')), observed_at INTEGER NOT NULL);",
  },
  {
    version: 8,
    sql: "CREATE INDEX action_execution_by_action ON action_executions(json_extract(result,'$.actionId'),created_at DESC,panel_id,request_id);",
  },
  {
    version: 9,
    sql: "ALTER TABLE action_executions ADD COLUMN action_name TEXT;",
  },
  {
    version: 10,
    sql: "CREATE TABLE agent_permissions (computer_id TEXT PRIMARY KEY REFERENCES devices(id), metrics_enabled INTEGER NOT NULL);" +
      "CREATE TABLE agent_panel_permissions (computer_id TEXT NOT NULL REFERENCES agent_permissions(computer_id) ON DELETE CASCADE, " +
      "panel_id TEXT NOT NULL REFERENCES devices(id), PRIMARY KEY(computer_id,panel_id));",
  },
  {
    version: 11,
    sql: "CREATE TABLE panel_computers (panel_id TEXT PRIMARY KEY REFERENCES devices(id), " +
      "computer_id TEXT REFERENCES devices(id));",
  },
  {
    version: 12,
    sql: "CREATE TABLE agent_command_permissions (computer_id TEXT NOT NULL REFERENCES devices(id), " +
      "panel_id TEXT NOT NULL REFERENCES devices(id), command TEXT NOT NULL, PRIMARY KEY(computer_id,panel_id,command));",
  },
  {
    version: 13,
    sql: "ALTER TABLE actions ADD COLUMN show_in_automations INTEGER NOT NULL DEFAULT 0 CHECK(show_in_automations IN (0,1));",
  },
  {
    version: 14,
    sql: "CREATE TABLE panel_appearance (panel_id TEXT PRIMARY KEY REFERENCES devices(id), supported TEXT NOT NULL, " +
      "theme_id TEXT, revision INTEGER NOT NULL DEFAULT 1, active_theme_id TEXT, status TEXT NOT NULL DEFAULT 'pending');",
  },
];

export function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function openDatabase(directory: string, setupToken: string | undefined) {
  const file = join(directory, databaseName);
  const keyPath = join(directory, keyName);
  const existing = existsSync(file);
  if (existing !== existsSync(keyPath)) {
    throw new Error('Banco e chave persistente devem estar juntos. Confira o diretório ou restaure o backup.');
  }
  if (!existing) {
    if (!setupToken) throw new Error('Defina NEXAPANEL_SETUP_TOKEN antes de iniciar um banco novo.');
    mkdirSync(directory, { recursive: true });
    writeFileSync(keyPath, randomBytes(32), { flag: 'wx', mode: 0o600 });
  }
  const key = readFileSync(keyPath);
  if (key.length !== 32) throw new Error('A chave persistente precisa ter 32 bytes.');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
    db.exec('CREATE TABLE IF NOT EXISTS migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)');
    const rows = db.prepare('SELECT version FROM migrations ORDER BY version').all();
    if (rows.some((row, index) => row.version !== migrations[index]?.version)) throw new Error('Versão de banco incompatível.');
    for (const migration of migrations.slice(rows.length)) {
      transaction(db, () => {
        db.exec(migration.sql);
        db.prepare('INSERT INTO migrations VALUES (?, ?)').run(migration.version, Date.now());
      });
    }
    if (!setupToken && !db.prepare('SELECT 1 FROM users LIMIT 1').get()) {
      throw new Error('Defina NEXAPANEL_SETUP_TOKEN para criar o primeiro administrador.');
    }
    return { db, key, file };
  } catch (error) {
    db.close();
    throw error;
  }
}

export function sealSecret(key: Buffer, id: string, value: Buffer) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(id));
  return Buffer.concat([nonce, cipher.update(value), cipher.final(), cipher.getAuthTag()]);
}

export function openSecret(key: Buffer, id: string, encrypted: Buffer) {
  if (encrypted.length < 28) throw new Error('Registro de segredo inválido.');
  const decipher = createDecipheriv('aes-256-gcm', key, encrypted.subarray(0, 12));
  decipher.setAAD(Buffer.from(id));
  decipher.setAuthTag(encrypted.subarray(-16));
  return Buffer.concat([decipher.update(encrypted.subarray(12, -16)), decipher.final()]);
}

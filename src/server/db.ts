import fs from 'fs';
import path from 'path';
import { Pool } from 'pg';
import { DatabaseSync } from 'node:sqlite';
import { initPersistentFallbackSecrets } from './crypto.ts';

export type DbDriverMode = 'postgresql' | 'sqlite_local_dev';

interface DbState {
  mode: DbDriverMode;
  pgPool: Pool | null;
  sqlite: DatabaseSync | null;
  lastError: string | null;
  initialized: boolean;
}

const state: DbState = {
  mode: 'sqlite_local_dev',
  pgPool: null,
  sqlite: null,
  lastError: null,
  initialized: false,
};

const SQLITE_SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'developer' CHECK (role IN ('super_admin', 'developer', 'viewer')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  email_verified INTEGER NOT NULL DEFAULT 0,
  verification_token TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  ip_address TEXT,
  user_agent TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_token_hash ON sessions(token_hash);

CREATE TABLE IF NOT EXISTS github_connections (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  github_user_id TEXT NOT NULL,
  github_username TEXT NOT NULL,
  avatar_url TEXT,
  access_token_encrypted TEXT NOT NULL,
  scopes TEXT,
  connected_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT 'github',
  return_to TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_oauth_states_expires_at ON oauth_states(expires_at);

CREATE TABLE IF NOT EXISTS github_installations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  installation_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  account_login TEXT NOT NULL,
  account_type TEXT NOT NULL DEFAULT 'User',
  account_avatar_url TEXT,
  repository_selection TEXT NOT NULL DEFAULT 'selected',
  permissions_json TEXT DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'active',
  suspended_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (user_id, installation_id)
);

CREATE INDEX IF NOT EXISTS idx_github_installations_user_id ON github_installations(user_id);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  delivery_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  repo_full_name TEXT,
  received_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  description TEXT DEFAULT '',
  environment TEXT NOT NULL DEFAULT 'production',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_projects_user_id ON projects(user_id);

CREATE TABLE IF NOT EXISTS services (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  runtime_type TEXT NOT NULL CHECK (runtime_type IN ('nodejs', 'react', 'nextjs', 'python', 'static', 'dockerfile')),
  source_type TEXT NOT NULL DEFAULT 'git',
  zip_upload_id TEXT,
  root_directory TEXT DEFAULT '',
  detected_framework TEXT DEFAULT '',
  repo_url TEXT DEFAULT '',
  repo_full_name TEXT DEFAULT '',
  branch TEXT NOT NULL DEFAULT 'main',
  auto_deploy INTEGER NOT NULL DEFAULT 0,
  dockerfile_path TEXT DEFAULT 'Dockerfile',
  build_command TEXT DEFAULT '',
  start_command TEXT DEFAULT '',
  port INTEGER NOT NULL DEFAULT 3000,
  host_port INTEGER,
  container_id TEXT,
  container_name TEXT,
  service_url TEXT,
  status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'queued', 'building', 'running', 'stopped', 'failed')),
  last_error TEXT,
  cpu_limit TEXT NOT NULL DEFAULT '0.5',
  memory_limit_mb INTEGER NOT NULL DEFAULT 512,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_services_project_id ON services(project_id);

CREATE TABLE IF NOT EXISTS zip_uploads (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  original_filename TEXT NOT NULL,
  archive_size_bytes INTEGER NOT NULL DEFAULT 0,
  archive_sha256 TEXT NOT NULL,
  storage_zip_path TEXT NOT NULL,
  extracted_dir TEXT NOT NULL,
  root_subdir TEXT DEFAULT '',
  file_count INTEGER NOT NULL DEFAULT 0,
  uncompressed_size_bytes INTEGER NOT NULL DEFAULT 0,
  detected_framework TEXT DEFAULT '',
  detected_runtime TEXT DEFAULT 'nodejs',
  detected_files_json TEXT DEFAULT '[]',
  suggested_build_command TEXT DEFAULT '',
  suggested_start_command TEXT DEFAULT '',
  suggested_port INTEGER NOT NULL DEFAULT 3000,
  storage_mode TEXT NOT NULL DEFAULT 'local_chunked',
  s3_bucket TEXT,
  s3_key TEXT,
  status TEXT NOT NULL DEFAULT 'extracted',
  error_message TEXT,
  service_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_zip_uploads_user_id ON zip_uploads(user_id);

CREATE TABLE IF NOT EXISTS upload_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  original_filename TEXT NOT NULL,
  total_size_bytes INTEGER NOT NULL,
  chunk_size_bytes INTEGER NOT NULL,
  total_parts INTEGER NOT NULL,
  storage_mode TEXT NOT NULL CHECK (storage_mode IN ('s3_multipart', 'local_chunked')),
  s3_bucket TEXT,
  s3_key TEXT,
  s3_upload_id TEXT,
  staging_dir TEXT,
  archive_sha256_expected TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'assembling', 'completed', 'aborted', 'expired', 'failed')),
  zip_upload_id TEXT,
  error_message TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_upload_sessions_user_status ON upload_sessions(user_id, status);
CREATE INDEX IF NOT EXISTS idx_upload_sessions_expires_at ON upload_sessions(expires_at);

CREATE TABLE IF NOT EXISTS upload_session_parts (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES upload_sessions(id) ON DELETE CASCADE,
  part_number INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL,
  etag TEXT NOT NULL,
  sha256 TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (session_id, part_number)
);

CREATE INDEX IF NOT EXISTS idx_upload_session_parts_session ON upload_session_parts(session_id);

CREATE TABLE IF NOT EXISTS deployments (
  id TEXT PRIMARY KEY,
  service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  trigger_type TEXT NOT NULL DEFAULT 'manual',
  source_type TEXT NOT NULL DEFAULT 'git',
  source_label TEXT DEFAULT '',
  build_status TEXT NOT NULL DEFAULT 'pending',
  commit_sha TEXT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'building', 'running', 'failed', 'stopped')),
  container_id TEXT,
  service_url TEXT,
  build_logs TEXT DEFAULT '',
  error_message TEXT,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_deployments_service_id ON deployments(service_id);
CREATE INDEX IF NOT EXISTS idx_deployments_status ON deployments(status);

CREATE TABLE IF NOT EXISTS env_vars (
  id TEXT PRIMARY KEY,
  service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value_encrypted TEXT NOT NULL,
  is_secret INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (service_id, key)
);

CREATE TABLE IF NOT EXISTS managed_databases (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  engine TEXT NOT NULL DEFAULT 'postgresql',
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  db_name TEXT NOT NULL,
  db_user TEXT NOT NULL,
  password_encrypted TEXT NOT NULL,
  container_id TEXT,
  container_name TEXT,
  status TEXT NOT NULL DEFAULT 'provisioning' CHECK (status IN ('provisioning', 'running', 'stopped', 'error', 'unavailable')),
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS database_backups (
  id TEXT PRIMARY KEY,
  database_id TEXT NOT NULL REFERENCES managed_databases(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('pending', 'completed', 'failed')),
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS domains (
  id TEXT PRIMARY KEY,
  service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  domain_name TEXT NOT NULL UNIQUE,
  dns_verified INTEGER NOT NULL DEFAULT 0,
  verification_token TEXT NOT NULL,
  ssl_status TEXT NOT NULL DEFAULT 'pending' CHECK (ssl_status IN ('pending', 'active', 'failed', 'unsupported')),
  ssl_provider TEXT DEFAULT 'letsencrypt',
  last_checked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  user_email TEXT NOT NULL,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT,
  details_json TEXT DEFAULT '{}',
  ip_address TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at);

CREATE TABLE IF NOT EXISTS platform_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS worker_heartbeats (
  worker_id TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  pid INTEGER NOT NULL,
  hostname TEXT NOT NULL,
  docker_available INTEGER NOT NULL DEFAULT 0,
  redis_connected INTEGER NOT NULL DEFAULT 0,
  last_seen_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS ai_messages (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  service_id TEXT,
  project_id TEXT,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  actions_json TEXT DEFAULT '[]',
  model TEXT DEFAULT 'gemini-4-hydrogen',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_ai_messages_user_service ON ai_messages(user_id, service_id, created_at);
`;

const DEFAULT_SETTINGS: Array<[string, string]> = [
  ['max_projects_per_user', '10'],
  ['max_services_per_project', '15'],
  ['default_cpu_limit', '0.5'],
  ['default_memory_mb', '512'],
  ['registration_enabled', 'true'],
  ['maintenance_mode', 'false'],
];

function hasPgConfig(): boolean {
  return Boolean(
    process.env.DATABASE_URL?.trim() ||
      (process.env.PGHOST?.trim() && process.env.PGDATABASE?.trim())
  );
}

export async function initDatabase(): Promise<DbState> {
  if (state.initialized) return state;

  if (hasPgConfig()) {
    try {
      const pool = process.env.DATABASE_URL
        ? new Pool({
            connectionString: process.env.DATABASE_URL,
            connectionTimeoutMillis: 4000,
          })
        : new Pool({
            host: process.env.PGHOST,
            port: Number(process.env.PGPORT || 5432),
            user: process.env.PGUSER || 'waqas_cloud',
            password: process.env.PGPASSWORD || '',
            database: process.env.PGDATABASE,
            connectionTimeoutMillis: 4000,
          });

      await pool.query('SELECT 1');
      const migrationPath = path.resolve(process.cwd(), 'migrations/001_initial_schema.sql');
      if (fs.existsSync(migrationPath)) {
        const sql = fs.readFileSync(migrationPath, 'utf8');
        await pool.query(sql);
      }

      // Idempotent column extensions for existing PostgreSQL databases
      await pool.query(`
        ALTER TABLE services ADD COLUMN IF NOT EXISTS source_type TEXT NOT NULL DEFAULT 'git';
        ALTER TABLE services ADD COLUMN IF NOT EXISTS zip_upload_id TEXT;
        ALTER TABLE services ADD COLUMN IF NOT EXISTS root_directory TEXT DEFAULT '';
        ALTER TABLE services ADD COLUMN IF NOT EXISTS detected_framework TEXT DEFAULT '';
        ALTER TABLE deployments ADD COLUMN IF NOT EXISTS source_type TEXT NOT NULL DEFAULT 'git';
        ALTER TABLE deployments ADD COLUMN IF NOT EXISTS source_label TEXT DEFAULT '';
        ALTER TABLE deployments ADD COLUMN IF NOT EXISTS build_status TEXT NOT NULL DEFAULT 'pending';
        ALTER TABLE zip_uploads ADD COLUMN IF NOT EXISTS storage_mode TEXT NOT NULL DEFAULT 'local_chunked';
        ALTER TABLE zip_uploads ADD COLUMN IF NOT EXISTS s3_bucket TEXT;
        ALTER TABLE zip_uploads ADD COLUMN IF NOT EXISTS s3_key TEXT;
      `);

      for (const [key, value] of DEFAULT_SETTINGS) {
        await pool.query(
          'INSERT INTO platform_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
          [key, value]
        );
      }

      state.pgPool = pool;
      state.mode = 'postgresql';
      state.lastError = null;
      await initPersistentFallbackSecrets(async (key, generator) => {
        const candidate = generator();
        await pool.query(
          'INSERT INTO platform_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
          [key, candidate]
        );
        const row = await pool.query<{ value: string }>(
          'SELECT value FROM platform_settings WHERE key = $1',
          [key]
        );
        return row.rows[0]?.value || candidate;
      });
      state.initialized = true;
      return state;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      state.lastError = `PostgreSQL configured but unreachable (${msg}). Running Local Development Mode SQLite control-plane.`;
    }
  } else {
    state.lastError =
      'PostgreSQL environment variables (PGHOST/PGDATABASE or DATABASE_URL) are not configured. Running Local Development Mode SQLite control-plane.';
  }

  // Fallback to local SQLite file for Local Development Mode
  const dataDir = path.resolve(process.cwd(), 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'waqas-cloud.sqlite');
  const sqlite = new DatabaseSync(dbPath);
  sqlite.exec('PRAGMA busy_timeout = 5000;');
  sqlite.exec(SQLITE_SCHEMA_SQL);

  // Idempotent column extensions for existing SQLite databases
  const ensureSqliteColumn = (table: string, col: string, defSql: string) => {
    const cols = sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === col)) {
      sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${defSql}`);
    }
  };
  ensureSqliteColumn('services', 'source_type', "TEXT NOT NULL DEFAULT 'git'");
  ensureSqliteColumn('services', 'zip_upload_id', 'TEXT');
  ensureSqliteColumn('services', 'root_directory', "TEXT DEFAULT ''");
  ensureSqliteColumn('services', 'detected_framework', "TEXT DEFAULT ''");
  ensureSqliteColumn('deployments', 'source_type', "TEXT NOT NULL DEFAULT 'git'");
  ensureSqliteColumn('deployments', 'source_label', "TEXT DEFAULT ''");
  ensureSqliteColumn('deployments', 'build_status', "TEXT NOT NULL DEFAULT 'pending'");
  ensureSqliteColumn('zip_uploads', 'storage_mode', "TEXT NOT NULL DEFAULT 'local_chunked'");
  ensureSqliteColumn('zip_uploads', 's3_bucket', 'TEXT');
  ensureSqliteColumn('zip_uploads', 's3_key', 'TEXT');

  const insertSetting = sqlite.prepare(
    'INSERT OR IGNORE INTO platform_settings (key, value) VALUES (?, ?)'
  );
  for (const [key, value] of DEFAULT_SETTINGS) {
    insertSetting.run(key, value);
  }

  state.sqlite = sqlite;
  state.mode = 'sqlite_local_dev';
  await initPersistentFallbackSecrets(async (key, generator) => {
    const candidate = generator();
    sqlite.prepare('INSERT OR IGNORE INTO platform_settings (key, value) VALUES (?, ?)').run(key, candidate);
    const row = sqlite
      .prepare('SELECT value FROM platform_settings WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row?.value || candidate;
  });
  state.initialized = true;
  return state;
}

function adaptSqlForSqlite(sql: string, params: unknown[]): { sql: string; params: unknown[] } {
  // Replace $1, $2 ... placeholders with ? in order of occurrence (supporting repeated refs)
  const orderedParams: unknown[] = [];
  const replaced = sql.replace(/\$(\d+)/g, (_, idxStr) => {
    const idx = Number(idxStr) - 1;
    const val = params[idx];
    if (typeof val === 'boolean') {
      orderedParams.push(val ? 1 : 0);
    } else if (val === undefined) {
      orderedParams.push(null);
    } else {
      orderedParams.push(val);
    }
    return '?';
  });

  // Normalize Postgres NOW() / ILIKE for SQLite
  const normalized = replaced
    .replace(/\bNOW\(\)/gi, "datetime('now')")
    .replace(/\bILIKE\b/gi, 'LIKE');

  return { sql: normalized, params: orderedParams };
}

export async function dbQuery<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = []
): Promise<T[]> {
  const s = await initDatabase();
  if (s.mode === 'postgresql' && s.pgPool) {
    const result = await s.pgPool.query(sql, params);
    return result.rows as T[];
  }
  if (!s.sqlite) throw new Error('Database not initialized');
  const adapted = adaptSqlForSqlite(sql, params);
  const stmt = s.sqlite.prepare(adapted.sql);
  return stmt.all(...(adapted.params as any[])) as T[];
}

export async function dbQueryOne<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = []
): Promise<T | null> {
  const rows = await dbQuery<T>(sql, params);
  return rows[0] ?? null;
}

export async function dbExecute(sql: string, params: unknown[] = []): Promise<void> {
  const s = await initDatabase();
  if (s.mode === 'postgresql' && s.pgPool) {
    await s.pgPool.query(sql, params);
    return;
  }
  if (!s.sqlite) throw new Error('Database not initialized');
  const adapted = adaptSqlForSqlite(sql, params);
  const stmt = s.sqlite.prepare(adapted.sql);
  stmt.run(...(adapted.params as any[]));
}

export function getDatabaseStatus(): { mode: DbDriverMode; note: string | null } {
  return {
    mode: state.mode,
    note: state.lastError,
  };
}

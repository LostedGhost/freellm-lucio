/**
 * Durable persistence of the local SQLite database in a remote PostgreSQL
 * (Neon) instance, for hosts with an ephemeral filesystem (Render free tier,
 * Heroku-like dynos, …) where `server/data/freeapi.db` is wiped on every
 * restart / redeploy.
 *
 * Design: SQLite stays the runtime engine (the whole codebase uses the
 * synchronous Db API). PostgreSQL only stores a gzip'd snapshot of the
 * database:
 *   - boot     → `restoreSnapshotFromPostgres()` writes the latest snapshot to
 *                the local DB path BEFORE `initDb()` opens it (and migrates it);
 *   - runtime  → `startPostgresSync()` uploads a new snapshot whenever the DB
 *                changed (periodic check + debounced trigger after dashboard
 *                writes);
 *   - shutdown → `flushSnapshotToPostgres()` is awaited by the graceful
 *                shutdown (lib/graceful-shutdown.ts) before the DB is closed.
 *
 * Complements lib/db-backup.ts (file / HTTP / Hugging Face targets), which has
 * no PostgreSQL target.
 *
 * Volatile, high-churn tables (rate-limit windows, raw quota observations,
 * request log by default) are emptied in the snapshot copy to keep it small;
 * configure with PERSIST_EXCLUDE_TABLES.
 *
 * Enabled only when DATABASE_URL is set; otherwise every function is a no-op.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { createRequire } from 'node:module';
import pg from 'pg';
import { getDb } from './index.js';
import type { Db } from './types.js';

// Loaded lazily, like db/index.ts does: the Android/Termux build runs on
// node:sqlite without better-sqlite3, and never enables this module anyway.
const runtimeRequire = createRequire(import.meta.url);
type RawSqlite = Db & { serialize(): Buffer; close(): void };
type SqliteCtor = new (source: Buffer) => RawSqlite;

export const SNAPSHOT_TABLE = 'freellm_sqlite_snapshots';
export const SNAPSHOT_TABLE_DDL = `
  CREATE TABLE IF NOT EXISTS ${SNAPSHOT_TABLE} (
    id          TEXT PRIMARY KEY,
    data        BYTEA NOT NULL,
    sha256      TEXT NOT NULL,
    size_bytes  INTEGER NOT NULL,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  )
`;
// High-churn logs / caches / rate windows: rebuilt at runtime, not worth
// persisting. Tables absent from a given schema version are simply skipped.
const DEFAULT_EXCLUDED_TABLES = [
  'rate_limit_usage',
  'rate_limit_cooldowns',
  'provider_quota_observations',
  'requests',
  'request_attempts',
  'server_logs',
  'response_cache',
  'idempotency_claims',
];

let pool: pg.Pool | null = null;
let snapshotId = 'default';
let lastUploadedHash: string | null = null;
let lastChangeCount = -1;
let syncInFlight: Promise<void> | null = null;
let debounceTimer: NodeJS.Timeout | null = null;
let intervalTimer: NodeJS.Timeout | null = null;
let started = false;

/**
 * Connection settings for a PostgreSQL URL. TLS is configured explicitly
 * instead of through the URL's sslmode, whose meaning changes in the next pg
 * major version:
 *   - sslmode=disable   → plain TCP (private network / localhost only);
 *   - sslmode=no-verify → TLS without certificate check (self-signed server
 *                         certificate; encrypts but does not authenticate);
 *   - anything else     → TLS with a verified certificate (default).
 * Shared with the `db:switch` script so both connect the same way.
 */
export function pgConnectionConfig(rawUrl: string): Pick<pg.PoolConfig, 'connectionString' | 'ssl'> {
  const url = new URL(rawUrl);
  const mode = url.searchParams.get('sslmode');
  url.searchParams.delete('sslmode');
  const ssl = mode === 'disable' ? false
    : mode === 'no-verify' ? { rejectUnauthorized: false }
    : { rejectUnauthorized: true };
  return { connectionString: url.toString(), ssl };
}

export function isPostgresPersistenceEnabled(): boolean {
  return Boolean(process.env.DATABASE_URL);
}

function getPool(): pg.Pool {
  if (!pool) {
    pool = new pg.Pool({
      ...pgConnectionConfig(process.env.DATABASE_URL!),
      max: 2,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 15_000,
    });
    // An idle-client error (Neon scaling to zero, network blip) must not crash
    // the process; the next query simply reconnects.
    pool.on('error', (err) => console.warn('[persist] idle Postgres client error:', err.message));
  }
  return pool;
}

async function ensureSchema(): Promise<void> {
  await getPool().query(SNAPSHOT_TABLE_DDL);
}

function excludedTables(): string[] {
  const raw = process.env.PERSIST_EXCLUDE_TABLES;
  if (raw === undefined) return DEFAULT_EXCLUDED_TABLES;
  return raw.split(',').map(t => t.trim()).filter(Boolean);
}

/**
 * Restore the latest snapshot to `dbPath`. Must run before `initDb()`.
 * Returns true when a snapshot was restored. Postgres is the source of truth:
 * an existing local file is replaced. When no snapshot exists yet, the local
 * file (if any) is kept and will be uploaded by the first sync.
 */
export async function restoreSnapshotFromPostgres(dbPath: string): Promise<boolean> {
  if (!isPostgresPersistenceEnabled()) return false;
  snapshotId = process.env.PERSIST_SNAPSHOT_ID || 'default';

  await ensureSchema();
  const { rows } = await getPool().query<{ data: Buffer; sha256: string; updated_at: Date }>(
    `SELECT data, sha256, updated_at FROM ${SNAPSHOT_TABLE} WHERE id = $1`,
    [snapshotId],
  );
  if (rows.length === 0) {
    console.log(`[persist] No snapshot "${snapshotId}" in Postgres yet — starting from local state.`);
    return false;
  }

  const raw = zlib.gunzipSync(rows[0].data);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  // Stale WAL/SHM files from a previous local DB would be replayed onto the
  // restored file and corrupt it.
  for (const suffix of ['-wal', '-shm']) fs.rmSync(dbPath + suffix, { force: true });
  fs.writeFileSync(dbPath, raw);
  lastUploadedHash = rows[0].sha256;
  console.log(
    `[persist] Restored snapshot "${snapshotId}" from Postgres ` +
    `(${raw.length} bytes, saved ${rows[0].updated_at.toISOString()}).`,
  );
  return true;
}

/** Build a compact, gzip'd copy of the live DB without the volatile tables. */
export function buildSnapshot(db: Db): { data: Buffer; sha256: string; rawSize: number } {
  const live = db as Partial<RawSqlite>;
  if (typeof live.serialize !== 'function') {
    throw new Error('the active SQLite driver cannot serialize the database (better-sqlite3 required)');
  }
  const image = live.serialize();
  // A file DB runs in WAL mode (header bytes 18/19 = 2) and an in-memory
  // deserialized copy cannot open a WAL: flip the copy's header back to the
  // legacy rollback-journal format (1). The live DB is not affected.
  image[18] = 1;
  image[19] = 1;
  const Sqlite = runtimeRequire('better-sqlite3') as SqliteCtor;
  const copy = new Sqlite(image);
  try {
    copy.pragma('foreign_keys = OFF');
    const existing = new Set(
      (copy.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
        .map(r => r.name),
    );
    for (const table of excludedTables()) {
      if (existing.has(table)) copy.prepare(`DELETE FROM "${table.replace(/"/g, '""')}"`).run();
    }
    copy.exec('VACUUM');
    const raw = copy.serialize();
    // Hash the uncompressed bytes: gzip output can vary, content cannot.
    const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
    return { data: zlib.gzipSync(raw, { level: 9 }), sha256, rawSize: raw.length };
  } finally {
    copy.close();
  }
}

/** Upload a snapshot if the DB content changed since the last upload. */
export async function syncSnapshotToPostgres(opts: { force?: boolean } = {}): Promise<void> {
  if (!isPostgresPersistenceEnabled()) return;
  if (syncInFlight) {
    // Chain behind the running upload so a write made during it is not lost.
    await syncInFlight;
  }
  syncInFlight = (async () => {
    const db = getDb();
    const { changes } = db.prepare('SELECT total_changes() AS changes').get() as { changes: number };
    if (!opts.force && changes === lastChangeCount) return;

    const snap = buildSnapshot(db);
    lastChangeCount = changes;
    if (snap.sha256 === lastUploadedHash) return;

    await getPool().query(
      `INSERT INTO ${SNAPSHOT_TABLE} (id, data, sha256, size_bytes, updated_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (id) DO UPDATE
         SET data = EXCLUDED.data, sha256 = EXCLUDED.sha256,
             size_bytes = EXCLUDED.size_bytes, updated_at = now()`,
      [snapshotId, snap.data, snap.sha256, snap.data.length],
    );
    lastUploadedHash = snap.sha256;
    console.log(`[persist] Snapshot saved to Postgres (${snap.rawSize} → ${snap.data.length} bytes gzip).`);
  })();
  try {
    await syncInFlight;
  } catch (err) {
    console.warn('[persist] Snapshot upload failed (will retry):', (err as Error).message);
  } finally {
    syncInFlight = null;
  }
}

/** Debounced sync — call after any state-changing request. */
export function scheduleSnapshotSync(delayMs = 2_000): void {
  if (!isPostgresPersistenceEnabled()) return;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    void syncSnapshotToPostgres();
  }, delayMs);
  debounceTimer.unref();
}

/**
 * Start background syncing: a periodic safety-net check. The final flush on
 * shutdown is `flushSnapshotToPostgres()`, awaited by the graceful shutdown.
 */
export function startPostgresSync(): void {
  if (!isPostgresPersistenceEnabled()) return;
  started = true;
  const intervalSec = Number(process.env.PERSIST_SYNC_INTERVAL_SECONDS ?? 60);
  if (intervalSec > 0) {
    intervalTimer = setInterval(() => void syncSnapshotToPostgres(), intervalSec * 1000);
    intervalTimer.unref();
  }
  // First sync uploads a pre-existing local DB when Postgres had no snapshot.
  void syncSnapshotToPostgres();
  console.log(`[persist] Postgres persistence enabled (snapshot "${snapshotId}", check every ${intervalSec}s).`);
}

/**
 * Final upload before the process exits (Render sends SIGTERM before stopping
 * or redeploying an instance). Never throws; closes the Postgres pool.
 */
export async function flushSnapshotToPostgres(): Promise<void> {
  if (!isPostgresPersistenceEnabled() || !started) return;
  if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
  if (intervalTimer) { clearInterval(intervalTimer); intervalTimer = null; }
  console.log('[persist] Shutting down — flushing snapshot to Postgres…');
  await syncSnapshotToPostgres();
  await pool?.end().catch(() => undefined);
  pool = null;
}

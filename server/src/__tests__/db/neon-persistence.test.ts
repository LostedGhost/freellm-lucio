import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import Database from 'better-sqlite3';
import { initDb, getDb } from '../../db/index.js';
import { buildSnapshot, isPostgresPersistenceEnabled, pgConnectionConfig } from '../../db/neon-persistence.js';

describe('neon-persistence snapshot', () => {
  const savedExclude = process.env.PERSIST_EXCLUDE_TABLES;

  beforeEach(() => {
    delete process.env.PERSIST_EXCLUDE_TABLES;
    initDb(':memory:');
  });
  afterEach(() => {
    if (savedExclude === undefined) delete process.env.PERSIST_EXCLUDE_TABLES;
    else process.env.PERSIST_EXCLUDE_TABLES = savedExclude;
  });

  it('is disabled without DATABASE_URL', () => {
    const saved = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    expect(isPostgresPersistenceEnabled()).toBe(false);
    if (saved !== undefined) process.env.DATABASE_URL = saved;
  });

  it('maps sslmode to an explicit TLS setting and strips it from the URL', () => {
    const base = 'postgresql://u:p@db.example.com:5432/freellm';
    expect(pgConnectionConfig(base)).toEqual({ connectionString: base, ssl: { rejectUnauthorized: true } });
    expect(pgConnectionConfig(`${base}?sslmode=require`).ssl).toEqual({ rejectUnauthorized: true });
    expect(pgConnectionConfig(`${base}?sslmode=no-verify`).ssl).toEqual({ rejectUnauthorized: false });
    const off = pgConnectionConfig(`${base}?sslmode=disable&application_name=x`);
    expect(off.ssl).toBe(false);
    expect(off.connectionString).toBe(`${base}?application_name=x`);
  });

  it('keeps durable tables (providers/keys, settings) and empties volatile ones', () => {
    const db = getDb();
    db.prepare(
      "INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, base_url) VALUES ('custom', 'my-provider', 'enc', 'iv', 'tag', 'https://example.test/v1')",
    ).run();
    db.prepare("INSERT INTO requests (platform, model_id, status) VALUES ('custom', 'm', 'success')").run();

    const snap = buildSnapshot(db);
    const restored = new Database(zlib.gunzipSync(snap.data));
    try {
      const key = restored.prepare("SELECT label, base_url FROM api_keys WHERE platform = 'custom'").get();
      expect(key).toEqual({ label: 'my-provider', base_url: 'https://example.test/v1' });
      expect(restored.prepare("SELECT value FROM settings WHERE key = 'unified_api_key'").get()).toBeTruthy();
      expect((restored.prepare('SELECT COUNT(*) AS n FROM requests').get() as { n: number }).n).toBe(0);
    } finally {
      restored.close();
    }
    // The live DB is untouched.
    expect((db.prepare('SELECT COUNT(*) AS n FROM requests').get() as { n: number }).n).toBe(1);
  });

  it('produces a stable hash for unchanged content', () => {
    const db = getDb();
    expect(buildSnapshot(db).sha256).toBe(buildSnapshot(db).sha256);
  });

  it('snapshots a file-backed WAL database (production layout)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freellm-persist-'));
    const file = path.join(dir, 'freeapi.db');
    try {
      const db = initDb(file); // WAL journal mode on file DBs
      expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
      db.prepare(
        "INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag) VALUES ('custom', 'wal-provider', 'e', 'i', 't')",
      ).run();
      const restored = new Database(zlib.gunzipSync(buildSnapshot(db).data));
      try {
        expect(restored.prepare("SELECT label FROM api_keys WHERE platform = 'custom'").get()).toEqual({ label: 'wal-provider' });
      } finally {
        restored.close();
      }
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('honours PERSIST_EXCLUDE_TABLES', () => {
    process.env.PERSIST_EXCLUDE_TABLES = '';
    const db = getDb();
    db.prepare("INSERT INTO requests (platform, model_id, status) VALUES ('custom', 'm', 'success')").run();
    const restored = new Database(zlib.gunzipSync(buildSnapshot(db).data));
    try {
      expect((restored.prepare('SELECT COUNT(*) AS n FROM requests').get() as { n: number }).n).toBe(1);
    } finally {
      restored.close();
    }
  });
});

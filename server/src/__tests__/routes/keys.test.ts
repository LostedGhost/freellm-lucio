import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';

let dashToken = '';

async function request(app: Express, method: string, path: string, body?: any) {
  const server = app.listen(0);
  const addr = server.address() as any;
  const url = `http://127.0.0.1:${addr.port}${path}`;

  const res = await fetch(url, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(isGatedApiPath(path) ? { Authorization: `Bearer ${dashToken}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const data = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: data };
}

describe('Keys API', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
  });

  beforeEach(() => {
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
  });

  it('GET /api/keys returns empty array initially', async () => {
    const { status, body } = await request(app, 'GET', '/api/keys');
    expect(status).toBe(200);
    expect(body).toEqual([]);
  });

  it('POST /api/keys creates a new key', async () => {
    const { status, body } = await request(app, 'POST', '/api/keys', {
      platform: 'groq',
      key: 'gsk_test123456789',
      label: 'My Groq Key',
    });

    expect(status).toBe(201);
    expect(body.platform).toBe('groq');
    expect(body.label).toBe('My Groq Key');
    expect(body.maskedKey).toContain('...');
  });

  it('GET /api/keys returns the created key', async () => {
    // First create a key
    await request(app, 'POST', '/api/keys', {
      platform: 'groq',
      key: 'gsk_test123456789',
    });

    const { status, body } = await request(app, 'GET', '/api/keys');
    expect(status).toBe(200);
    expect(body).toHaveLength(1);
    expect(body[0].platform).toBe('groq');
  });

  it('POST /api/keys rejects invalid platform', async () => {
    const { status } = await request(app, 'POST', '/api/keys', {
      platform: 'invalid_platform',
      key: 'test',
    });
    expect(status).toBe(400);
  });

  it('POST /api/keys rejects missing key', async () => {
    const { status } = await request(app, 'POST', '/api/keys', {
      platform: 'groq',
    });
    expect(status).toBe(400);
  });

  it('DELETE /api/keys/:id removes a key', async () => {
    const { body: created } = await request(app, 'POST', '/api/keys', {
      platform: 'groq',
      key: 'gsk_test123456789',
    });

    const { status } = await request(app, 'DELETE', `/api/keys/${created.id}`);
    expect(status).toBe(200);

    const { body: after } = await request(app, 'GET', '/api/keys');
    expect(after).toHaveLength(0);
  });

  it('DELETE /api/keys/:id returns 404 for nonexistent key', async () => {
    const { status } = await request(app, 'DELETE', '/api/keys/99999');
    expect(status).toBe(404);
  });

  it('PATCH /api/keys/:id updates label', async () => {
    const { body: created } = await request(app, 'POST', '/api/keys', {
      platform: 'groq',
      key: 'gsk_test123456789',
    });

    const { status, body } = await request(app, 'PATCH', `/api/keys/${created.id}`, {
      label: 'Production key',
    });

    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.label).toBe('Production key');

    const { body: keys } = await request(app, 'GET', '/api/keys');
    expect(keys[0].label).toBe('Production key');
  });

  it('PATCH /api/keys/:id updates both enabled and label', async () => {
    const { body: created } = await request(app, 'POST', '/api/keys', {
      platform: 'groq',
      key: 'gsk_test123456789',
    });

    const { status, body } = await request(app, 'PATCH', `/api/keys/${created.id}`, {
      enabled: false,
      label: 'Disabled key',
    });

    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.enabled).toBe(false);
    expect(body.label).toBe('Disabled key');

    const { body: keys } = await request(app, 'GET', '/api/keys');
    expect(keys[0].enabled).toBe(false);
    expect(keys[0].label).toBe('Disabled key');
  });

  it('PATCH /api/keys/:id clears label', async () => {
    const { body: created } = await request(app, 'POST', '/api/keys', {
      platform: 'groq',
      key: 'gsk_test123456789',
      label: 'Temporary label',
    });

    const { status, body } = await request(app, 'PATCH', `/api/keys/${created.id}`, {
      label: '',
    });

    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.label).toBe('');

    const { body: keys } = await request(app, 'GET', '/api/keys');
    expect(keys[0].label).toBe('');
  });

  it('PATCH /api/keys/:id returns 400 when no fields provided', async () => {
    const { body: created } = await request(app, 'POST', '/api/keys', {
      platform: 'groq',
      key: 'gsk_test123456789',
    });

    const { status } = await request(app, 'PATCH', `/api/keys/${created.id}`, {});
    expect(status).toBe(400);
  });

  it('PATCH /api/keys/:id returns 404 for nonexistent key', async () => {
    const { status } = await request(app, 'PATCH', '/api/keys/99999', { label: 'test' });
    expect(status).toBe(404);
  });

  describe('POST /api/keys/bulk', () => {
    it('creates several keys and reports each line', async () => {
      const { status, body } = await request(app, 'POST', '/api/keys/bulk', {
        keys: [
          { platform: 'groq', key: 'gsk_bulk_one_123456', label: 'G1' },
          { platform: 'groq', key: 'gsk_bulk_two_123456' },
          { platform: 'mistral', key: 'mistral-bulk-key-123456' },
        ],
      });
      expect(status).toBe(201);
      expect(body).toMatchObject({ created: 3, skipped: 0, failed: 0 });
      expect(body.results.map((r: any) => r.status)).toEqual(['created', 'created', 'created']);
      expect(JSON.stringify(body)).not.toContain('gsk_bulk_one_123456');

      const list = await request(app, 'GET', '/api/keys');
      expect(list.body).toHaveLength(3);
      expect(list.body.find((k: any) => k.label === 'G1')?.platform).toBe('groq');
    });

    it('skips keys already stored and repeated within the batch', async () => {
      await request(app, 'POST', '/api/keys', { platform: 'groq', key: 'gsk_existing_123456' });
      const { body } = await request(app, 'POST', '/api/keys/bulk', {
        keys: [
          { platform: 'groq', key: 'gsk_existing_123456' },
          { platform: 'groq', key: 'gsk_fresh_1234567' },
          { platform: 'groq', key: '  gsk_fresh_1234567  ' },
          { platform: 'mistral', key: 'gsk_existing_123456' },
        ],
      });
      expect(body).toMatchObject({ created: 2, skipped: 2, failed: 0 });
      expect(body.results[0]).toMatchObject({ status: 'skipped', reason: 'duplicate' });
      expect(body.results[2]).toMatchObject({ status: 'skipped', reason: 'duplicate' });
      // Same secret on another platform is a different credential.
      expect(body.results[3].status).toBe('created');
    });

    it('reports invalid lines without aborting the valid ones', async () => {
      const { status, body } = await request(app, 'POST', '/api/keys/bulk', {
        keys: [
          { platform: 'nope', key: 'x' },
          { platform: 'groq', key: '' },
          { platform: 'custom', key: 'sk-x' },
          { platform: 'GROQ', key: 'gsk_upper_123456' },
        ],
      });
      expect(status).toBe(201);
      expect(body).toMatchObject({ created: 1, failed: 3 });
      expect(body.results[0].error).toMatch(/unsupported platform/);
      expect(body.results[1].error).toBe('key is required');
      expect(body.results[3]).toMatchObject({ status: 'created', platform: 'groq' });
    });

    it('enables keyless providers once', async () => {
      const { body } = await request(app, 'POST', '/api/keys/bulk', {
        keys: [{ platform: 'kilo' }, { platform: 'kilo' }],
      });
      expect(body.results.map((r: any) => r.status)).toEqual(['created', 'skipped']);
      expect(body.results[1].reason).toBe('already_enabled');
    });

    it('rejects an empty or oversized payload', async () => {
      expect((await request(app, 'POST', '/api/keys/bulk', { keys: [] })).status).toBe(400);
      const many = Array.from({ length: 501 }, (_, i) => ({ platform: 'groq', key: `gsk_${i}` }));
      expect((await request(app, 'POST', '/api/keys/bulk', { keys: many })).status).toBe(400);
    });
  });
});

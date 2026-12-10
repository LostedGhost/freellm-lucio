import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { mintDashboardToken } from '../helpers/auth.js';
import { encrypt } from '../../lib/crypto.js';
import { parseAutoModel, isAutoModel, isPrivateAutoModel } from '../../lib/auto-model.js';
import { resolveRoutingChain, routeRequest, setRoutingStrategy } from '../../services/router.js';
import {
  applyPrivacyGuard,
  effectiveDataPolicy,
  meetsLevel,
  setAutoFreeLevel,
  setDataPolicyOverride,
} from '../../services/data-policy.js';
import { newFallbackState } from '../../lib/fallback-loop.js';

// `auto_free` routes like `auto`, but only over providers whose published data
// policy rules out training on API data (services/data-policy.ts). The filter
// must fail closed: an unresearched provider, a custom endpoint, or any model
// the router would add on its own (a sticky session) never receives a private
// request.
//
// Fixture platforms, by built-in verdict:
//   cerebras → zero_retention, groq → no_training, llm7 → trains.

let app: Express;
let dashToken = '';
let keySeq = 0;

async function request(method: string, urlPath: string, body?: unknown, headers: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const address = server.address() as { port: number };
  const response = await fetch(`http://127.0.0.1:${address.port}${urlPath}`, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const raw = await response.text();
  server.close();
  let json: any = null;
  try { json = JSON.parse(raw); } catch { /* non-JSON */ }
  return { status: response.status, body: json, raw };
}

const inference = () => ({ Authorization: `Bearer ${getUnifiedApiKey()}` });
const dashboard = () => ({ Authorization: `Bearer ${dashToken}` });

function activeProfileId(): number | null {
  const row = getDb().prepare("SELECT value FROM settings WHERE key = 'active_profile_id'").get() as { value: string } | undefined;
  return row ? Number(row.value) : null;
}

/** A catalog model in the active chain at `priority` (lower = first). */
function seedModel(platform: string, modelId: string, priority: number): number {
  const db = getDb();
  const id = Number(db.prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label,
                        rpm_limit, rpd_limit, tpm_limit, tpd_limit, monthly_token_budget, context_window, enabled)
    VALUES (?, ?, ?, 5, 5, 'Medium', NULL, NULL, NULL, NULL, '', 128000, 1)
  `).run(platform, modelId, modelId).lastInsertRowid);
  db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, 1)').run(id, priority);
  const profileId = activeProfileId();
  if (profileId != null) {
    db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, ?, 1)').run(profileId, id, priority);
  }
  return id;
}

function seedKey(platform: string): void {
  keySeq += 1;
  const secret = encrypt(`${platform}-auto-free-key-${keySeq}`);
  getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, model_scope_json)
    VALUES (?, ?, ?, ?, ?, 'healthy', 1, NULL)
  `).run(platform, `${platform}-${keySeq}`, secret.encrypted, secret.iv, secret.authTag);
}

/** Answers every OpenAI-compatible upstream; records which hosts were called. */
function mockUpstreams(): string[] {
  const hosts: string[] = [];
  const origFetch = global.fetch;
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const u = typeof url === 'string' ? url : url.toString();
    if (u.startsWith('http://127.0.0.1')) return origFetch(url, init);
    hosts.push(new URL(u).host);
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      json: () => Promise.resolve({
        id: 'chatcmpl-x', object: 'chat.completion', created: 1, model: 'x',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
      }),
    } as any;
  });
  return hosts;
}

async function chatPlatform(model: string, headers: Record<string, string> = {}): Promise<{ status: number; platform: string | null; body: any }> {
  const response = await request('POST', '/v1/chat/completions', {
    model,
    messages: [{ role: 'user', content: 'hi' }],
  }, { ...inference(), ...headers });
  const row = getDb().prepare('SELECT platform FROM requests ORDER BY id DESC LIMIT 1').get() as { platform: string } | undefined;
  return { status: response.status, platform: response.status === 200 ? row?.platform ?? null : null, body: response.body };
}

describe('auto model id parsing', () => {
  it('recognises every router form and nothing else', () => {
    expect(parseAutoModel(undefined)).toEqual({ privateOnly: false, base: 'auto' });
    expect(parseAutoModel('AUTO')).toEqual({ privateOnly: false, base: 'auto' });
    expect(parseAutoModel('auto:fast')).toEqual({ privateOnly: false, base: 'auto:fast' });
    expect(parseAutoModel('auto_free')).toEqual({ privateOnly: true, base: 'auto' });
    expect(parseAutoModel(' Auto_Free:Fast ')).toEqual({ privateOnly: true, base: 'auto:fast' });
    expect(parseAutoModel('auto_free:')).toEqual({ privateOnly: true, base: 'auto' });
    expect(parseAutoModel('llama-3.3-70b')).toBeNull();
    expect(parseAutoModel('auto_freebie')).toBeNull();
    expect(isAutoModel('auto_free')).toBe(true);
    expect(isPrivateAutoModel('auto:fast')).toBe(false);
  });
});

describe('auto_free routing', () => {
  let groqModel = 0;
  let llm7Model = 0;

  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    process.env.UNIFY_MODELS = 'false';
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
    getDb().exec('DELETE FROM api_keys; DELETE FROM profile_models; DELETE FROM fallback_config; DELETE FROM models; DELETE FROM requests;');
    // The training provider sits FIRST in the chain, so plain auto picks it.
    llm7Model = seedModel('llm7', 'llm7-model', 1);
    groqModel = seedModel('groq', 'groq-model', 2);
    seedKey('llm7');
    seedKey('groq');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('fails closed on unresearched providers and custom endpoints', () => {
    expect(effectiveDataPolicy('custom').policy).toBe('unknown');
    expect(effectiveDataPolicy('not-a-provider').policy).toBe('unknown');
    expect(meetsLevel('unknown', 'no_training')).toBe(false);
    expect(meetsLevel('trains', 'no_training')).toBe(false);
    expect(meetsLevel('zero_retention', 'no_training')).toBe(true);
    expect(meetsLevel('no_training', 'zero_retention')).toBe(false);
  });

  it('keeps only compliant platforms in the resolved chain', () => {
    const resolved = resolveRoutingChain('auto_free');
    expect(resolved.privateOnly).toBe(true);
    expect(resolved.strategyKey).toBe('auto_free');
    expect(resolved.chain.map(e => e.platform)).toEqual(['groq']);
    // Plain auto is untouched.
    expect(resolveRoutingChain('auto').chain.map(e => e.platform).sort()).toEqual(['groq', 'llm7']);
  });

  it('composes with the global sort aliases', () => {
    const resolved = resolveRoutingChain('auto_free:fast');
    expect(resolved.strategyKey).toBe('auto_free:fast');
    expect(resolved.strategyOverride).toBe('fastest');
    expect(resolved.chain.every(e => e.platform === 'groq')).toBe(true);
  });

  it('answers 400 with the reason when the private pool is empty', () => {
    setAutoFreeLevel('zero_retention'); // groq is only no_training
    expect(() => resolveRoutingChain('auto_free')).toThrowError(/data policy/);
    try {
      resolveRoutingChain('auto_free');
    } catch (err: any) {
      expect(err.status).toBe(400);
      expect(err.code).toBe('no_private_models');
    }
  });

  it('lets an operator override admit or exclude a provider', () => {
    setDataPolicyOverride('llm7', 'no_training');
    expect(resolveRoutingChain('auto_free').chain.map(e => e.platform).sort()).toEqual(['groq', 'llm7']);
    setDataPolicyOverride('groq', 'trains');
    setDataPolicyOverride('llm7', null); // back to the built-in "trains"
    expect(() => resolveRoutingChain('auto_free')).toThrowError(/data policy/);
  });

  it('never routes to a blocked platform, even when it is the preferred (sticky) model', () => {
    const resolved = resolveRoutingChain('auto_free');
    const state = newFallbackState();
    applyPrivacyGuard(state, resolved);
    expect(state.skipPlatforms.has('llm7')).toBe(true);
    expect(state.skipPlatforms.has('groq')).toBe(false);
    // routeRequest injects a preferred model that is not in the chain at the
    // front; the guard must still rule it out.
    const route = routeRequest(100, undefined, llm7Model, false, false, undefined, resolved.chain, false, state.skipPlatforms);
    expect(route.platform).toBe('groq');
    expect(route.modelDbId).toBe(groqModel);
  });

  it('leaves non-private requests unguarded', () => {
    const state = newFallbackState();
    applyPrivacyGuard(state, resolveRoutingChain('auto'));
    expect(state.skipPlatforms.size).toBe(0);
  });

  it('serves /v1/chat/completions from the private pool only', async () => {
    // Manual order: llm7 (training) is first, so plain auto lands there and
    // the conversation becomes sticky to it.
    setRoutingStrategy('priority');
    const hosts = mockUpstreams();
    const plain = await chatPlatform('auto');
    expect(plain.platform).toBe('llm7');
    hosts.length = 0;
    // The same conversation on auto_free must not follow the sticky model.
    const privateCall = await chatPlatform('auto_free');
    expect(privateCall.status).toBe(200);
    expect(privateCall.platform).toBe('groq');
    expect(hosts).not.toContain('api.llm7.io');
  });

  it('answers 400 on the chat surface when no compliant provider is usable', async () => {
    mockUpstreams();
    setDataPolicyOverride('groq', 'unknown');
    const res = await chatPlatform('auto_free');
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(/data policy/);
  });

  it('keeps every other chat surface inside the private pool', async () => {
    setRoutingStrategy('priority'); // llm7 (training) first: plain auto would pick it
    const hosts = mockUpstreams();
    const lastPlatform = () => (getDb().prepare('SELECT platform FROM requests ORDER BY id DESC LIMIT 1').get() as { platform: string }).platform;

    const completions = await request('POST', '/v1/completions', { model: 'auto_free', prompt: 'def add(a, b):' }, inference());
    expect(completions.status).toBe(200);
    expect(lastPlatform()).toBe('groq');

    const responses = await request('POST', '/v1/responses', { model: 'auto_free', input: 'hi' }, inference());
    expect(responses.status).toBe(200);
    expect(lastPlatform()).toBe('groq');

    const messages = await request('POST', '/v1/messages', {
      model: 'auto_free', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }],
    }, { 'x-api-key': getUnifiedApiKey(), 'anthropic-version': '2023-06-01' });
    expect(messages.status).toBe(200);
    expect(lastPlatform()).toBe('groq');

    // Gemini wire (inbound-chat.ts): the model rides in the URL.
    const gemini = await request('POST', `/v1beta/models/auto_free:generateContent?key=${getUnifiedApiKey()}`, {
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    });
    expect(gemini.status).toBe(200);
    expect(lastPlatform()).toBe('groq');
    const listed = await request('GET', `/v1beta/models?key=${getUnifiedApiKey()}`);
    expect(listed.body.models.map((m: { name: string }) => m.name)).toContain('models/auto_free');

    expect(hosts).not.toContain('api.llm7.io');
  });

  it('refuses with 400 on /v1/completions, /v1/responses and /v1/messages when the pool is empty', async () => {
    mockUpstreams();
    setDataPolicyOverride('groq', 'unknown');
    expect((await request('POST', '/v1/completions', { model: 'auto_free', prompt: 'x' }, inference())).status).toBe(400);
    expect((await request('POST', '/v1/responses', { model: 'auto_free', input: 'hi' }, inference())).status).toBe(400);
    expect((await request('POST', '/v1/messages', {
      model: 'auto_free', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }],
    }, { 'x-api-key': getUnifiedApiKey(), 'anthropic-version': '2023-06-01' })).status).toBe(400);
  });

  it('lists auto_free in /v1/models only while the private pool can serve', async () => {
    const listed = await request('GET', '/v1/models', undefined, inference());
    expect(listed.body.data.map((m: { id: string }) => m.id)).toContain('auto_free');
    setDataPolicyOverride('groq', 'trains');
    const hidden = await request('GET', '/v1/models', undefined, inference());
    expect(hidden.body.data.map((m: { id: string }) => m.id)).not.toContain('auto_free');
  });

  it('exposes and updates policies through the dashboard API', async () => {
    const unauth = await request('GET', '/api/settings/data-policy');
    expect(unauth.status).toBe(401);

    const listed = await request('GET', '/api/settings/data-policy', undefined, dashboard());
    expect(listed.status).toBe(200);
    expect(listed.body.level).toBe('no_training');
    const groq = listed.body.platforms.find((p: any) => p.platform === 'groq');
    expect(groq).toMatchObject({ effective: 'no_training', eligible: true, hasKey: true, inCatalog: true, override: null });
    expect(groq.builtin.source).toMatch(/^https:\/\//);
    const llm7 = listed.body.platforms.find((p: any) => p.platform === 'llm7');
    expect(llm7).toMatchObject({ effective: 'trains', eligible: false });

    const set = await request('PUT', '/api/settings/data-policy/platforms/llm7', { policy: 'no_training' }, dashboard());
    expect(set.body).toEqual({ platform: 'llm7', override: 'no_training' });
    const cleared = await request('PUT', '/api/settings/data-policy/platforms/llm7', { policy: null }, dashboard());
    expect(cleared.body).toEqual({ platform: 'llm7', override: null });

    expect((await request('PUT', '/api/settings/data-policy/platforms/llm7', { policy: 'maybe' }, dashboard())).status).toBe(400);
    expect((await request('PUT', '/api/settings/data-policy/platforms/nope', { policy: 'trains' }, dashboard())).status).toBe(404);

    const level = await request('PUT', '/api/settings/data-policy/level', { level: 'zero_retention' }, dashboard());
    expect(level.body).toEqual({ level: 'zero_retention' });
    expect((await request('PUT', '/api/settings/data-policy/level', { level: 'loose' }, dashboard())).status).toBe(400);
  });
});

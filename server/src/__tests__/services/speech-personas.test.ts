import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { runSpeech } from '../../services/media.js';
import {
  findSpeechPersona, getSpeechPersonas, joinSpeechAudio, resolvePersonaVoice, runPersonaSpeech,
  setSpeechPersonas, speechPersonaSchema, splitForSpeech, type SpeechPersona,
} from '../../services/speech-personas.js';
import { createApp } from '../../app.js';
import { mintDashboardToken } from '../helpers/auth.js';
import { stubPublicDns } from '../helpers/dns.js';

const realFetch = globalThis.fetch;
const MODAL = 'https://drea--voix.modal.run/v1';
const BACKUP = 'https://backup.example/v1';

function addCustomAudio(baseUrl: string, modelId: string, raw: string): void {
  const { encrypted, iv, authTag } = encrypt(raw);
  const key = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
    VALUES ('custom', 'test', ?, ?, ?, 'healthy', 1, ?)
  `).run(encrypted, iv, authTag, baseUrl);
  getDb().prepare(`
    INSERT INTO media_models (platform, model_id, display_name, modality, priority, enabled, quota_label, key_id)
    VALUES ('custom', ?, ?, 'audio', 1, 1, '', ?)
  `).run(modelId, modelId, Number(key.lastInsertRowid));
}

// Mimics the Modal voice service of services/voice-modal: strict model,
// profile and format checks, MP3 out.
const PROFILES = new Set(['drea-calme', 'drea-joyeuse']);
function mp3(tag: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.from(tag)]);
}
type Call = { url: string; body: any; auth: string | null };
let calls: Call[];
let modalFails: number | null;

function upstream(url: string, init: RequestInit): Response {
  const body = JSON.parse(String(init.body));
  calls.push({ url, body, auth: new Headers(init.headers).get('Authorization') });
  if (url.startsWith(MODAL)) {
    if (modalFails) return new Response('down', { status: modalFails });
    if (body.model !== 'omnivoice') return new Response('modèle non autorisé', { status: 400 });
    if ((body.response_format ?? 'mp3') !== 'mp3') return new Response('format non autorisé', { status: 400 });
    if (!PROFILES.has(body.voice)) return new Response('voix non autorisée', { status: 400 });
    return new Response(mp3(`[${body.voice}:${body.input}]`), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  }
  return new Response(mp3('[backup]'), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
}

const DREA: SpeechPersona = speechPersonaSchema.parse({
  model: 'omnivoice',
  defaultVoice: 'drea-calme',
  voices: { joyeuse: 'drea-joyeuse' },
  language: 'fr',
  responseFormat: 'mp3',
  chunkChars: 40,
  timeoutSeconds: 300,
  fallbackModel: 'backup-tts',
});

describe('speech personas', () => {
  beforeEach(() => {
    stubPublicDns();
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    getDb().prepare('DELETE FROM media_models').run();
    addCustomAudio(MODAL, 'omnivoice', 'modal-key');
    addCustomAudio(BACKUP, 'backup-tts', 'backup-key');
    calls = [];
    modalFails = null;
    globalThis.fetch = vi.fn(async (url: any, init: any) => upstream(String(url), init)) as any;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  it('maps a mood to its profile, passes a known profile through, defaults otherwise', () => {
    expect(resolvePersonaVoice(DREA, 'joyeuse')).toBe('drea-joyeuse');
    expect(resolvePersonaVoice(DREA, 'drea-joyeuse')).toBe('drea-joyeuse');
    expect(resolvePersonaVoice(DREA, 'colere')).toBe('drea-calme');
    expect(resolvePersonaVoice(DREA, undefined)).toBe('drea-calme');
  });

  it('splits at sentence ends within the limit and cuts over-long sentences at words', () => {
    const pieces = splitForSpeech('Bonjour Ludel. Il fait beau aujourd’hui ! Une phrase vraiment beaucoup trop longue pour un seul morceau.', 40);
    expect(pieces.every(p => p.length <= 40)).toBe(true);
    expect(pieces[0]).toBe('Bonjour Ludel.');
    expect(pieces.join(' ')).toBe('Bonjour Ludel. Il fait beau aujourd’hui ! Une phrase vraiment beaucoup trop longue pour un seul morceau.');
    expect(splitForSpeech('court', 0)).toEqual(['court']);
  });

  it('joins MP3 frames and PCM WAV pieces, and refuses mixed formats', () => {
    expect(joinSpeechAudio([mp3('a'), mp3('b')]).audio).toEqual(Buffer.concat([mp3('a'), mp3('b')]));
    const wav = (pcm: number[]) => {
      const data = Buffer.from(pcm);
      const h = Buffer.alloc(44);
      h.write('RIFF', 0, 'ascii'); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8, 'ascii');
      h.write('fmt ', 12, 'ascii'); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
      h.writeUInt32LE(24000, 24); h.writeUInt32LE(48000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
      h.write('data', 36, 'ascii'); h.writeUInt32LE(data.length, 40);
      return Buffer.concat([h, data]);
    };
    const joined = joinSpeechAudio([wav([1, 2]), wav([3, 4, 5, 6])]);
    expect(joined.contentType).toBe('audio/wav');
    expect(joined.audio.readUInt32LE(40)).toBe(6);
    expect([...joined.audio.subarray(44)]).toEqual([1, 2, 3, 4, 5, 6]);
    expect(() => joinSpeechAudio([mp3('a'), wav([1])])).toThrow(/cannot be joined/);
  });

  it('drives the upstream model with the mood profile, forced format, language and chunks', async () => {
    const out = await runPersonaSpeech('drea', DREA, {
      input: 'Bonjour Ludel. Il fait beau aujourd’hui ! Et la suite arrive.', voice: 'joyeuse', format: 'wav',
    });
    expect(out.fallback).toBeUndefined();
    expect(out.contentType).toBe('audio/mpeg');
    expect(calls.length).toBeGreaterThan(1);
    for (const c of calls) {
      expect(c.url).toBe(`${MODAL}/audio/speech`);
      expect(c.auth).toBe('Bearer modal-key');
      expect(c.body).toMatchObject({ model: 'omnivoice', voice: 'drea-joyeuse', response_format: 'mp3', language: 'fr' });
      expect(c.body.input.length).toBeLessThanOrEqual(40);
    }
    expect(out.audio.toString('latin1')).toContain('[drea-joyeuse:Bonjour Ludel.]');
  });

  it('falls back to the fallback model with its own default voice when the persona fails', async () => {
    modalFails = 503;
    const out = await runPersonaSpeech('drea', DREA, { input: 'Bonjour.', voice: 'joyeuse' });
    expect(out.fallback?.model).toBe('backup-tts');
    expect(out.audio.toString('latin1')).toContain('[backup]');
    const backupCall = calls.find(c => c.url.startsWith(BACKUP))!;
    expect(backupCall.body.voice).toBeUndefined();
    expect(backupCall.body.input).toBe('Bonjour.');
  });

  it('a disabled persona goes straight to its fallback, or answers 503 without one', async () => {
    const out = await runPersonaSpeech('drea', { ...DREA, enabled: false }, { input: 'Salut.' });
    expect(out.fallback).toEqual({ model: 'backup-tts', reason: 'persona disabled' });
    expect(calls.some(c => c.url.startsWith(MODAL))).toBe(false);
    await expect(runPersonaSpeech('drea', { ...DREA, enabled: false, fallbackModel: null }, { input: 'Salut.' }))
      .rejects.toMatchObject({ status: 503 });
  });

  it('applies the custom-endpoint timeout it is given', async () => {
    globalThis.fetch = vi.fn((_url: any, init: any) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason));
    })) as any;
    const started = Date.now();
    await expect(runSpeech('omnivoice', { input: 'x', voice: 'drea-calme', timeoutMs: 50 })).rejects.toBeTruthy();
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('validates and stores personas', () => {
    expect(() => setSpeechPersonas({ auto: DREA })).toThrow();
    expect(() => setSpeechPersonas({ Drea: DREA })).toThrow();
    expect(() => setSpeechPersonas({ a: { ...DREA, fallbackModel: 'b' }, b: DREA })).toThrow(/another persona/);
    expect(() => setSpeechPersonas({ a: { ...DREA, model: 'b' }, b: DREA })).toThrow(/not a persona/);
    setSpeechPersonas({ drea: DREA });
    expect(getSpeechPersonas().drea).toEqual(DREA);
    expect(findSpeechPersona('DREA')?.name).toBe('drea');
    expect(findSpeechPersona('omnivoice')).toBeNull();
  });
});

describe('speech personas over HTTP', () => {
  let server: Server;
  let baseUrl: string;
  let token: string;
  let dash: string;

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    getDb().prepare('DELETE FROM media_models').run();
    addCustomAudio(MODAL, 'omnivoice', 'modal-key');
    addCustomAudio(BACKUP, 'backup-tts', 'backup-key');
    token = getUnifiedApiKey();
    dash = mintDashboardToken();
    server = createApp().listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
  });
  afterAll(() => server?.close());
  beforeEach(() => {
    stubPublicDns();
    calls = [];
    modalFails = null;
    globalThis.fetch = vi.fn(async (url: any, init: any) =>
      String(url).startsWith(baseUrl) ? realFetch(url, init) : upstream(String(url), init)) as any;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  it('PUT/GET /api/settings/speech-personas round-trips and rejects invalid maps', async () => {
    const put = await fetch(`${baseUrl}/api/settings/speech-personas`, {
      method: 'PUT', headers: { Authorization: `Bearer ${dash}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ personas: { drea: DREA } }),
    });
    expect(put.status).toBe(200);
    const get = await (await fetch(`${baseUrl}/api/settings/speech-personas`, { headers: { Authorization: `Bearer ${dash}` } })).json();
    expect(get.personas.drea.model).toBe('omnivoice');
    const bad = await fetch(`${baseUrl}/api/settings/speech-personas`, {
      method: 'PUT', headers: { Authorization: `Bearer ${dash}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ personas: { drea: { ...DREA, timeoutSeconds: 1 } } }),
    });
    expect(bad.status).toBe(400);
  });

  it('POST /v1/audio/speech with a persona model speaks through it', async () => {
    setSpeechPersonas({ drea: DREA });
    const res = await fetch(`${baseUrl}/v1/audio/speech`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'drea', voice: 'joyeuse', input: 'Bonjour Ludel.', response_format: 'mp3' }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('audio/mpeg');
    expect(res.headers.get('x-speech-persona')).toBe('drea');
    expect(res.headers.get('x-speech-fallback')).toBeNull();
    expect(Buffer.from(await res.arrayBuffer()).toString('latin1')).toContain('[drea-joyeuse:Bonjour Ludel.]');
  });

  it('reports the fallback in X-Speech-Fallback', async () => {
    setSpeechPersonas({ drea: DREA });
    modalFails = 502;
    const res = await fetch(`${baseUrl}/v1/audio/speech`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'drea', input: 'Bonjour.' }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-speech-fallback')).toBe('backup-tts');
  });
});

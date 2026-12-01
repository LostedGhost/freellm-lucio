/**
 * Speech personas: named voices that FreeLLM manages end to end.
 *
 * A persona is a virtual `/v1/audio/speech` model. A client asks for
 * `{ "model": "drea", "voice": "joyeuse", "input": "…" }` and FreeLLM:
 *   1. resolves the upstream audio model (usually a custom OpenAI-compatible
 *      endpoint registered from Keys → Add key → Custom provider, type Audio,
 *      e.g. the GPU voice service in services/voice-modal) and the upstream
 *      voice profile — `voice` may name a mood/alias (mapped through `voices`),
 *      an upstream profile id directly, or nothing (→ `defaultVoice`);
 *   2. splits long text at sentence ends into `chunkChars` pieces, calls the
 *      upstream model once per piece with the persona's timeout (a GPU that
 *      scales to zero needs minutes for its first call), and joins the audio
 *      back into one MP3 or WAV file;
 *   3. when the persona fails (or is disabled), answers with `fallbackModel`
 *      (e.g. `auto`: the regular speech chain, provider default voice).
 *
 * Stored as JSON in the `speech_personas` setting; edited from Models → Audio
 * or `PUT /api/settings/speech-personas`.
 */
import { z } from 'zod';
import { getSetting, setSetting } from '../db/index.js';
import { MediaError, runSpeech, type SpeechResult } from './media.js';

export const SPEECH_PERSONAS_SETTING = 'speech_personas';
export const MAX_PERSONAS = 50;

const personaName = z.string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, 'persona names are lowercase letters, digits, ".", "_" or "-" (max 64)')
  .refine(n => n !== 'auto', '"auto" is reserved');

export const speechPersonaSchema = z.object({
  /** Upstream audio model id (a row of Models → Audio, e.g. a custom endpoint's model). */
  model: z.string().trim().min(1).max(200),
  /** Upstream voice used when the request names no known voice or mood. */
  defaultVoice: z.string().trim().min(1).max(100),
  /** Mood / alias → upstream voice profile. */
  voices: z.record(z.string().trim().min(1).max(64), z.string().trim().min(1).max(100)).default({}),
  /** Sent as `language` to custom endpoints when the request has none. */
  language: z.string().trim().min(2).max(10).optional(),
  /** Forces the upstream `response_format` (e.g. "mp3" for an endpoint that only speaks MP3). */
  responseFormat: z.string().trim().min(2).max(10).optional(),
  /** Split the input into pieces of at most this many characters (0 = never split). */
  chunkChars: z.number().int().min(0).max(100_000).default(0),
  /** Timeout of each upstream call, in seconds (custom endpoints). */
  timeoutSeconds: z.number().int().min(5).max(1800).default(60),
  /** Speech model used when the persona fails or is disabled ('auto' = regular chain); null = no fallback. */
  fallbackModel: z.string().trim().min(1).max(200).nullable().default(null),
  enabled: z.boolean().default(true),
});

export type SpeechPersona = z.infer<typeof speechPersonaSchema>;
export type SpeechPersonas = Record<string, SpeechPersona>;

export const speechPersonasSchema = z.record(personaName, speechPersonaSchema)
  .refine(m => Object.keys(m).length <= MAX_PERSONAS, `at most ${MAX_PERSONAS} personas`)
  .superRefine((m, ctx) => {
    for (const [name, p] of Object.entries(m)) {
      // A persona falling back onto a persona could loop; fall back to a real
      // model or to the regular chain instead.
      if (p.fallbackModel && Object.prototype.hasOwnProperty.call(m, p.fallbackModel)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [name, 'fallbackModel'], message: 'cannot be another persona' });
      }
      if (p.model in m) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [name, 'model'], message: 'must be an audio model, not a persona' });
      }
    }
  });

export function getSpeechPersonas(): SpeechPersonas {
  const raw = getSetting(SPEECH_PERSONAS_SETTING);
  if (!raw) return {};
  try {
    const parsed = speechPersonasSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

/** Replaces the whole persona map (validated). Returns what was stored. */
export function setSpeechPersonas(input: unknown): SpeechPersonas {
  const next = speechPersonasSchema.parse(input);
  setSetting(SPEECH_PERSONAS_SETTING, JSON.stringify(next));
  return next;
}

/** The persona a request's `model` names, if any (case-insensitive). */
export function findSpeechPersona(model: string | undefined): { name: string; persona: SpeechPersona } | null {
  if (!model) return null;
  const name = model.trim().toLowerCase();
  const persona = getSpeechPersonas()[name];
  return persona ? { name, persona } : null;
}

/** Mood/alias → profile; a known profile id passes as-is; anything else → defaultVoice. */
export function resolvePersonaVoice(persona: SpeechPersona, voice: string | undefined): string {
  const v = voice?.trim();
  if (v) {
    if (Object.prototype.hasOwnProperty.call(persona.voices, v)) return persona.voices[v]!;
    if (v === persona.defaultVoice || Object.values(persona.voices).includes(v)) return v;
  }
  return persona.defaultVoice;
}

/** Split at sentence ends so each piece stays within `max` characters. */
export function splitForSpeech(text: string, max: number): string[] {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (max <= 0 || clean.length <= max) return [clean];
  const pieces: string[] = [];
  let current = '';
  for (const sentence of clean.split(/(?<=[.!?…])\s+/)) {
    if (current && current.length + sentence.length + 1 > max) {
      pieces.push(current);
      current = '';
    }
    if (sentence.length > max) {
      // One sentence longer than a piece: cut at word boundaries.
      for (const word of sentence.split(' ')) {
        if (current && current.length + word.length + 1 > max) {
          pieces.push(current);
          current = '';
        }
        if (word.length > max) {
          for (let i = 0; i < word.length; i += max) pieces.push(word.slice(i, i + max));
        } else {
          current = current ? `${current} ${word}` : word;
        }
      }
    } else {
      current = current ? `${current} ${sentence}` : sentence;
    }
  }
  if (current) pieces.push(current);
  return pieces;
}

interface WavInfo { format: Buffer; data: Buffer }

function readWav(buf: Buffer): WavInfo | null {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let format: Buffer | null = null;
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = buf.subarray(offset + 8, Math.min(buf.length, offset + 8 + size));
    if (id === 'fmt ') format = Buffer.from(body);
    if (id === 'data') return format ? { format, data: body } : null;
    offset += 8 + size + (size % 2);
  }
  return null;
}

function isMp3(buf: Buffer): boolean {
  return (buf.length > 3 && buf.toString('ascii', 0, 3) === 'ID3')
    || (buf.length > 1 && buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0);
}

/** Join the audio of consecutive pieces into one file (MP3 frames or WAV PCM). */
export function joinSpeechAudio(parts: Buffer[]): { audio: Buffer; contentType: string } {
  if (parts.length === 0) throw new MediaError('no audio to join', 502);
  if (parts.every(isMp3)) return { audio: Buffer.concat(parts), contentType: 'audio/mpeg' };
  const wavs = parts.map(readWav);
  if (wavs.every((w): w is WavInfo => w !== null)) {
    const fmt = wavs[0]!.format;
    if (!wavs.every(w => w.format.equals(fmt))) throw new MediaError('speech pieces came back in different WAV formats', 502);
    const data = Buffer.concat(wavs.map(w => w.data));
    const header = Buffer.alloc(12 + 8 + fmt.length + 8);
    header.write('RIFF', 0, 'ascii');
    header.writeUInt32LE(header.length - 8 + data.length, 4);
    header.write('WAVE', 8, 'ascii');
    header.write('fmt ', 12, 'ascii');
    header.writeUInt32LE(fmt.length, 16);
    fmt.copy(header, 20);
    header.write('data', 20 + fmt.length, 'ascii');
    header.writeUInt32LE(data.length, 24 + fmt.length);
    return { audio: Buffer.concat([header, data]), contentType: 'audio/wav' };
  }
  throw new MediaError('speech pieces came back in a format that cannot be joined (expected MP3 or PCM WAV)', 502);
}

export interface PersonaSpeechResult extends SpeechResult {
  persona: string;
  /** Set when the persona failed and `fallbackModel` answered instead. */
  fallback?: { model: string; reason: string };
}

/** Synthesize speech through a persona, with chunking and fallback. */
export async function runPersonaSpeech(
  name: string,
  persona: SpeechPersona,
  params: { input: string; voice?: string; format?: string; language?: string },
): Promise<PersonaSpeechResult> {
  let reason: string;
  if (persona.enabled) {
    try {
      const voice = resolvePersonaVoice(persona, params.voice);
      const format = persona.responseFormat ?? params.format;
      const language = params.language ?? persona.language;
      const pieces = splitForSpeech(params.input, persona.chunkChars);
      const results: SpeechResult[] = [];
      for (const piece of pieces) {
        results.push(await runSpeech(persona.model, {
          input: piece, voice, format, language, timeoutMs: persona.timeoutSeconds * 1000,
        }));
      }
      const joined = results.length === 1
        ? { audio: results[0]!.audio, contentType: results[0]!.contentType }
        : joinSpeechAudio(results.map(r => r.audio));
      return { ...results[0]!, ...joined, persona: name };
    } catch (err: any) {
      reason = String(err?.message ?? err).slice(0, 200);
      if (!persona.fallbackModel) throw err;
      console.warn(`[speech] persona "${name}" failed, falling back to ${persona.fallbackModel}: ${reason}`);
    }
  } else {
    reason = 'persona disabled';
    if (!persona.fallbackModel) throw new MediaError(`Speech persona '${name}' is disabled.`, 503);
  }
  // The persona's voice profiles mean nothing to other providers: let the
  // fallback use its own default voice.
  const out = await runSpeech(persona.fallbackModel!, { input: params.input, format: params.format });
  return { ...out, persona: name, fallback: { model: persona.fallbackModel!, reason } };
}

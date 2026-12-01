// Speech personas (Models → Audio → Voices). Mirrors
// server/src/services/speech-personas.ts.

export interface SpeechPersona {
  model: string
  defaultVoice: string
  voices: Record<string, string>
  language?: string
  responseFormat?: string
  chunkChars: number
  timeoutSeconds: number
  fallbackModel: string | null
  enabled: boolean
}
export type SpeechPersonas = Record<string, SpeechPersona>

export const PERSONA_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/

export function isValidPersonaName(name: string, existing: SpeechPersonas): boolean {
  return PERSONA_NAME_RE.test(name) && name !== 'auto' && !Object.prototype.hasOwnProperty.call(existing, name)
}

/** mood → profile map ⇄ "mood = profile" lines. */
export function voicesToText(voices: Record<string, string>): string {
  return Object.entries(voices).map(([mood, profile]) => `${mood} = ${profile}`).join('\n')
}

export function textToVoices(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const i = line.indexOf('=')
    if (i <= 0) continue
    const mood = line.slice(0, i).trim()
    const profile = line.slice(i + 1).trim()
    if (mood && profile) out[mood] = profile
  }
  return out
}

/** Defaults suited to a GPU voice that scales to zero (first call can take minutes). */
export function newPersona(model: string): SpeechPersona {
  return { model, defaultVoice: '', voices: {}, chunkChars: 1500, timeoutSeconds: 300, fallbackModel: 'auto', enabled: true }
}

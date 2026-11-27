// Parsing for the Keys page "bulk import" (POST /api/keys/bulk).
//
// Main format — a JSON object mapping a provider id to the keys to append to
// that provider's key pool:
//
//   {
//     "groq":    ["gsk_aaa", "gsk_bbb"],
//     "google":  "AIza…",                         // a single key is fine
//     "mistral": [{ "key": "abc", "label": "perso" }],
//     "cloudflare": ["<accountId>:<apiToken>"],
//     "kilo": true,                                // keyless provider: enable it
//     "cerebras": []                               // empty / false: ignored (template)
//   }
//
// Also accepted: a JSON array of { platform, key, label? }, or plain text with
// one key per line as `provider:key` / `provider,key,label` / `GROQ_API_KEY=key`.

export interface BulkKeyEntry {
  platform: string
  key: string
  label?: string
}

export type BulkIssueCode =
  | 'invalidJson'
  | 'badJsonShape'
  | 'badArrayItem'
  | 'unknownProvider'
  | 'keyNotString'
  | 'emptyKey'
  | 'keyHasSpaces'
  | 'badLine'

export interface BulkParseIssue {
  /** Where the problem is: `groq[2]` for JSON, `line 4` for text. */
  where: string
  /** Stable code, translated by the UI (keys.bulkIssue_<code>). */
  code: BulkIssueCode
  /** Substitution values for the message (provider name, count, parser detail). */
  params?: Record<string, string | number>
}

export interface BulkParseResult {
  entries: BulkKeyEntry[]
  issues: BulkParseIssue[]
  /** Entries dropped because the same provider+key appeared earlier. */
  duplicates: number
}

export interface BulkPlatformInfo {
  value: string
  keyless?: boolean
}

// Common alternative names people use for a provider in configs / .env files.
export const ALIASES: Record<string, string> = {
  gemini: 'google',
  googleai: 'google',
  aistudio: 'google',
  nim: 'nvidia',
  nvidianim: 'nvidia',
  hf: 'huggingface',
  zai: 'zhipu',
  glm: 'zhipu',
  githubmodels: 'github',
  cf: 'cloudflare',
  workersai: 'cloudflare',
  opencodezen: 'opencode',
  zen: 'opencode',
}

function normalizeName(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9]/g, '')
}

export function resolvePlatform(raw: string, platforms: BulkPlatformInfo[]): string | null {
  const name = normalizeName(raw)
  if (!name) return null
  const ids = new Set(platforms.map(p => p.value))
  if (ids.has(name)) return name
  const alias = ALIASES[name]
  if (alias && ids.has(alias)) return alias
  // `.env` style names: GROQ_API_KEY, GEMINI_KEY, HF_TOKEN…
  const stripped = name.replace(/(apikey|apitoken|token|key)$/, '')
  if (stripped !== name) return resolvePlatform(stripped, platforms)
  return null
}

function isKeyless(platform: string, platforms: BulkPlatformInfo[]): boolean {
  return platforms.find(p => p.value === platform)?.keyless === true
}

class Collector {
  entries: BulkKeyEntry[] = []
  issues: BulkParseIssue[] = []
  duplicates = 0
  private seen = new Set<string>()
  private platforms: BulkPlatformInfo[]

  constructor(platforms: BulkPlatformInfo[]) {
    this.platforms = platforms
  }

  knows(rawPlatform: string): boolean {
    return resolvePlatform(rawPlatform, this.platforms) !== null
  }

  add(where: string, rawPlatform: string, rawKey: unknown, rawLabel?: unknown) {
    const platform = resolvePlatform(rawPlatform, this.platforms)
    if (!platform) {
      this.issues.push({ where, code: 'unknownProvider', params: { name: rawPlatform, count: 1 } })
      return
    }
    if (rawKey !== undefined && rawKey !== null && typeof rawKey !== 'string') {
      this.issues.push({ where, code: 'keyNotString' })
      return
    }
    const key = (rawKey ?? '').trim()
    if (!key && !isKeyless(platform, this.platforms)) {
      this.issues.push({ where, code: 'emptyKey' })
      return
    }
    if (/\s/.test(key)) {
      this.issues.push({ where, code: 'keyHasSpaces' })
      return
    }
    const fingerprint = `${platform}:${key}`
    if (this.seen.has(fingerprint)) {
      this.duplicates++
      return
    }
    this.seen.add(fingerprint)
    const label = typeof rawLabel === 'string' && rawLabel.trim() ? rawLabel.trim() : undefined
    this.entries.push({ platform, key, ...(label ? { label } : {}) })
  }

  result(): BulkParseResult {
    return { entries: this.entries, issues: this.issues, duplicates: this.duplicates }
  }
}

function parseJson(data: unknown, c: Collector) {
  if (Array.isArray(data)) {
    data.forEach((item, i) => {
      const where = `[${i}]`
      if (!item || typeof item !== 'object' || typeof (item as Record<string, unknown>).platform !== 'string') {
        c.issues.push({ where, code: 'badArrayItem' })
        return
      }
      const { platform, key, label } = item as Record<string, unknown>
      c.add(where, platform as string, key, label)
    })
    return
  }
  if (!data || typeof data !== 'object') {
    c.issues.push({ where: 'JSON', code: 'badJsonShape' })
    return
  }
  for (const [provider, value] of Object.entries(data as Record<string, unknown>)) {
    if (!c.knows(provider)) {
      const n = Array.isArray(value) ? value.length : 1
      c.issues.push({ where: provider, code: 'unknownProvider', params: { name: provider, count: n } })
      continue
    }
    // Untouched template entries ([] / false / null / "") are simply skipped,
    // so the "copy JSON template" output can be pasted back partially filled.
    if (value === false || value === null || value === '' || (Array.isArray(value) && value.length === 0)) continue
    // Keyless providers: `"kilo": true` just enables them.
    if (value === true) {
      c.add(provider, provider, '')
      continue
    }
    const values = Array.isArray(value) ? value : [value]
    values.forEach((v, i) => {
      const where = Array.isArray(value) ? `${provider}[${i}]` : provider
      if (v && typeof v === 'object') {
        const { key, label } = v as Record<string, unknown>
        c.add(where, provider, key, label)
      } else {
        c.add(where, provider, v)
      }
    })
  }
}

function parseText(text: string, c: Collector) {
  text.split(/\r?\n/).forEach((rawLine, i) => {
    const where = `line ${i + 1}`
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith('//')) return

    // GROQ_API_KEY=gsk_… (optionally `export`, optionally quoted)
    const env = line.match(/^(?:export\s+)?([A-Za-z][A-Za-z0-9_]*)\s*=\s*(.*)$/)
    if (env) {
      c.add(where, env[1], env[2].trim().replace(/^(['"])(.*)\1$/, '$2'))
      return
    }
    // provider,key[,label] — also ; | or tab as separator
    const delimited = line.split(/\s*[,;|\t]\s*/)
    if (delimited.length >= 2) {
      c.add(where, delimited[0], delimited[1], delimited.slice(2).join(', '))
      return
    }
    // provider:key (the key may itself contain ':' — Cloudflare accountId:token)
    const colon = line.indexOf(':')
    if (colon > 0) {
      c.add(where, line.slice(0, colon), line.slice(colon + 1))
      return
    }
    c.issues.push({ where, code: 'badLine' })
  })
}

/** Parse pasted / uploaded content into entries for POST /api/keys/bulk. */
export function parseBulkKeys(input: string, platforms: BulkPlatformInfo[]): BulkParseResult {
  const c = new Collector(platforms)
  const trimmed = input.trim()
  if (!trimmed) return c.result()

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let data: unknown
    try {
      data = JSON.parse(trimmed)
    } catch (err) {
      c.issues.push({ where: 'JSON', code: 'invalidJson', params: { detail: (err as Error).message } })
      return c.result()
    }
    parseJson(data, c)
  } else {
    parseText(trimmed, c)
  }
  return c.result()
}

/** Mask a key for the preview table: first 4 + last 4 characters. */
export function maskForPreview(key: string): string {
  if (!key) return '—'
  if (key.length <= 10) return `${key.slice(0, 2)}…`
  return `${key.slice(0, 4)}…${key.slice(-4)}`
}

/** Accepted alternative names for a provider id (for the on-page reference). */
export function aliasesOf(platform: string): string[] {
  return Object.entries(ALIASES).filter(([, target]) => target === platform).map(([alias]) => alias)
}

/** A JSON template listing every provider, ready to be filled in. */
export function buildJsonTemplate(platforms: BulkPlatformInfo[]): string {
  const template: Record<string, string[] | boolean> = {}
  for (const p of platforms) template[p.value] = p.keyless ? false : []
  return JSON.stringify(template, null, 2)
}

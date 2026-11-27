import { describe, it, expect } from 'vitest'
import { parseBulkKeys, resolvePlatform, maskForPreview, buildJsonTemplate, aliasesOf } from './bulk-keys'

const PLATFORMS = [
  { value: 'google' }, { value: 'groq' }, { value: 'mistral' }, { value: 'cloudflare' },
  { value: 'huggingface' }, { value: 'zhipu' }, { value: 'kilo', keyless: true },
]

describe('parseBulkKeys — JSON map of provider → keys', () => {
  it('appends every key of each list to its provider', () => {
    const r = parseBulkKeys(JSON.stringify({
      groq: ['gsk_a', 'gsk_b'],
      google: ['AIza1', 'AIza2', 'AIza3'],
    }), PLATFORMS)
    expect(r.issues).toEqual([])
    expect(r.entries).toEqual([
      { platform: 'groq', key: 'gsk_a' },
      { platform: 'groq', key: 'gsk_b' },
      { platform: 'google', key: 'AIza1' },
      { platform: 'google', key: 'AIza2' },
      { platform: 'google', key: 'AIza3' },
    ])
  })

  it('accepts a single string, {key,label} objects, aliases and keyless flags', () => {
    const r = parseBulkKeys(JSON.stringify({
      Mistral: 'm-1',
      gemini: [{ key: 'AIza9', label: 'perso' }],
      cloudflare: ['acc123:tok456'],
      kilo: true,
    }), PLATFORMS)
    expect(r.issues).toEqual([])
    expect(r.entries).toEqual([
      { platform: 'mistral', key: 'm-1' },
      { platform: 'google', key: 'AIza9', label: 'perso' },
      { platform: 'cloudflare', key: 'acc123:tok456' },
      { platform: 'kilo', key: '' },
    ])
  })

  it('reports unknown providers, empty and non-string keys, and drops duplicates', () => {
    const r = parseBulkKeys(JSON.stringify({
      groq: ['gsk_a', ' gsk_a ', '', 42],
      openai: ['sk-x'],
    }), PLATFORMS)
    expect(r.entries).toEqual([{ platform: 'groq', key: 'gsk_a' }])
    expect(r.duplicates).toBe(1)
    expect(r.issues.map(i => [i.where, i.code])).toEqual([
      ['groq[2]', 'emptyKey'], ['groq[3]', 'keyNotString'], ['openai', 'unknownProvider'],
    ])
    expect(r.issues[2].params).toEqual({ name: 'openai', count: 1 })
  })

  it('round-trips the template: empty / false entries are ignored, filled ones kept', () => {
    const template = JSON.parse(buildJsonTemplate(PLATFORMS))
    expect(template.groq).toEqual([])
    expect(template.kilo).toBe(false)
    expect(parseBulkKeys(JSON.stringify(template), PLATFORMS)).toEqual({ entries: [], issues: [], duplicates: 0 })
    template.groq = ['gsk_filled']
    template.kilo = true
    expect(parseBulkKeys(JSON.stringify(template), PLATFORMS).entries).toEqual([
      { platform: 'groq', key: 'gsk_filled' },
      { platform: 'kilo', key: '' },
    ])
  })

  it('accepts an array of {platform, key, label}', () => {
    const r = parseBulkKeys('[{"platform":"groq","key":"gsk_z","label":"L"}]', PLATFORMS)
    expect(r.entries).toEqual([{ platform: 'groq', key: 'gsk_z', label: 'L' }])
  })

  it('reports invalid JSON', () => {
    const r = parseBulkKeys('{"groq": [', PLATFORMS)
    expect(r.entries).toEqual([])
    expect(r.issues[0].code).toBe('invalidJson')
  })
})

describe('parseBulkKeys — text lines', () => {
  it('reads provider:key, CSV and .env lines, skipping comments', () => {
    const r = parseBulkKeys([
      '# my keys',
      'groq:gsk_1',
      'mistral, m-2, work account',
      'export HF_TOKEN="hf_3"',
      'CLOUDFLARE_API_TOKEN=acc:tok',
      'garbage',
    ].join('\n'), PLATFORMS)
    expect(r.entries).toEqual([
      { platform: 'groq', key: 'gsk_1' },
      { platform: 'mistral', key: 'm-2', label: 'work account' },
      { platform: 'huggingface', key: 'hf_3' },
      { platform: 'cloudflare', key: 'acc:tok' },
    ])
    expect(r.issues).toEqual([{ where: 'line 6', code: 'badLine' }])
  })
})

describe('helpers', () => {
  it('resolves .env-style names', () => {
    expect(resolvePlatform('GROQ_API_KEY', PLATFORMS)).toBe('groq')
    expect(resolvePlatform('GEMINI_KEY', PLATFORMS)).toBe('google')
    expect(resolvePlatform('Z.AI', PLATFORMS)).toBe('zhipu')
    expect(resolvePlatform('openai', PLATFORMS)).toBeNull()
  })

  it('lists aliases per provider', () => {
    expect(aliasesOf('google')).toEqual(['gemini', 'googleai', 'aistudio'])
    expect(aliasesOf('groq')).toEqual([])
  })

  it('never shows a full key in the preview', () => {
    expect(maskForPreview('gsk_abcdefghijklmnop')).toBe('gsk_…mnop')
    expect(maskForPreview('short')).toBe('sh…')
  })
})

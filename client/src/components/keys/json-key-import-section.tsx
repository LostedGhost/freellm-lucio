import { useMemo, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, ChevronRight, ExternalLink, FileUp } from 'lucide-react'
import { apiFetch } from '@/lib/api'
import { invalidateSearchQueries } from '@/lib/search'
import { toast } from '@/lib/toast'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { parseBulkKeys, maskForPreview, aliasesOf, buildJsonTemplate, type BulkKeyEntry, type BulkPlatformInfo } from '@/lib/bulk-keys'
import { useI18n } from '@/i18n'

interface BulkResultItem {
  index: number
  platform: string
  status: 'created' | 'skipped' | 'error'
  reason?: 'duplicate' | 'already_enabled'
  error?: string
}

interface BulkResponse {
  created: number
  skipped: number
  failed: number
  results: BulkResultItem[]
}

const EXAMPLE = `{
  "groq": ["gsk_first_key", "gsk_second_key"],
  "google": ["AIza_key_1", "AIza_key_2"],
  "mistral": [{ "key": "mistral_key", "label": "perso" }]
}`

type ReferencePlatform = BulkPlatformInfo & { label: string; url: string }

// Recognisable key shapes, shown in the on-page reference so users can tell
// which key goes under which JSON id. Only well-known public prefixes; the
// others are documented as free-form ("—").
const KEY_FORMATS: Record<string, string> = {
  google: 'AIza…',
  groq: 'gsk_…',
  cerebras: 'csk-…',
  nvidia: 'nvapi-…',
  openrouter: 'sk-or-v1-…',
  github: 'ghp_… / github_pat_…',
  huggingface: 'hf_…',
  cloudflare: '<accountId>:<apiToken>',
  zhipu: '<id>.<secret>',
  siliconflow: 'sk-…',
}

// On-page documentation of the JSON ids accepted by the bulk import.
function BulkKeyReference({ platforms }: { platforms: ReferencePlatform[] }) {
  const { t } = useI18n()
  return (
    <div className="space-y-2">
      <h3 className="text-xs font-medium">{t('keys.jsonImportDocTitle')}</h3>
      <p className="text-[11px] text-muted-foreground max-w-prose">{t('keys.jsonImportDocIntro')}</p>
      <div className="overflow-x-auto rounded-xl border">
        <table className="w-full text-xs">
          <thead className="text-muted-foreground">
            <tr>
              <th className="text-left font-normal px-3 py-1.5">{t('keys.jsonImportDocColId')}</th>
              <th className="text-left font-normal px-3 py-1.5">{t('keys.jsonImportDocColProvider')}</th>
              <th className="text-left font-normal px-3 py-1.5">{t('keys.jsonImportDocColFormat')}</th>
              <th className="text-left font-normal px-3 py-1.5">{t('keys.jsonImportDocColAliases')}</th>
              <th className="text-left font-normal px-3 py-1.5"><span className="sr-only">{t('keys.getApiKey')}</span></th>
            </tr>
          </thead>
          <tbody>
            {platforms.map(p => (
              <tr key={p.value} className="border-t align-top">
                <td className="px-3 py-1 font-mono whitespace-nowrap">"{p.value}"</td>
                <td className="px-3 py-1">{p.label}</td>
                <td className="px-3 py-1 font-mono text-muted-foreground whitespace-nowrap">
                  {p.keyless ? <span className="font-sans">{t('keys.jsonImportDocKeyless')}</span> : (KEY_FORMATS[p.value] ?? '—')}
                </td>
                <td className="px-3 py-1 font-mono text-muted-foreground">{aliasesOf(p.value).join(', ')}</td>
                <td className="px-3 py-1 whitespace-nowrap">
                  {p.url && (
                    <a href={p.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground">
                      {t('keys.getApiKey')}<ExternalLink className="size-3" />
                    </a>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul className="text-[11px] text-muted-foreground list-disc pl-4 space-y-0.5 max-w-prose">
        <li>{t('keys.jsonImportDocNoteList')}</li>
        <li>{t('keys.jsonImportDocNoteLabel')}</li>
        <li>{t('keys.jsonImportDocNoteCloudflare')}</li>
        <li>{t('keys.jsonImportDocNoteCustom')}</li>
      </ul>
    </div>
  )
}

// Keys never leave this component except in the POST body: no storage, no
// logging, masked in the preview, and the textarea opts out of autocomplete
// and spellcheck (which can ship text to a remote service in some browsers).
export function JsonKeyImportSection({ platforms }: { platforms: ReferencePlatform[] }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(true)
  const [text, setText] = useState('')
  const [result, setResult] = useState<{ response: BulkResponse; entries: BulkKeyEntry[] } | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const parsed = useMemo(() => parseBulkKeys(text, platforms), [text, platforms])
  const labelOf = (value: string) => platforms.find(p => p.value === value)?.label ?? value

  const perPlatform = useMemo(() => {
    const counts = new Map<string, number>()
    for (const e of parsed.entries) counts.set(e.platform, (counts.get(e.platform) ?? 0) + 1)
    return [...counts.entries()]
  }, [parsed.entries])

  const importKeys = useMutation({
    // The error is rendered inline under the button; no global toast as well.
    meta: { silenceToast: true },
    mutationFn: (entries: BulkKeyEntry[]) =>
      apiFetch<BulkResponse>('/api/keys/bulk', { method: 'POST', body: JSON.stringify({ keys: entries }) }),
    onSuccess: (response, entries) => {
      setResult({ response, entries })
      queryClient.invalidateQueries({ queryKey: ['keys'] })
      invalidateSearchQueries(queryClient)
      queryClient.invalidateQueries({ queryKey: ['health'] })
      queryClient.invalidateQueries({ queryKey: ['fallback'] })
      queryClient.invalidateQueries({ queryKey: ['keys-providers'] })
      // Clear the pasted secrets once everything was handled.
      if (response.failed === 0) setText('')
    },
  })

  async function loadFile(file: File | undefined) {
    if (!file) return
    if (file.size > 1_000_000) {
      toast.error(t('keys.jsonImportFileTooLarge'))
      return
    }
    setResult(null)
    setText(await file.text())
    if (fileRef.current) fileRef.current.value = ''
  }

  const canImport = parsed.entries.length > 0 && !importKeys.isPending

  return (
    <section>
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        className="flex items-center gap-1.5 text-sm font-medium mb-1"
        aria-expanded={open}
      >
        {open ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
        {t('keys.jsonImportTitle')}
      </button>
      <p className="text-xs text-muted-foreground mb-3 max-w-prose">{t('keys.jsonImportDescription')}</p>

      {open && (
        <div className="rounded-3xl border p-4 bg-card space-y-3">
          <Textarea
            value={text}
            onChange={e => { setText(e.target.value); setResult(null) }}
            placeholder={EXAMPLE}
            rows={8}
            spellCheck={false}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            className="font-mono text-xs min-h-40"
            aria-label={t('keys.jsonImportTitle')}
          />

          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileRef}
              type="file"
              accept=".json,.env,.txt,.csv,application/json,text/plain"
              className="hidden"
              onChange={e => loadFile(e.target.files?.[0])}
            />
            <Button type="button" variant="outline" size="sm" onClick={() => fileRef.current?.click()}>
              <FileUp className="size-3.5" />
              {t('keys.jsonImportLoadFile')}
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => { setText(EXAMPLE); setResult(null) }}>
              {t('keys.jsonImportInsertExample')}
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => { setText(buildJsonTemplate(platforms)); setResult(null) }}>
              {t('keys.jsonImportInsertTemplate')}
            </Button>
            <div className="flex-1" />
            <Button type="button" size="sm" disabled={!canImport} onClick={() => importKeys.mutate(parsed.entries)}>
              {importKeys.isPending ? t('keys.adding') : t('keys.jsonImportImport', { count: parsed.entries.length })}
            </Button>
          </div>

          <p className="text-[11px] text-muted-foreground">{t('keys.jsonImportFormatsHint')}</p>

          {text.trim() && !result && (
            <div className="space-y-2">
              {perPlatform.length > 0 && (
                <p className="text-xs">
                  {t('keys.jsonImportReady', { count: parsed.entries.length })}{' '}
                  <span className="text-muted-foreground">
                    ({perPlatform.map(([p, n]) => `${labelOf(p)} × ${n}`).join(', ')})
                  </span>
                  {parsed.duplicates > 0 && (
                    <span className="text-muted-foreground"> · {t('keys.jsonImportDuplicatesDropped', { count: parsed.duplicates })}</span>
                  )}
                </p>
              )}
              {parsed.issues.length > 0 && (
                <ul className="text-xs text-destructive space-y-0.5">
                  {parsed.issues.slice(0, 20).map((issue, i) => (
                    <li key={i}><span className="font-mono">{issue.where}</span> — {t(`keys.jsonImportIssue_${issue.code}`, issue.params)}</li>
                  ))}
                  {parsed.issues.length > 20 && <li>… +{parsed.issues.length - 20}</li>}
                </ul>
              )}
              {parsed.entries.length > 0 && (
                <div className="max-h-56 overflow-auto rounded-xl border">
                  <table className="w-full text-xs">
                    <thead className="text-muted-foreground sticky top-0 bg-card">
                      <tr>
                        <th className="text-left font-normal px-3 py-1.5">{t('keys.platform')}</th>
                        <th className="text-left font-normal px-3 py-1.5">{t('keys.customApiKey')}</th>
                        <th className="text-left font-normal px-3 py-1.5">{t('keys.label')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {parsed.entries.map((e, i) => (
                        <tr key={i} className="border-t">
                          <td className="px-3 py-1">{labelOf(e.platform)}</td>
                          <td className="px-3 py-1 font-mono">{maskForPreview(e.key)}</td>
                          <td className="px-3 py-1 text-muted-foreground">{e.label ?? ''}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {importKeys.isError && (
            <p className="text-destructive text-xs">{(importKeys.error as Error).message}</p>
          )}

          {result && (
            <div className="text-xs space-y-1">
              <p>
                <span className="text-emerald-600 dark:text-emerald-400">{t('keys.jsonImportCreated', { count: result.response.created })}</span>
                {' · '}
                <span className="text-muted-foreground">{t('keys.jsonImportSkipped', { count: result.response.skipped })}</span>
                {' · '}
                <span className={result.response.failed ? 'text-destructive' : 'text-muted-foreground'}>
                  {t('keys.jsonImportFailed', { count: result.response.failed })}
                </span>
              </p>
              <ul className="space-y-0.5">
                {result.response.results.filter(r => r.status !== 'created').map(r => {
                  const entry = result.entries[r.index]
                  const what = `${labelOf(r.platform)} ${maskForPreview(entry?.key ?? '')}`
                  return (
                    <li key={r.index} className={r.status === 'error' ? 'text-destructive' : 'text-muted-foreground'}>
                      <span className="font-mono">{what}</span> —{' '}
                      {r.status === 'error'
                        ? r.error
                        : r.reason === 'already_enabled' ? t('keys.jsonImportAlreadyEnabled') : t('keys.jsonImportAlreadyStored')}
                    </li>
                  )
                })}
              </ul>
            </div>
          )}

          <BulkKeyReference platforms={platforms} />
        </div>
      )}
    </section>
  )
}

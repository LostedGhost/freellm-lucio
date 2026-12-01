import { useId, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Plus, Trash2 } from 'lucide-react'
import { apiFetch } from '@/lib/api'
import { toast } from '@/lib/toast'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { useI18n } from '@/i18n'
import { isValidPersonaName, newPersona, textToVoices, voicesToText, type SpeechPersona, type SpeechPersonas as Personas } from '@/lib/speech-personas'

/** Models → Audio → Voices: named voices FreeLLM manages end to end. */
export function SpeechPersonasSection({ audioModelIds }: { audioModelIds: string[] }) {
  const { t } = useI18n()
  const { data } = useQuery<{ personas: Personas }>({
    queryKey: ['speech-personas'],
    queryFn: () => apiFetch('/api/settings/speech-personas'),
  })

  return (
    <section className="mt-10 space-y-4">
      <h2 className="text-sm font-medium">{t('models.speechVoicesHeading')}</h2>
      <p className="text-xs text-muted-foreground max-w-prose">{t('models.speechVoicesDesc')}</p>
      {/* Mounted once the saved personas are loaded, so the editor starts from them. */}
      {data && <SpeechPersonasEditor initial={data.personas} audioModelIds={audioModelIds} />}
    </section>
  )
}

function SpeechPersonasEditor({ initial, audioModelIds }: { initial: Personas; audioModelIds: string[] }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [draft, setDraft] = useState<Personas>(initial)
  const [voiceText, setVoiceText] = useState<Record<string, string>>(
    () => Object.fromEntries(Object.entries(initial).map(([n, p]) => [n, voicesToText(p.voices)])),
  )
  const [newName, setNewName] = useState('')
  const baseId = useId()

  const save = useMutation({
    meta: { silenceToast: true },
    mutationFn: (personas: Personas) =>
      apiFetch<{ personas: Personas }>('/api/settings/speech-personas', { method: 'PUT', body: JSON.stringify({ personas }) }),
    onSuccess: (res) => {
      queryClient.setQueryData(['speech-personas'], res)
      setDraft(res.personas)
      toast.success(t('models.speechVoicesSaved'))
    },
  })

  const personas = draft
  const names = Object.keys(personas).sort()
  const update = (name: string, patch: Partial<SpeechPersona>) =>
    setDraft({ ...personas, [name]: { ...personas[name]!, ...patch } })
  const remove = (name: string) => {
    const next = { ...personas }
    delete next[name]
    setDraft(next)
  }
  const add = () => {
    const name = newName.trim().toLowerCase()
    if (!isValidPersonaName(name, personas)) return
    setDraft({ ...personas, [name]: newPersona(audioModelIds[0] ?? '') })
    setVoiceText({ ...voiceText, [name]: '' })
    setNewName('')
  }
  const submit = () => {
    const out: Personas = {}
    for (const name of names) {
      const p = personas[name]!
      out[name] = {
        ...p,
        voices: textToVoices(voiceText[name] ?? ''),
        language: p.language?.trim() || undefined,
        responseFormat: p.responseFormat?.trim() || undefined,
        fallbackModel: p.fallbackModel?.trim() || null,
      }
    }
    save.mutate(out)
  }
  const nameValid = isValidPersonaName(newName.trim().toLowerCase(), personas)

  return (
    <>
      <datalist id="speech-audio-models">
        {audioModelIds.map(id => <option key={id} value={id} />)}
      </datalist>
      <datalist id="speech-fallback-models">
        <option value="auto" />
        {audioModelIds.map(id => <option key={id} value={id} />)}
      </datalist>

      {(
        <div className="space-y-4">
          {names.length === 0 && <p className="text-xs text-muted-foreground">{t('models.speechVoicesEmpty')}</p>}
          {names.map(name => {
            const p = personas[name]!
            const fid = `${baseId}-${name.replace(/[^a-z0-9_-]/g, '_')}`
            return (
              <div key={name} className="rounded-3xl border bg-card p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Switch checked={p.enabled} onCheckedChange={v => update(name, { enabled: v })} aria-label={t('models.speechVoicesEnabled')} />
                    <code className="font-mono text-sm">{name}</code>
                  </div>
                  <Button type="button" variant="ghost" size="sm" onClick={() => remove(name)}>
                    <Trash2 className="size-3.5" />{t('models.speechVoicesDelete')}
                  </Button>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor={`${fid}-model`} className="text-xs">{t('models.speechVoicesModel')}</Label>
                    <Input id={`${fid}-model`} list="speech-audio-models" value={p.model} onChange={e => update(name, { model: e.target.value })} className="font-mono text-xs" />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={`${fid}-default`} className="text-xs">{t('models.speechVoicesDefaultVoice')}</Label>
                    <Input id={`${fid}-default`} value={p.defaultVoice} onChange={e => update(name, { defaultVoice: e.target.value })} className="font-mono text-xs" />
                  </div>
                  <div className="space-y-1.5 sm:col-span-2">
                    <Label htmlFor={`${fid}-moods`} className="text-xs">{t('models.speechVoicesMoods')}</Label>
                    <Textarea
                      id={`${fid}-moods`}
                      value={voiceText[name] ?? ''}
                      onChange={e => setVoiceText({ ...voiceText, [name]: e.target.value })}
                      placeholder={'joyeuse = profil-joyeux\ncalme = profil-calme'}
                      rows={3}
                      spellCheck={false}
                      className="font-mono text-xs"
                    />
                    <p className="text-[11px] text-muted-foreground">{t('models.speechVoicesMoodsHint')}</p>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={`${fid}-lang`} className="text-xs">{t('models.speechVoicesLanguage')}</Label>
                    <Input id={`${fid}-lang`} value={p.language ?? ''} onChange={e => update(name, { language: e.target.value })} placeholder="fr" className="font-mono text-xs" />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={`${fid}-format`} className="text-xs">{t('models.speechVoicesFormat')}</Label>
                    <Input id={`${fid}-format`} value={p.responseFormat ?? ''} onChange={e => update(name, { responseFormat: e.target.value })} placeholder="mp3" className="font-mono text-xs" />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={`${fid}-chunk`} className="text-xs">{t('models.speechVoicesChunk')}</Label>
                    <Input id={`${fid}-chunk`} type="number" min={0} value={p.chunkChars} onChange={e => update(name, { chunkChars: Math.max(0, Number(e.target.value) || 0) })} />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={`${fid}-timeout`} className="text-xs">{t('models.speechVoicesTimeout')}</Label>
                    <Input id={`${fid}-timeout`} type="number" min={5} max={1800} value={p.timeoutSeconds} onChange={e => update(name, { timeoutSeconds: Number(e.target.value) || 60 })} />
                  </div>
                  <div className="space-y-1.5 sm:col-span-2">
                    <Label htmlFor={`${fid}-fallback`} className="text-xs">{t('models.speechVoicesFallback')}</Label>
                    <Input id={`${fid}-fallback`} list="speech-fallback-models" value={p.fallbackModel ?? ''} onChange={e => update(name, { fallbackModel: e.target.value })} placeholder={t('models.speechVoicesNoFallback')} className="font-mono text-xs" />
                  </div>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  {t('models.speechVoicesUsage')}{' '}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono">
                    {`POST /v1/audio/speech {"model": "${name}", "voice": "${Object.keys(textToVoices(voiceText[name] ?? ''))[0] ?? p.defaultVoice}", "input": "…"}`}
                  </code>
                </p>
              </div>
            )
          })}

          <div className="flex flex-wrap items-end gap-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${baseId}-new`} className="text-xs">{t('models.speechVoicesNewName')}</Label>
              <Input id={`${baseId}-new`} value={newName} onChange={e => setNewName(e.target.value)} placeholder="drea" className="w-[200px] font-mono text-xs"
                onKeyDown={e => { if (e.key === 'Enter') add() }} />
            </div>
            <Button type="button" variant="outline" size="sm" onClick={add} disabled={!nameValid}>
              <Plus className="size-3.5" />{t('models.speechVoicesAdd')}
            </Button>
            <div className="flex-1" />
            <Button type="button" size="sm" onClick={submit} disabled={save.isPending}>
              {save.isPending ? t('models.speechVoicesSaving') : t('models.speechVoicesSave')}
            </Button>
          </div>
          {save.isError && <p className="text-xs text-destructive">{(save.error as Error).message}</p>}
        </div>
      )}
    </>
  )
}

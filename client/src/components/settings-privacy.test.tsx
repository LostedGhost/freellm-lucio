// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nProvider } from '@/i18n'
import { ThemeProvider } from '@/theme'
import { SettingsDialog } from './settings-dialog'

// Settings → Privacy: provider data policies behind the `auto_free` router
// (server/src/services/data-policy.ts). The server owns the verdicts; the
// section shows them, saves the auto_free level, and only lists providers that
// have a key unless asked for all of them.

let root: Root
let container: HTMLDivElement

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  window.matchMedia = window.matchMedia ?? (() => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  vi.unstubAllGlobals()
  container.remove()
  document.body.innerHTML = ''
})

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

async function waitFor(assertion: () => void, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  let lastErr: unknown
  while (Date.now() < deadline) {
    await act(async () => { await new Promise(r => setTimeout(r, 10)) })
    try {
      assertion()
      return
    } catch (err) {
      lastErr = err
    }
  }
  throw lastErr
}

const PLATFORMS = [
  {
    platform: 'groq', name: 'Groq', override: null, effective: 'no_training', eligible: true, inCatalog: true, hasKey: true,
    builtin: { policy: 'no_training', retention: 'Not retained by default.', source: 'https://console.groq.com/docs/your-data', reviewed: '2026-12-10' },
  },
  {
    platform: 'google', name: 'Google AI Studio', override: null, effective: 'trains', eligible: false, inCatalog: true, hasKey: true,
    builtin: { policy: 'trains', retention: 'Unpaid: retained.', source: 'https://ai.google.dev/gemini-api/terms', reviewed: '2026-12-10' },
  },
  {
    platform: 'navy', name: 'NavyAI', override: null, effective: 'unknown', eligible: false, inCatalog: true, hasKey: false,
    builtin: null,
  },
]

describe('SettingsDialog: Privacy section', () => {
  it('lists keyed providers with their verdict and saves the auto_free level', async () => {
    let level = 'no_training'
    const levelPuts: unknown[] = []

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/settings/data-policy/level') && init?.method === 'PUT') {
        const parsed = JSON.parse(String(init.body))
        levelPuts.push(parsed)
        level = parsed.level
        return json({ level })
      }
      if (url.endsWith('/api/settings/data-policy')) return json({ level, platforms: PLATFORMS })
      return json({}, 200)
    }))

    act(() => root.render(
      <ThemeProvider>
        <I18nProvider initialLocale="en">
          <SettingsDialog open onOpenChange={() => {}} />
        </I18nProvider>
      </ThemeProvider>,
    ))

    const privacyTab = () => [...document.querySelectorAll<HTMLButtonElement>('nav button')].find(b => b.textContent === 'Privacy')
    await waitFor(() => expect(privacyTab()).toBeTruthy())
    await act(async () => { privacyTab()!.click() })

    await waitFor(() => {
      expect(document.body.textContent).toContain('1 of 2 providers with a key can serve auto_free.')
      expect(document.body.textContent).toContain('Groq')
      expect(document.body.textContent).toContain('Google AI Studio')
      expect(document.body.textContent).toContain('Trains on data')
    })
    // No key → hidden until "show all".
    expect(document.body.textContent).not.toContain('NavyAI')
    const source = document.querySelector<HTMLAnchorElement>('a[href="https://console.groq.com/docs/your-data"]')
    expect(source?.getAttribute('rel')).toContain('noopener')

    const strict = [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(b => b.textContent === 'Zero retention')!
    await act(async () => { strict.click() })
    await waitFor(() => {
      expect(levelPuts).toEqual([{ level: 'zero_retention' }])
      expect(strict.getAttribute('aria-checked')).toBe('true')
    })

    const showAll = document.querySelector<HTMLElement>('[role="switch"][aria-label="Show providers without a key"]')!
    await act(async () => { showAll.click() })
    await waitFor(() => {
      expect(document.body.textContent).toContain('NavyAI')
      expect(document.body.textContent).toContain('Not reviewed: excluded from auto_free until you set a policy.')
    })
  })
})

import { readdirSync, readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { relTime } from '../src/ui/html.js'
import {
  EN,
  LANGUAGES,
  language,
  type MessageId,
  missingKeys,
  t,
  useLanguage,
} from '../src/ui/messages.js'
import { SECTIONS } from '../src/ui/settings.js'
import { Harness, openLink, waitFor } from './harness.js'

// Acceptance 31 (PLAN 5.27): themes and translations.

const web = new URL('../web/', import.meta.url)
const ui = new URL('../src/ui/', import.meta.url)
const read = (url: URL) => readFileSync(url, 'utf8')

// A colour value written out: hex, a colour function, or a named colour.
const COLOUR =
  /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(|(?<![\w-])(?:black|white|red|green|blue|gray|grey|silver|orange|yellow|purple|pink|teal|navy)(?![\w-])/i

const withoutComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '')

describe('themes (acceptance 31a): every colour comes from the tokens file', () => {
  it('uses the brand palette of docs/brand, value for value', () => {
    const primitives = (css: string) =>
      new Map([...css.matchAll(/(--fm-[\w-]+):\s*(#[0-9a-f]{6});/gi)].map((m) => [m[1], m[2]]))
    const brand = primitives(read(new URL('../../../docs/brand/palette.css', import.meta.url)))
    const ours = primitives(read(new URL('tokens.css', web)))
    expect(brand.size).toBeGreaterThan(30)
    expect(Object.fromEntries(ours)).toEqual(Object.fromEntries(brand))
    // The font and the icons are the brand's too.
    expect(read(new URL('tokens.css', web))).toMatch(/--fm-font:\s*"Geologica"/)
    expect(read(new URL('tokens.css', web))).toMatch(/--font:\s*var\(--fm-font\)/)
    expect(read(new URL('icon.svg', web))).toBe(
      read(new URL('../../../docs/brand/logos/favicon.svg', import.meta.url)),
    )
  })

  it('has no colour value in any stylesheet but tokens.css', () => {
    for (const file of readdirSync(web).filter((name) => name.endsWith('.css'))) {
      if (file === 'tokens.css') continue
      const lines = withoutComments(read(new URL(file, web))).split('\n')
      const found = lines.filter((line) => COLOUR.test(line))
      expect(found, file).toEqual([])
    }
  })

  it('has no inline style or colour in the screens and the page script', () => {
    const sources = [
      ...readdirSync(ui)
        .filter((name) => name.endsWith('.ts') && !name.startsWith('messages'))
        .map((name) => [name, read(new URL(name, ui))] as const),
      ['app.js', read(new URL('app.js', web))] as const,
    ]
    for (const [name, source] of sources) {
      expect(source, name).not.toMatch(/\sstyle=|<style|\.style\.(?:color|background)/)
      // Only the browser's address-bar colour may be written in markup (not a style).
      const lines = source.split('\n').filter((line) => !line.includes('name="theme-color"'))
      expect(
        lines.filter((line) => /#[0-9a-f]{6}\b|\brgba?\(/i.test(line)),
        name,
      ).toEqual([])
    }
  })

  it('defines every token the stylesheets use, for both light and dark', () => {
    const tokens = read(new URL('tokens.css', web))
    const defined = new Set([...tokens.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]))
    for (const file of ['style.css', 'app.css']) {
      const css = read(new URL(file, web))
      for (const m of css.matchAll(/(--[\w-]+)\s*:/g)) defined.add(m[1])
      const used = [...css.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1] as string)
      expect(
        used.filter((name) => !defined.has(name)),
        file,
      ).toEqual([])
    }
    // Light and dark are each one switch on the root; neither is left to chance.
    expect(tokens).toContain('color-scheme: light dark')
    expect(tokens).toMatch(/\[data-theme="light"\]\s*\{\s*color-scheme: light;/)
    expect(tokens).toMatch(/\[data-theme="dark"\]\s*\{\s*color-scheme: dark;/)
    // A surface colour that is the same in both themes would be one theme's afterthought.
    for (const name of [
      '--bg',
      '--rail',
      '--surface',
      '--raised',
      '--line',
      '--text',
      '--text-2',
    ]) {
      // Each role points at a brand token that has a light and a dark value.
      const brand = new RegExp(`${name}: var\\((--fm-[\\w-]+)\\)`).exec(tokens)?.[1]
      expect(brand, name).toBeDefined()
      expect(tokens, name).toMatch(new RegExp(`${brand}: light-dark\\(`))
    }
  })
})

let h: Harness
afterEach(() => {
  useLanguage('en')
  return h?.close()
})

const url = (path: string) => `${h.conductor.web.url}${path}`

async function signIn(): Promise<{ cookie: string; csrf: string }> {
  const id = await h.surface.say('/web')
  const reply = await waitFor(
    () => h.surface.sent.find((message) => message.replyTo === id),
    'the sign-in link',
  )
  const opened = await openLink(/(http:\/\/\S+)/.exec(reply.text)?.[1] as string)
  const cookie = (opened.headers.get('set-cookie') ?? '').split(';')[0] as string
  const page = await (await fetch(url('/fleet'), { headers: { cookie } })).text()
  return { cookie, csrf: /<meta name="csrf" content="([^"]+)">/.exec(page)?.[1] as string }
}

const page = async (path: string, cookie: string) =>
  (await fetch(url(path), { headers: { cookie } })).text()

const post = async (path: string, body: object, auth: { cookie: string; csrf: string }) =>
  fetch(url(path), {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: auth.cookie, 'x-csrf-token': auth.csrf },
    body: JSON.stringify(body),
  })

const SCREENS = [
  '/',
  '/chats',
  '/waiting',
  '/projects',
  '/fleet',
  '/fleet/add',
  '/nodes/alpha',
  '/artifacts',
  '/audit',
  ...SECTIONS.map(([id]) => `/settings/${id}`),
]

describe('themes (acceptance 31a, 31b): the choice is saved per operator', () => {
  it('renders every screen in the chosen theme, keeps it, and only for that operator', async () => {
    h = await Harness.start()
    await h.addNode('alpha')
    await h.pair()
    await h.heard(/Paired/)
    const auth = await signIn()

    // Nothing chosen: the system decides, and the picker says so.
    const general = await page('/settings/general', auth.cookie)
    expect(general).not.toContain('data-theme="')
    expect(general).toMatch(/data-theme-set="system" aria-pressed="true"/)

    for (const theme of ['dark', 'light'] as const) {
      expect((await post('/api/theme', { theme }, auth)).status).toBe(200)
      for (const path of SCREENS) {
        const html = await page(path, auth.cookie)
        expect(html, `${theme} ${path}`).toMatch(
          new RegExp(`<html lang="en" dir="ltr" data-theme="${theme}">`),
        )
        expect(html, path).toContain('<link rel="stylesheet" href="/assets/tokens.css">')
        // The browser's address bar takes the chosen theme's colour, not the system's.
        expect(html, path).toContain(`data-scheme="${theme}" media="all"`)
        expect(html, path).toContain(
          `data-scheme="${theme === 'dark' ? 'light' : 'dark'}" media="not all"`,
        )
      }
      expect(await page('/settings/general', auth.cookie)).toMatch(
        new RegExp(`data-theme-set="${theme}" aria-pressed="true"`),
      )
    }
    expect(h.conductor.store.theme('nobody-else')).toBe('system')
    expect(h.conductor.store.auditRows({ action: 'web.theme' })).toHaveLength(2)

    // Back to the system.
    expect((await post('/api/theme', { theme: 'system' }, auth)).status).toBe(200)
    const system = await page('/fleet', auth.cookie)
    expect(system).not.toContain('data-theme="')
    expect(system).toContain('data-scheme="dark" media="(prefers-color-scheme: dark)"')

    // Only the three themes, and only with the session's anti-forgery token.
    expect((await post('/api/theme', { theme: 'neon' }, auth)).status).toBe(400)
    expect((await post('/api/theme', { theme: 'dark' }, { ...auth, csrf: 'forged' })).status).toBe(
      403,
    )
    expect(h.conductor.store.theme(operatorOf(h))).toBe('system')
  })

  it('keeps the choice across a restart of the conductor', async () => {
    h = await Harness.start()
    await h.pair()
    await h.heard(/Paired/)
    const auth = await signIn()
    await post('/api/theme', { theme: 'dark' }, auth)
    const operator = operatorOf(h)
    const conductor = await h.restartConductor()
    expect(conductor.store.theme(operator)).toBe('dark')
  })
})

const operatorOf = (harness: Harness): string =>
  harness.conductor.store.operators()[0]?.id as string

describe('translations (acceptance 31c)', () => {
  const ids = Object.keys(EN) as MessageId[]
  const holes = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()

  it('ships English, Brazilian Portuguese and Spanish', () => {
    expect(Object.keys(LANGUAGES).sort()).toEqual(['en', 'es', 'pt-BR'])
  })

  for (const lang of ['pt-BR', 'es']) {
    it(`${lang} has every catalogue key, with the same placeholders, and no stray keys`, () => {
      expect(missingKeys(lang)).toEqual([])
      const catalogue = LANGUAGES[lang] as Record<string, string>
      expect(Object.keys(catalogue).filter((id) => !(id in EN))).toEqual([])
      const wrong = ids.filter((id) => holes(catalogue[id] ?? '').join() !== holes(EN[id]).join())
      expect(wrong).toEqual([])
      // Translated, not copied: most strings differ from the English.
      const same = ids.filter((id) => catalogue[id] === EN[id])
      expect(same.length).toBeLessThan(ids.length / 5)
    })
  }

  it('falls back to English for a key a language lacks, and for a language not shipped', () => {
    const catalogue = LANGUAGES['pt-BR'] as Record<string, string>
    const kept = catalogue['nav.fleet']
    try {
      delete catalogue['nav.fleet']
      useLanguage('pt-BR')
      expect(language()).toBe('pt-BR')
      expect(missingKeys('pt-BR')).toEqual(['nav.fleet'])
      expect(t('nav.fleet')).toBe(EN['nav.fleet'])
      expect(t('nav.settings')).toBe(catalogue['nav.settings'])
      expect(t('nav.nodesOnline', { online: 1, total: 2 })).not.toContain('{')
    } finally {
      catalogue['nav.fleet'] = kept as string
    }
    useLanguage('fr')
    expect(language()).toBe('en')
    expect(t('nav.settings')).toBe(EN['nav.settings'])
  })

  it('shows the screens in the language picked in the settings', async () => {
    h = await Harness.start()
    await h.pair()
    await h.heard(/Paired/)
    const auth = await signIn()
    expect((await post('/api/settings', { key: 'ui.language', value: 'es' }, auth)).status).toBe(
      200,
    )
    const html = await page('/settings/general', auth.cookie)
    expect(html).toContain('<html lang="es" dir="ltr">')
    expect(html).toContain(`>${LANGUAGES.es?.['nav.settings']}<`)
    expect(html).toMatch(/<option value="pt-BR"/)
    // The page script's strings follow too.
    expect(html).toContain(LANGUAGES.es?.['client.themeFailed']?.replace('{error}', '') ?? 'x')
    expect((await post('/api/settings', { key: 'ui.language', value: 'fr' }, auth)).status).toBe(
      400,
    )
  })

  it('says a loop state as a dot and a word in the language picked', async () => {
    h = await Harness.start()
    await h.pair()
    await h.heard(/Paired/)
    const auth = await signIn()
    // A task in the project, so the project exists.
    h.conductor.threads.open(
      { title: 'Fix the date tests', prompt: '!echo x', project: 'website' },
      { actor: 'operator' },
    )
    h.conductor.store.addLoop({
      id: 'l1',
      name: 'nightly-tests',
      project: 'website',
      queueJson: '[]',
      scopeJson: '{}',
      budgetJson: '{}',
      reportAt: '18:00',
      state: 'backoff',
      createdBy: 'operator',
    })
    for (const [language, word] of [
      ['en', 'Backing off'],
      ['pt-BR', 'Em espera'],
    ] as const) {
      await post('/api/settings', { key: 'ui.language', value: language }, auth)
      for (const path of ['/', '/projects/website']) {
        const html = await page(path, auth.cookie)
        expect(html, path).toContain(
          `<span class="sdot sdot--wait" aria-hidden="true"></span>${word}`,
        )
        expect(html, path).not.toContain('backoff<')
      }
    }
  })

  it('links a loop that waits to its project page, names who paused it, and says counts of one in the singular', async () => {
    h = await Harness.start({ config: { continuous: { enabled: true } } })
    const node = await h.addNode('alpha')
    await h.pair()
    await h.heard(/Paired/)
    await h.allow(node, 'personal-account', {
      policy: { master: { spawnWorkers: true, maxWorkers: 4, adapters: ['fake'], loops: true } },
    })
    const auth = await signIn()
    // The account's one worker is busy, so the loop waits and spawns nothing.
    h.conductor.threads.open(
      { title: 'Long job', prompt: '!sleep 60000', project: 'website' },
      { actor: 'operator' },
    )
    await waitFor(() => node.supervisor.size === 1, 'the long job')
    expect(await page('/projects', auth.cookie)).toContain('>1 project<')
    h.conductor.loops.start(
      { name: 'api-sweep', project: 'api', queue: { kind: 'list' }, tasks: ['!echo x'] },
      { actor: 'operator', operator: true },
    )
    const home = await page('/', auth.cookie)
    expect(home).toContain('href="/projects/api"')
    expect((await fetch(url('/projects/api'), { headers: { cookie: auth.cookie } })).status).toBe(
      200,
    )
    expect(await page('/projects', auth.cookie)).toContain('>2 projects<')
    // With nodes enrolled the empty master chat offers another node, not a first one.
    expect(home).toContain('Add a node')
    expect(home).not.toContain('Add my first node')
    // A loop paused from the chat names the operator, not their internal id.
    await h.surface.say('/pause api-sweep')
    await waitFor(() => h.conductor.store.loop('api-sweep')?.state === 'paused', 'the pause')
    const api = await page('/projects/api', auth.cookie)
    expect(api).toContain('paused by the operator')
    // One loop: the section is "Loop"; the project's name keeps the phone header (an icon button).
    expect(api).toMatch(/<h2[^>]*>Loop<\/h2>/)
    expect(api).toContain('class="ibtn only-phone" href="/?project=api"')
    for (const [language, one] of [
      ['en', '1 day ago'],
      ['pt-BR', 'há 1 dia'],
      ['es', 'hace 1 día'],
    ] as const) {
      useLanguage(language)
      expect(relTime(Date.now() - 86_400_000)).toBe(one)
    }
    useLanguage('en')
  })
})

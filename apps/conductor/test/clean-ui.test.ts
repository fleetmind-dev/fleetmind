import { readFileSync } from 'node:fs'
import { createContext, runInContext } from 'node:vm'
import { afterEach, describe, expect, it } from 'vitest'
import { level } from '../src/ui/usage.js'
import { Harness, openLink, type TestNode, waitFor } from './harness.js'

/** Acceptance 33: the clean design, the usage meter and the account usage page (PLAN 5.18, 5.24). */

let h: Harness
let alpha: TestNode
afterEach(() => h?.close())

const url = (path: string) => `${h.conductor.web.url}${path}`
const page = async (path: string, cookie: string) =>
  (await fetch(url(path), { headers: { cookie } })).text()

async function start(): Promise<string> {
  h = await Harness.start()
  alpha = await h.addNode('alpha')
  await h.allow(alpha, 'personal-account')
  await h.allow(alpha, 'spare-account')
  await h.pair()
  await h.heard(/Paired/)
  const id = await h.surface.say('/web')
  const reply = await waitFor(
    () => h.surface.sent.find((message) => message.replyTo === id),
    'the sign-in link',
  )
  const opened = await openLink(/(http:\/\/\S+)/.exec(reply.text)?.[1] as string)
  return (opened.headers.get('set-cookie') ?? '').split(';')[0] as string
}

async function run(prompt: string, account: string) {
  const spawned = h.conductor.workers.spawn({ prompt, spawnedBy: 'test', node: 'alpha', account })
  if (!spawned.ok) throw new Error(spawned.message)
  await waitFor(() => {
    const state = h.conductor.store.worker(spawned.workerId)?.state
    return state !== 'starting' && state !== 'running'
  }, 'the worker to end')
}

describe('clean design (acceptance 33 a)', () => {
  it('ships the clean stylesheet: no badge on an avatar, a state is a dot beside its word', async () => {
    const css = readFileSync(new URL('../web/style.css', import.meta.url), 'utf8')
    expect(css).toContain('.sdot--run')
    expect(css).toContain('.av--master')
    expect(css).not.toMatch(/\.av__st\b|\.a-violet\b/)
    // A tabular number in a table cell is not drawn as the settings number stepper.
    expect(css).not.toMatch(/^\.num \{[^}]*inline-flex/m)
    const cookie = await start()
    for (const path of ['/', '/fleet', '/nodes/alpha', '/settings/accounts']) {
      const text = await page(path, cookie)
      expect(text, path).not.toContain('av__st')
      // A state badge is a dot and a word, with no icon in it.
      expect(text, path).not.toMatch(/class="badge[^"]*"><svg/)
      // One accent: no per-machine colour.
      expect(text, path).not.toMatch(/\ba-(?:violet|orange|teal|rose|master)\b/)
    }
    expect(await page('/fleet', cookie)).toMatch(
      /<span class="badge badge--ok"><span class="sdot sdot--ok" aria-hidden="true"><\/span>Online/,
    )
  })
})

describe('usage meter (acceptance 33 b)', () => {
  it('is calm below 75 %, amber from 75 % and red from 90 %', () => {
    expect([0, 74.9, 75, 89.9, 90, 100].map(level)).toEqual([
      'ok',
      'ok',
      'warn',
      'warn',
      'bad',
      'bad',
    ])
  })

  it('ends the chat list and the settings menu with one meter per account', async () => {
    const cookie = await start()
    const reset = Date.now() + 2 * 3_600_000
    await run(`!limits session=38@${reset} weekly=93`, 'personal-account')
    for (const path of ['/', '/settings/general']) {
      const text = await page(path, cookie)
      const nav = /<nav class="usage__list"[\s\S]*?<\/nav>/.exec(text)?.[0] ?? ''
      // The tightest window first, in the colour of its level, with a note for screen readers.
      expect(nav, path).toMatch(
        /href="\/usage\/personal-account"[\s\S]*?use__pct--bad">93% weekly<span class="sr">, near the limit<\/span>/,
      )
      expect(nav, path).toMatch(/ubar--bad/)
      expect(nav, path).toContain('session 38%')
      // An account with no report says so, with no number.
      expect(nav, path).toMatch(
        /href="\/usage\/spare-account"[\s\S]*?ubar--none[\s\S]*?Usage unknown · not reported/,
      )
    }
    // The reset of the window shown first, when the provider gave one.
    await run(`!limits weekly=10 session=60@${reset}`, 'personal-account')
    const text = await page('/', cookie)
    expect(text).toMatch(/use__pct--ok">60% session<\/span>[\s\S]*?Resets \d\d:\d\d · weekly 10%/)
  })
})

describe('account usage page (acceptance 33 c)', () => {
  it('shows each window with its reset and source, the nodes and who uses it now', async () => {
    const cookie = await start()
    const reset = Date.now() + 3 * 86_400_000
    await run(`!limits weekly=91@${reset}`, 'personal-account')
    // A chat on the account, with its task running (one worker per account by default).
    const thread = h.conductor.threads.open(
      {
        title: 'Rename the build step',
        prompt: '!hang',
        node: 'alpha',
        account: 'personal-account',
      },
      { actor: 'operator' },
    )
    await waitFor(
      () =>
        h.conductor.store.activeWorkers({ accountId: 'personal-account' })[0]?.state === 'running',
      'the worker to run',
    )
    const text = await page('/usage/personal-account', cookie)
    expect(text).toContain(`href="/chats/task/${h.conductor.threads.tag(thread)}"`)
    expect(text).toMatch(/Rename the build step[\s\S]*?Running · alpha/)
    expect(text).toContain('Weekly window at 91%, resets')
    expect(text).toMatch(/<b class="use__pct--bad">91%<\/b>/)
    expect(text).toMatch(/Source: alpha, read /)
    expect(text).toMatch(/<span class="list__t">alpha<\/span>/)
    expect(text).toContain('Workers and chats on it now')
    expect(text).not.toContain('No worker is using this account right now.')
    // Today's peak is kept for the history.
    expect(text).toMatch(/Last 7 days[\s\S]*?uhist[\s\S]*?91%/)
    // An account with no report: said in words, no meter.
    const unknown = await page('/usage/spare-account', cookie)
    expect(unknown).toContain('Usage unknown')
    const main = /<main[\s\S]*<\/main>/.exec(unknown)?.[0] ?? ''
    expect(main).toContain('Usage unknown')
    expect(main).not.toMatch(/<progress class="ubar/)
    expect(await (await fetch(url('/usage/nobody'), { headers: { cookie } })).status).toBe(404)
    // (d) No credential value on it: the secret canary test in web.test.ts reads this page too.
  })
})

describe('collapsed usage meter and one search (acceptance 33 e)', () => {
  it('shows one row with the tightest window, opens on demand and keeps the choice', async () => {
    const cookie = await start()
    const csrf = /<meta name="csrf" content="([^"]+)">/.exec(
      await page('/fleet', cookie),
    )?.[1] as string
    await run('!limits session=38 weekly=93', 'personal-account')
    const closed = await page('/', cookie)
    // Closed by default: one summary row with the worst account's level and percent.
    expect(closed).toMatch(
      /<details class="usage"><summary class="usage__sum"><span class="usage__dot usage__dot--bad" aria-hidden="true"><\/span><span>Usage<\/span><span class="use__pct use__pct--bad">93%/,
    )
    expect(closed).not.toMatch(/<details class="usage" open>/)
    // No jump row at the bottom of the sidebar; the top search does that job, with Command K.
    expect(closed).not.toMatch(/class="jump"|Jump to a chat/)
    expect(closed).toMatch(
      /placeholder="Chats, projects, nodes" aria-keyshortcuts="Meta\+K Control\+K"/,
    )
    const save = (open: boolean, token = csrf) =>
      fetch(url('/api/usage-open'), {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': token },
        body: JSON.stringify({ open }),
      })
    expect((await save(true)).status).toBe(200)
    for (const path of ['/', '/settings/general', '/usage/personal-account'])
      expect(await page(path, cookie), path).toMatch(/<details class="usage" open>/)
    // Kept per operator: another operator's sidebar stays closed.
    expect(h.conductor.store.usageOpen('nobody-else')).toBe(false)
    expect((await save(false, 'forged')).status).toBe(403)
    expect(await page('/', cookie)).toMatch(/<details class="usage" open>/)
    expect((await save(false)).status).toBe(200)
    expect(await page('/', cookie)).not.toMatch(/<details class="usage" open>/)
  })

  it('finds nodes by name from the same search field', async () => {
    const cookie = await start()
    const side = async (q: string) =>
      /<aside class="side"[\s\S]*?<\/aside>/.exec(await page(`/?q=${q}`, cookie))?.[0] ?? ''
    expect(await side('alp')).toContain('href="/chats/node/alpha"')
    expect(await side('nothing-matches')).not.toContain('href="/chats/node/alpha"')
  })

  it('finds tasks by their title and by their project from the same field', async () => {
    const cookie = await start()
    await h.conductor.commands.run('project new website', { via: 'cli', actor: 'cli' })
    h.conductor.store.addThread({
      id: 'th-login',
      title: 'Fix the login form',
      project: 'website',
      requestJson: '{}',
    })
    h.conductor.store.addThread({ id: 'th-docs', title: 'Tidy the docs', requestJson: '{}' })
    // Waiting on the operator, so the sweep does not try to start them.
    for (const id of ['th-login', 'th-docs'])
      h.conductor.store.setThread(id, { state: 'waiting_owner' })
    const side = async (q: string) =>
      /<aside class="side"[\s\S]*?<\/aside>/.exec(await page(`/?q=${q}`, cookie))?.[0] ?? ''
    const shown = (html: string) =>
      ['Fix the login form', 'Tidy the docs'].filter((t) => html.includes(t))
    expect(shown(await side(''))).toEqual(['Fix the login form', 'Tidy the docs'])
    expect(shown(await side('LOGIN'))).toEqual(['Fix the login form'])
    expect(shown(await side('websi'))).toEqual(['Fix the login form'])
    expect(shown(await side('tidy'))).toEqual(['Tidy the docs'])
    expect(shown(await side('nothing-matches'))).toEqual([])
  })

  it('Command K and Control K put the cursor in the search field', () => {
    // The page script, run against a stand-in document: the key focuses and selects the field.
    const listeners: Record<string, (event: unknown) => void> = {}
    const input = {
      focused: 0,
      selected: 0,
      focus() {
        this.focused++
      },
      select() {
        this.selected++
      },
    }
    const document = {
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        listeners[type] = fn
      },
      querySelector: (selector: string) =>
        selector === '.side .search input[type="search"]' ? input : null,
    }
    const context = createContext({ document, navigator: {} })
    runInContext(readFileSync(new URL('../web/app.js', import.meta.url), 'utf8'), context)
    ;(context.searchKey as () => void)()
    const press = (init: { key: string; metaKey?: boolean; ctrlKey?: boolean }) => {
      let prevented = false
      listeners.keydown?.({
        metaKey: false,
        ctrlKey: false,
        ...init,
        preventDefault: () => {
          prevented = true
        },
      })
      return prevented
    }
    expect(press({ key: 'k' })).toBe(false)
    expect(input.focused).toBe(0)
    expect(press({ key: 'k', metaKey: true })).toBe(true)
    expect(press({ key: 'K', ctrlKey: true })).toBe(true)
    expect(press({ key: 'j', ctrlKey: true })).toBe(false)
    expect(input).toMatchObject({ focused: 2, selected: 2 })
  })
})

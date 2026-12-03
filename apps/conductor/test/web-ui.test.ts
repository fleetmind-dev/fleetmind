import { readdirSync, readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { FORMS } from '../src/setting-forms.js'
import { SETTINGS } from '../src/settings.js'
import { EN } from '../src/ui/messages.js'
import { SECTIONS, settingIndex } from '../src/ui/settings.js'
import { Harness, openLink, type TestNode, waitFor } from './harness.js'

/** A task as the threads service stores it: what to run, and who asked. */
const REQUEST = JSON.stringify({ prompt: '!sleep 60000', actor: 'operator' })

let h: Harness
let node: TestNode
afterEach(() => h?.close())

async function start(): Promise<void> {
  h = await Harness.start({ config: { approvals: { mode: 'chat' } } })
  node = await h.addNode('alpha')
  await h.pair()
  await h.heard(/Paired/)
}

const url = (path: string) => `${h.conductor.web.url}${path}`

async function signIn(): Promise<{ cookie: string; csrf: string }> {
  const id = await h.surface.say('/web')
  const reply = await waitFor(
    () => h.surface.sent.find((message) => message.replyTo === id),
    'the sign-in link',
  )
  const link = /(http:\/\/\S+)/.exec(reply.text)?.[1] as string
  const opened = await openLink(link)
  const cookie = (opened.headers.get('set-cookie') ?? '').split(';')[0] as string
  const page = await (await fetch(url('/fleet'), { headers: { cookie } })).text()
  const csrf = /<meta name="csrf" content="([^"]+)">/.exec(page)?.[1] as string
  return { cookie, csrf }
}

async function page(path: string, cookie: string) {
  const response = await fetch(url(path), { headers: { cookie }, redirect: 'manual' })
  return { status: response.status, headers: response.headers, text: await response.text() }
}

async function post(
  path: string,
  body: Record<string, unknown>,
  auth: { cookie: string; csrf: string },
) {
  const response = await fetch(url(path), {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: auth.cookie, 'x-csrf-token': auth.csrf },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

const SCREENS = [
  '/fleet',
  '/fleet/add',
  '/nodes/alpha',
  '/artifacts',
  '/artifacts?view=list',
  '/audit',
  '/settings',
  ...SECTIONS.map(([id]) => `/settings/${id}`),
  '/settings/nodes/alpha',
  '/',
  '/chats',
  '/chats/node/alpha',
  '/chats/task/t1',
  '/waiting',
  '/projects',
  '/projects/website',
  '/projects/website/tasks',
  '/projects/-/tasks',
  '/usage/personal-account',
]

describe('web UI shell (PLAN 5.18)', () => {
  it('shows the sign-in screen to a browser without a session, and data to nobody', async () => {
    await start()
    for (const path of ['/', '/fleet', '/settings/accounts']) {
      const answer = await page(path, '')
      expect(answer.status, path).toBe(401)
      expect(answer.headers.get('content-type')).toBe('text/html; charset=utf-8')
      expect(answer.text).toContain('<h1>Sign in</h1>')
      expect(answer.text).not.toContain('alpha')
    }
    // A cookie that is no longer valid: the session expired.
    expect((await page('/fleet', 'fm_session=gone')).text).toContain('Your session expired')
    // A dead link: refused, on the same screen.
    const refused = await page('/login?token=made-up', '')
    expect(refused.status).toBe(401)
    expect(refused.text).toContain('That link did not work')
  })

  it('serves every screen as HTML with a strict policy, one h1, no inline code', async () => {
    await start()
    const auth = await signIn()
    // A task in a project, so the chat and project screens have something to show.
    h.conductor.threads.open(
      { title: 'Fix the date tests', prompt: '!echo x', project: 'website' },
      { actor: 'operator' },
    )
    // One task waiting to start: the work panel and the live line count it in the singular
    // (acceptance 34 g). The task above already ended: there is no account to run it.
    h.conductor.store.addThread({ id: 'thr-one', title: 'One task', requestJson: REQUEST })
    const home = (await page('/', auth.cookie)).text
    expect(home).toContain('1 open task<')
    expect(home).toContain('1 open task · you can keep typing')
    expect(home).not.toMatch(/\b1 open tasks/)
    // An account, so the account usage page has one to show.
    await h.allow(node, 'personal-account')
    for (const path of SCREENS) {
      const answer = await page(path, auth.cookie)
      expect(answer.status, path).toBe(200)
      const csp = answer.headers.get('content-security-policy') ?? ''
      expect(csp).toContain("default-src 'none'")
      expect(csp).toContain("script-src 'self'")
      expect(csp).not.toContain('unsafe')
      expect(answer.headers.get('x-frame-options')).toBe('DENY')
      expect(answer.headers.get('cache-control')).toBe('no-store')
      expect(answer.text.match(/<h1[\s>]/g), path).toHaveLength(1)
      // The policy allows no inline script or style, so the pages must not need any.
      expect(answer.text, path).not.toMatch(/<script(?![^>]*\ssrc=)/)
      expect(answer.text, path).not.toMatch(/\sstyle="/)
      expect(answer.text, path).not.toMatch(/\son[a-z]+="/)
      expect(answer.text).toContain('<link rel="manifest" href="/manifest.webmanifest">')
      expect(answer.text).toContain(`<meta name="csrf" content="${auth.csrf}">`)
      // Every local link lands on a screen or an asset that exists.
      for (const [, href] of answer.text.matchAll(/href="(\/[^"#?]*)/g)) {
        const target = await page(href as string, auth.cookie)
        expect([200, 303], `${path} links to ${href}`).toContain(target.status)
      }
    }
    expect((await page('/settings/nowhere', auth.cookie)).status).toBe(404)
    expect((await page('/nodes/ghost', auth.cookie)).status).toBe(404)
    expect((await page('/no-such-screen', auth.cookie)).text).toContain('Not found')
  })

  it('is an installable app: manifest, icons and a service worker, served without a session', async () => {
    await start()
    const manifest = await fetch(url('/manifest.webmanifest'))
    expect(manifest.headers.get('content-type')).toBe('application/manifest+json')
    const app = (await manifest.json()) as {
      display: string
      start_url: string
      icons: { src: string; sizes: string; type: string }[]
    }
    expect(app).toMatchObject({ display: 'standalone', start_url: '/', name: 'Fleetmind' })
    for (const size of ['192x192', '512x512']) {
      const icon = app.icons.find((item) => item.sizes === size && item.type === 'image/png')
      expect(icon, size).toBeDefined()
      const bytes = Buffer.from(await (await fetch(url(icon?.src as string))).arrayBuffer())
      expect(bytes.subarray(1, 4).toString()).toBe('PNG')
      const side = Number(size.split('x')[0])
      expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([side, side])
    }
    const worker = await fetch(url('/sw.js'))
    expect(worker.status).toBe(200)
    expect(worker.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(worker.headers.get('service-worker-allowed')).toBe('/')
    const code = await worker.text()
    expect(code).toContain("addEventListener('fetch'")
    // Pages carry the operator's state: the worker caches only the static files.
    expect(code.match(/cache\.put/g)).toHaveLength(1)
    expect(code).toContain('if (STATIC.includes(url.pathname))')
    for (const path of [
      '/assets/tokens.css',
      '/assets/style.css',
      '/assets/app.js',
      '/assets/fonts/geologica-latin-wght-normal.woff2',
    ]) {
      expect((await fetch(url(path))).status, path).toBe(200)
    }
    // Only the listed files: nothing else on disk is reachable.
    expect((await fetch(url('/assets/../package.json'))).status).not.toBe(200)
    expect((await fetch(url('/assets/messages.ts'))).status).toBe(401)
  })

  it('escapes what it shows: text from a worker or a request never becomes markup', async () => {
    await start()
    const auth = await signIn()
    const evil = '<img src=x onerror=alert(1)>'
    // A refused setting is audited with the key as it was sent.
    expect((await post('/api/settings', { key: evil, value: '1' }, auth)).status).toBe(400)
    const audit = await page('/audit?kind=setting', auth.cookie)
    expect(audit.text).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(audit.text).not.toContain(evil)
    const search = await page(`/settings?q=${encodeURIComponent(evil)}`, auth.cookie)
    expect(search.text).not.toContain(evil)
    expect(search.text).toContain('&lt;img')
  })

  it('escapes names and text from workers, connections and passkeys on every screen', async () => {
    await start()
    const auth = await signIn()
    await h.allow(node, 'personal-account')
    const evil = `"><img src=x onerror=alert(1)>`
    // A task named by a request, in a project, whose worker prints markup.
    const thread = h.conductor.threads.open(
      { title: `Task ${evil}`, prompt: `!echo out ${evil}`, project: 'website' },
      { actor: 'operator' },
    )
    const tag = h.conductor.threads.tag(thread)
    await waitFor(() => h.conductor.store.thread(thread.id)?.state === 'done', 'the task done')
    h.conductor.store.addConnection({
      id: 'conn-evil',
      kind: 'api',
      service: 'example',
      label: `Tracker ${evil}`,
      brandsOutput: 'no',
      configJson: JSON.stringify({
        kind: 'api',
        baseUrl: 'https://tracker.example.com',
        secret: 'TRACKER_TOKEN',
      }),
    })
    h.conductor.store.addPasskey({
      id: 'pk-evil',
      operator_id: h.conductor.store.operators()[0]?.id as string,
      public_key: 'x',
      algorithm: -7,
      label: `Laptop ${evil}`,
      created_at: Date.now(),
    })
    const paths = [...SCREENS, `/chats/task/${tag}`, '/settings/connections/conn-evil']
    for (const path of paths) {
      const answer = await page(path, auth.cookie)
      expect(answer.status, path).toBe(200)
      expect(answer.text, path).not.toContain('<img src=x')
    }
    const shown = [`/chats/task/${tag}`, '/settings/connections', '/settings/security']
    const all = (await Promise.all(shown.map((path) => page(path, auth.cookie))))
      .map((answer) => answer.text)
      .join('')
    for (const text of [
      'Task &quot;&gt;&lt;img',
      'out &quot;&gt;&lt;img',
      'Tracker &quot;&gt;&lt;img',
      'Laptop &quot;&gt;&lt;img',
    ]) {
      expect(all, text).toContain(text)
    }
  })
})

describe('fleet, node, artifacts and audit screens', () => {
  it('shows each node with its state, and an offline node as offline', async () => {
    await start()
    const auth = await signIn()
    await h.allow(node, 'personal-account')
    const fleet = await page('/fleet', auth.cookie)
    expect(fleet.text).toContain('1 of 1 nodes online')
    expect(fleet.text).toContain('href="/nodes/alpha"')
    expect(fleet.text).toContain('personal-account')
    const detail = await page('/nodes/alpha', auth.cookie)
    expect(detail.text).toContain('Accounts on this node')
    expect(detail.text).toContain('personal-account')
    expect(detail.text).toContain('Workers may start')
    await node.agent.stop()
    await waitFor(() => !h.conductor.hub.isOnline(node.id), 'alpha offline')
    const after = await page('/fleet', auth.cookie)
    expect(after.text).toContain('0 of 1 nodes online')
    expect(after.text).toContain('Offline')
    expect(after.text).toContain('data-refresh="10"')
  })

  it('shows each file as a card with a preview from its home node', async () => {
    h = await Harness.start({ config: { approvals: { mode: 'chat' } } })
    node = await h.addNode('alpha', { artifacts: { scanMs: 100 } })
    await h.pair()
    await h.heard(/Paired/)
    await h.allow(node, 'personal-account', {
      policy: { master: { spawnWorkers: true, adapters: ['fake'], permissionTierMax: 'edit' } },
    })
    const auth = await signIn()
    const spawned = h.conductor.workers.spawn({
      prompt: '!write out/notes.md hello from the preview',
      node: 'alpha',
      account: 'personal-account',
      scope: { tier: 'edit' },
      spawnedBy: 'test',
    })
    expect(spawned.ok).toBe(true)
    await waitFor(
      () => h.conductor.store.artifactList().find((row) => row.final === 1),
      'the artifact',
    )
    const grid = await waitFor(async () => {
      const text = (await page('/artifacts', auth.cookie)).text
      return text.includes('<span>hello from the preview</span>') ? text : undefined
    }, 'the preview on the card')
    expect(grid).toContain('class="agrid"')
    expect(grid).toContain('notes.md')
    const list = await page('/artifacts?view=list', auth.cookie)
    expect(list.text).toContain('<table class="table">')
    expect(list.text).not.toContain('hello from the preview')
  })

  it('shows the empty states', async () => {
    h = await Harness.start({ config: { approvals: { mode: 'chat' } } })
    await h.pair()
    await h.heard(/Paired/)
    const auth = await signIn()
    expect((await page('/fleet', auth.cookie)).text).toContain('No nodes yet')
    expect((await page('/artifacts', auth.cookie)).text).toContain('No files yet')
    expect((await page('/settings/accounts', auth.cookie)).text).toContain('No accounts yet')
    expect((await page('/settings/projects', auth.cookie)).text).toContain('No projects yet')
    const tools = (await page('/settings/connections', auth.cookie)).text
    expect(tools).toContain('No tools connected')
    expect(tools).toContain('Connect Telegram')
    expect((await page('/audit?kind=loop', auth.cookie)).text).toContain('No entries match')
  })

  it('filters the audit log by kind, node and text', async () => {
    await start()
    const auth = await signIn()
    const byKind = await page('/audit?kind=web', auth.cookie)
    expect(byKind.text).toContain('web.login')
    expect(byKind.text).not.toContain('node.enrolled')
    const byNode = await page('/audit?kind=node&node=alpha', auth.cookie)
    expect(byNode.text).toContain('node.enrolled')
    const byText = await page('/audit?q=enrolled', auth.cookie)
    expect(byText.text).toContain('node.enrolled')
    expect(byText.text).not.toContain('web.login<')
    expect(byText.text).toContain('Chain intact')
  })
})

describe('settings screen (PLAN 5.16 web layout)', () => {
  it('has a section menu, and its search finds sections and single settings', async () => {
    await start()
    const auth = await signIn()
    const menu = await page('/settings', auth.cookie)
    for (const [id] of SECTIONS) expect(menu.text).toContain(`href="/settings/${id}"`)
    // On a phone, /settings alone is the menu.
    expect(menu.text).toContain('data-phone="list"')
    const general = (await page('/settings/general', auth.cookie)).text
    expect(general).toContain('data-phone="main"')
    // Each setting says in plain words what it changes, not its compact form (acceptance 35 b).
    expect(general).toContain('Who a new chat talks to.')
    expect(general).not.toMatch(/ttl:(&lt;|<)duration/)
    const found = await page('/settings?q=chat', auth.cookie)
    const telegram = await page('/settings?q=voiceReplies', auth.cookie)
    expect(telegram.text).toContain('href="/settings/voice#set-surfaces.telegram.voiceReplies"')
    expect(found.text).toContain('href="/settings/general#set-chat.defaultTarget"')
    expect(found.text).toMatch(/\d+ results for “chat”/)
    const byKey = await page('/settings?q=grantTtl', auth.cookie)
    expect(byKey.text).toContain('href="/settings/security#set-approvals.grantTtl"')
  })

  it('offers every setting as a control of its shape, never a field to type a format in (acceptance 35 a)', async () => {
    await start()
    const auth = await signIn()
    // Every setting is on a section page.
    const listed = new Set(settingIndex().map(([, key]) => key))
    expect(Object.keys(SETTINGS).filter((key) => !listed.has(key))).toEqual([])
    const typed = new Set(['identity', 'backup-target', 'words'])
    const seen = new Set<string>()
    const pages = [
      ...SECTIONS.map(([id]) => `/settings/${id}`),
      '/settings/connections/telegram',
      '/settings/nodes/alpha',
    ]
    for (const path of pages) {
      const text = (await page(path, auth.cookie)).text
      for (const row of text.split('class="set').slice(1)) {
        const key = /data-setting="([^"]+)"/.exec(row)?.[1]
        if (!key) continue
        seen.add(key)
        // Free text only where the value is text: a name, an address, a word.
        if (!typed.has(FORMS[key]?.control.kind ?? '')) {
          expect(/<input(?![^>]*type="(number|time|checkbox|hidden)")[^>]*>/.test(row), key).toBe(
            false,
          )
        }
        expect(row, key).not.toContain('class="set__key"')
      }
    }
    // The master's model and effort are pickers on the Models screen (settings-models.test.ts);
    // one topic per task is on the Telegram page, shown once a bot is connected.
    expect([...listed].filter((key) => !seen.has(key)).sort()).toEqual([
      'master.effort',
      'master.model',
      'surfaces.telegram.topics',
    ])
  })

  it('puts exactly the technical settings under Advanced on the section pages (acceptance 35 b)', async () => {
    await start()
    const auth = await signIn()
    const placed: Record<string, boolean> = {}
    for (const [id] of SECTIONS) {
      const text = (await page(`/settings/${id}`, auth.cookie)).text
      const adv = text.indexOf('<details class="adv">')
      for (const m of text.matchAll(/data-setting="([^"]+)"/g)) {
        const key = m[1] as string
        if (FORMS[key]) placed[key] = adv >= 0 && (m.index as number) > adv
      }
    }
    const technical = Object.keys(FORMS).filter((key) => FORMS[key]?.advanced)
    expect(technical.length).toBeGreaterThan(0)
    for (const [key, underAdvanced] of Object.entries(placed))
      expect(underAdvanced, key).toBe(technical.includes(key))
    for (const key of technical) expect(placed[key], key).toBe(true)
  })

  it("edits a project's computers and accounts with switches fed by what exists (acceptance 35 a)", async () => {
    await start()
    const auth = await signIn()
    await h.addNode('beta')
    h.conductor.accounts.add(
      { id: 'work-account', provider: 'claude-code', credentialMode: 'node-login' },
      'test',
    )
    h.conductor.projects.create('site', {}, 'test')
    const shown = (await page('/settings/projects/site', auth.cookie)).text
    expect(shown).toMatch(/data-setting="project\.nodes"/)
    expect(shown).toMatch(/role="switch" aria-label="beta"[^>]*value="beta">/)
    expect(shown).toMatch(/aria-label="work-account"/)
    expect(shown).toContain('Any allowed computer')

    const pin = (key: string, list: string[]) =>
      post('/api/settings', { key, project: 'site', form: { list } }, auth)
    expect((await pin('project.nodes', ['alpha', 'beta'])).body).toMatchObject({ state: 'applied' })
    expect((await pin('project.accounts', ['work-account'])).status).toBe(200)
    expect(h.conductor.projects.list()[0]).toMatchObject({
      nodes: ['alpha', 'beta'],
      accounts: ['work-account'],
    })
    // Unticking one removes only that pin; "Any allowed computer" removes them all.
    await pin('project.nodes', ['beta'])
    expect(h.conductor.projects.list()[0]?.nodes).toEqual(['beta'])
    expect((await page('/settings/projects/site', auth.cookie)).text).toMatch(
      /aria-label="beta"[^>]*value="beta" checked>/,
    )
    await post('/api/settings', { key: 'project.nodes', project: 'site', unset: true }, auth)
    expect(h.conductor.projects.list()[0]?.nodes).toEqual([])
    // A computer that does not exist is refused, and nothing changes.
    const bad = await pin('project.nodes', ['alpha', 'nowhere'])
    expect(bad.status).toBe(400)
    expect(h.conductor.projects.list()[0]?.nodes).toEqual([])
    expect(
      h.conductor.store
        .auditRows({ action: 'project.pinned', limit: 10 })
        .map((row) => JSON.parse(row.detail_json).ref)
        .sort(),
    ).toEqual(['alpha', 'beta', 'work-account'])
  })

  it("still edits a project's computers after a pinned one is removed", async () => {
    await start()
    const auth = await signIn()
    const beta = await h.addNode('beta')
    await h.addNode('gamma')
    h.conductor.projects.create('site', {}, 'test')
    const pin = (list: string[]) =>
      post('/api/settings', { key: 'project.nodes', project: 'site', form: { list } }, auth)
    await pin(['alpha', 'beta'])
    h.conductor.removeNode(beta.id, 'test')
    // The removed computer keeps its pin (the project may not widen to any computer by itself).
    const removed = h.conductor.projects.list()[0]?.nodes.find((n) => n.startsWith('beta~'))
    expect(removed).toBeDefined()
    // Ticking gamma unpins the removed computer too, in one change.
    expect((await pin(['alpha', 'gamma'])).status).toBe(200)
    expect(h.conductor.projects.list()[0]?.nodes).toEqual(['alpha', 'gamma'])
    // A refused save changes nothing.
    expect((await pin(['beta', 'nowhere'])).status).toBe(400)
    expect(h.conductor.projects.list()[0]?.nodes).toEqual(['alpha', 'gamma'])
  })

  it('saves a row from its parts in the compact form the configuration keeps (acceptance 35 c)', async () => {
    await start()
    const auth = await signIn()
    const saved = await post(
      '/api/settings',
      {
        key: 'artifacts.retention',
        form: { mode: 'delete', n: '30', unit: 'd', after: 'after-task' },
      },
      auth,
    )
    expect(saved.status).toBe(200)
    expect(h.conductor.settings.get('artifacts.retention')).toBe('job+30d')
    await post(
      '/api/settings',
      { key: 'limits.minFreeMemMB', form: { mode: 'set', n: '2', unit: 'GB' } },
      auth,
    )
    expect(h.conductor.settings.get('limits.minFreeMemMB')).toBe(2048)
    // "Automatic" removes the override.
    await post('/api/settings', { key: 'limits.minFreeMemMB', form: { mode: 'auto' } }, auth)
    expect(
      h.conductor.settings.all().find((item) => item.key === 'limits.minFreeMemMB')?.source,
    ).toBe('default')
    const bad = await post('/api/settings', { key: 'limits.maxWorkers', form: { v: 'lots' } }, auth)
    expect(bad.status).toBe(400)
    expect(bad.body.error).toBe('give a whole number')
    // The page shows the chosen retention as a choice, a number and a unit.
    const files = (await page('/settings/files', auth.cookie)).text
    expect(files).toMatch(/data-v="delete" aria-checked="true"/)
    expect(files).toMatch(/value="30"[^>]*data-p="n"/)
    expect(files).toMatch(/<option value="after-task" selected>/)
  })

  it('saves through the same path as the chat, and shows where each value comes from', async () => {
    await start()
    const auth = await signIn()
    const before = await page('/settings/work', auth.cookie)
    expect(before.text).toContain('id="set-limits.maxWorkers"')
    expect(before.text).toContain('data-setting="limits.maxWorkers"')
    expect(
      (
        await post(
          '/api/settings',
          { key: 'limits.minFreeMemMB', value: '2048', node: 'alpha' },
          auth,
        )
      ).body,
    ).toMatchObject({ state: 'applied' })
    const nodeScope = await page('/settings/nodes/alpha', auth.cookie)
    const row = /id="set-limits\.minFreeMemMB"[\s\S]*?<\/div><\/div>/.exec(nodeScope.text)?.[0]
    expect(row).toContain('Set here')
    expect(row).toContain('data-unset="limits.minFreeMemMB"')
    // 2048 MB shows as 2 GB: a number and a unit, never the raw megabytes.
    expect(row).toMatch(/value="2"[^>]*data-p="n"/)
    expect(row).toMatch(/<option value="GB" selected>/)
    // Where the policy allows less, the screen says which one won.
    expect(nodeScope.text).toContain('Capped by the policy of alpha')
    // A wrong value is refused with the same words as in the chat.
    const bad = await post('/api/settings', { key: 'limits.maxWorkers', value: 'lots' }, auth)
    expect(bad.status).toBe(400)
    // A sensitive key waits for the chat and the screen says so.
    expect(
      (await post('/api/settings', { key: 'approvals.grantTtl', value: '4h' }, auth)).body,
    ).toMatchObject({ state: 'pending' })
    const security = await page('/settings/security', auth.cookie)
    expect(security.text).toContain('Waiting for your confirmation')
    expect(security.text).toMatch(/data-setting="approvals.grantTtl" data-pending/)
  })

  it('allows or stops an account on a node only through proposals confirmed in the chat', async () => {
    await start()
    await h.allow(node, 'personal-account')
    const auth = await signIn()
    const detail = await page('/settings/accounts/personal-account', auth.cookie)
    expect(detail.text).toContain(
      'data-propose="/api/accounts/allow" data-account="personal-account" data-node="alpha"',
    )
    // Stopping it there narrows both the account's nodes and the node's policy: two proposals.
    const asked = await post(
      '/api/accounts/allow',
      { account: 'personal-account', node: 'alpha', on: false },
      auth,
    )
    expect(asked).toMatchObject({ status: 202, body: { state: 'pending' } })
    expect(asked.body.proposals).toHaveLength(2)
    expect(h.conductor.store.proposals()).toHaveLength(2)
    // Nothing changed yet.
    expect(h.conductor.policies.active(node.id)?.policy.allowedAccounts).toEqual([
      'personal-account',
    ])
    // Asking for what already is proposes nothing.
    const same = await post(
      '/api/accounts/allow',
      { account: 'personal-account', node: 'alpha', on: true },
      auth,
    )
    expect(same.body).toEqual({ proposals: [], state: 'unchanged' })
    expect(
      (await post('/api/accounts/allow', { account: 'ghost', node: 'alpha', on: true }, auth))
        .status,
    ).toBe(404)
  })

  it('sends a test message to the paired chats, and signs every browser out', async () => {
    await start()
    const auth = await signIn()
    const surfaces = await page('/settings/connections', auth.cookie)
    expect(surfaces.text).toContain('Chat surfaces')
    expect((await post('/api/surfaces/test', {}, auth)).body).toEqual({ sent: 1 })
    await h.heard(/Test message from the Fleetmind web settings/)
    const security = await page('/settings/security', auth.cookie)
    expect(security.text).toContain('Signed-in browsers')
    expect((await post('/api/sessions/end', {}, auth)).body).toEqual({ ended: 1 })
    expect((await page('/fleet', auth.cookie)).status).toBe(401)
  })
})

describe('message catalogue (PLAN 5.18 language)', () => {
  it('has every string the screens ask for', () => {
    const dir = new URL('../src/ui/', import.meta.url)
    const used = new Set<string>()
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.ts'))) {
      const source = readFileSync(new URL(file, dir), 'utf8')
      for (const [, id] of source.matchAll(/\bt\('([\w.-]+)'/g)) used.add(id as string)
    }
    // Ids built from parts: each part's values must be there too.
    for (const [id] of SECTIONS) used.add(`settings.${id}`)
    for (const state of ['signed_in', 'expired', 'not_signed_in', 'pending']) {
      used.add(`accounts.${state}`)
    }
    for (const state of ['running', 'paused', 'backoff', 'idle', 'stopped', 'done']) {
      used.add(`loop.${state}`)
    }
    for (const mode of ['node-login', 'vault-token', 'apiKey']) {
      used.add(`accounts.mode.${mode}`)
      used.add(`accounts.modeBody.${mode}`)
    }
    // The page script's strings too: it reads them from <body data-messages>.
    const script = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8')
    for (const [, id] of script.matchAll(/\bmsg\('([\w.-]+)'/g)) used.add(id as string)
    // The script only ever navigates to a page, never to an API path (whose JSON the browser would show).
    for (const [, to] of script.matchAll(/location\.assign\(([^)]*)\)/g)) {
      expect(to, to).toMatch(/^['`](\/(?!api\/)|\$\{here\})/)
    }
    // No English sentence is written into the script itself.
    expect(script.match(/['`][A-Z][a-z]+ [a-z]+[^'`]*['`]/g) ?? []).toEqual([])
    const missing = [...used].filter((id) => !(id in EN))
    expect(missing).toEqual([])
  })
})

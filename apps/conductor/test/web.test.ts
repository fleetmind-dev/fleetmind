import { mkdirSync } from 'node:fs'
import { request } from 'node:http'
import { connect } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { FileSecrets } from '../src/secrets.js'
import { SECTIONS } from '../src/ui/settings.js'
import { localUrl } from '../src/web.js'
import { Harness, openLink, sleep, type TestNode, waitFor } from './harness.js'

const ACCOUNT_TOKEN = 'account-token-canary-1q2w'
const SECRET = 'api-secret-canary-3e4r'
const BOT_TOKEN = 'bot-token-canary-5t6y'

let h: Harness
let node: TestNode
afterEach(() => h?.close())

async function start(options: Parameters<typeof Harness.start>[0] = {}): Promise<void> {
  h = await Harness.start({
    ...options,
    config: {
      approvals: { mode: 'chat' },
      accounts: { allowVaultToken: true },
      notifications: { level: 'all' },
      ...options.config,
    },
  })
  node = await h.addNode('alpha')
  await h.pair()
  await h.heard(/Paired/)
  h.surface.sent.length = 0
}

/** Sends a chat command and returns the answer to it. */
async function command(text: string): Promise<string> {
  const id = await h.surface.say(text)
  const reply = await waitFor(
    () => h.surface.sent.find((message) => message.replyTo === id),
    `an answer to ${text}`,
  )
  return reply.text
}

const url = (path: string) => `${h.conductor.web.url}${path}`
async function get(path: string, cookie?: string) {
  const response = await fetch(url(path), { headers: cookie ? { cookie } : {} })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}
async function post(
  path: string,
  body: Record<string, unknown>,
  auth: { cookie?: string; csrf?: string; form?: boolean } = {},
) {
  const response = await fetch(url(path), {
    method: 'POST',
    headers: {
      'content-type': auth.form ? 'application/x-www-form-urlencoded' : 'application/json',
      ...(auth.cookie ? { cookie: auth.cookie } : {}),
      ...(auth.csrf ? { 'x-csrf-token': auth.csrf } : {}),
    },
    body: auth.form
      ? new URLSearchParams(body as Record<string, string>).toString()
      : JSON.stringify(body),
  })
  return { status: response.status, body: (await response.json()) as Record<string, string> }
}

/** Asks for a link in the chat and opens it: the cookie of the session and its form token. */
async function signIn(): Promise<{ cookie: string; csrf: string; flags: string }> {
  const reply = await command('/web')
  const link = /(http:\/\/\S+)/.exec(reply)?.[1] as string
  const response = await openLink(link)
  expect(response.status).toBe(303)
  const flags = response.headers.get('set-cookie') ?? ''
  const cookie = flags.split(';')[0] as string
  const settings = await get('/api/settings', cookie)
  return { cookie, csrf: settings.body.csrf as string, flags }
}

const audit = (action: string): Record<string, unknown>[] =>
  h.conductor.store
    .auditRows({ action, limit: 100 })
    .map((row) => ({ actor: row.actor, target: row.target, ...JSON.parse(row.detail_json) }))

describe('web sign-in (PLAN 5.9)', () => {
  it('opens a session from a one-time link sent to the chat, and from nothing else', async () => {
    await start()
    for (const path of ['/api/fleet', '/api/settings', '/api/audit']) {
      expect(await get(path), path).toMatchObject({
        status: 401,
        body: { error: expect.stringContaining('ask for a sign-in link in the chat') },
      })
    }
    expect((await fetch(url('/login?token=made-up'), { redirect: 'manual' })).status).toBe(401)
    expect((await fetch(url('/login'), { redirect: 'manual' })).status).toBe(401)

    const reply = await command('/web')
    expect(reply).toMatch(/^Open this within 15 minutes; it signs one browser in, once:\nhttp:/)
    const link = /(http:\/\/\S+)/.exec(reply)?.[1] as string
    // Opening the link (a preview, a prefetch) uses nothing; the Continue post does.
    expect((await fetch(link, { redirect: 'manual' })).status).toBe(200)
    expect((await fetch(link, { redirect: 'manual' })).status).toBe(200)
    const opened = await openLink(link)
    expect(opened.status).toBe(303)
    expect(opened.headers.get('location')).toBe('/')
    const [flags = ''] = opened.headers.getSetCookie()
    expect(flags).toMatch(/^fm_session=[\w-]{40,}; HttpOnly; SameSite=Lax; Path=\/; Max-Age=43200$/)
    const cookie = flags.split(';')[0] as string
    expect(await get('/api/me', cookie)).toMatchObject({ status: 200, body: { signedIn: true } })

    // The link works once, and a cookie someone made up opens nothing.
    expect((await fetch(link, { redirect: 'manual' })).status).toBe(401)
    expect((await get('/api/me', 'fm_session=made-up')).status).toBe(401)
    // The store holds hashes only: neither the link's token nor the cookie is in it or in the log.
    const token = new URL(link).searchParams.get('token') as string
    const stored = JSON.stringify([
      h.conductor.store.db.prepare('SELECT * FROM web_logins').all(),
      h.conductor.store.db.prepare('SELECT id_hash, operator_id FROM web_sessions').all(),
      h.conductor.store.auditRows({ limit: 100 }),
      h.logs,
    ])
    expect(stored).not.toContain(token)
    expect(stored).not.toContain(cookie.split('=')[1])
    expect(audit('web.login')).toHaveLength(1)
    // The two made-up openings share one row a minute; the reused link has its own.
    expect(audit('web.login_refused').map((row) => row.why)).toEqual(['used', 'unknown'])

    // A link that was not opened in time is dead.
    const late = /(http:\/\/\S+)/.exec(await command('/web'))?.[1] as string
    h.advance(15 * 60_000 + 1000)
    const expired = await fetch(late, { redirect: 'manual' })
    expect(expired.status).toBe(401)
    expect(await expired.text()).toContain('This link expired')

    // Ending the sessions from the chat signs the browser out.
    expect(await command('/web logout')).toBe(
      'Ended 1 web session(s). Ask for a new link with: web',
    )
    expect((await get('/api/me', cookie)).status).toBe(401)
  })

  it('answers only under its own name', async () => {
    await start()
    const { cookie } = await signIn()
    const { port } = new URL(h.conductor.web.url)
    const status = (host: string) =>
      new Promise<number>((resolve, reject) => {
        const req = request(
          { host: '127.0.0.1', port, path: '/api/me', headers: { host, cookie } },
          (res) => {
            res.resume()
            resolve(res.statusCode ?? 0)
          },
        )
        req.on('error', reject)
        req.end()
      })
    expect(await status(`127.0.0.1:${port}`)).toBe(200)
    expect(await status(`localhost:${port}`)).toBe(200)
    // A name another site could point at this machine.
    expect(await status('conductor.attacker.example')).toBe(421)
  })

  it('answers a request target that does not parse, and keeps serving', async () => {
    await start()
    // Raw, since fetch would normalise the target. `//[` made `new URL` throw and end the process.
    const raw = (base: string, headers = 'Connection: close') =>
      new Promise<string>((resolve, reject) => {
        const { hostname, port } = new URL(base)
        const socket = connect(Number(port), hostname, () =>
          socket.write(`GET //[ HTTP/1.1\r\nHost: ${hostname}:${port}\r\n${headers}\r\n\r\n`),
        )
        let data = ''
        socket.on('data', (chunk) => (data += String(chunk)))
        socket.on('close', () => resolve(data.split('\r\n')[0] ?? ''))
        socket.on('error', reject)
      })
    expect(await raw(h.conductor.web.url)).toBe('HTTP/1.1 400 Bad Request')
    expect(await raw(h.conductor.url)).toBe('HTTP/1.1 400 Bad Request')
    // A WebSocket upgrade to such a target is dropped.
    expect(await raw(h.conductor.url, 'Connection: Upgrade\r\nUpgrade: websocket')).toBe('')
    expect((await fetch(`${h.conductor.url}/healthz`)).status).toBe(200)
    expect((await fetch(url('/api/me'))).status).toBe(401)
  })

  it('links a wildcard bind through the loopback, as in the Docker image', () => {
    expect(localUrl('0.0.0.0', 8788)).toBe('http://127.0.0.1:8788')
    expect(localUrl('::', 8788)).toBe('http://127.0.0.1:8788')
    expect(localUrl('127.0.0.1', 8788)).toBe('http://127.0.0.1:8788')
    expect(localUrl('::1', 8788)).toBe('http://[::1]:8788')
  })

  it('is not served at all when the page is switched off', async () => {
    h = await Harness.start({ config: { web: { statusPage: false, bind: '127.0.0.1:0' } } })
    expect(h.conductor.web.url).toBe('')
    expect(await h.conductor.commands.run('web', { via: 'cli', actor: 'cli' })).toBe(
      'Error: the web page is off on this install (web.statusPage)',
    )
  })
})

describe('what the screens read (PLAN 5.18)', () => {
  it('gives every MVP screen its data, and no secret in any of it (acceptance 11)', async () => {
    await start({ env: { FLEETMIND_TELEGRAM_BOT_TOKEN: BOT_TOKEN } })
    const { conductor } = h
    const root = join(h.dir, 'repo')
    mkdirSync(root)
    await h.allow(node, 'personal-account', {
      policy: {
        residency: { credentialsLeaveNode: true },
        master: {
          spawnWorkers: true,
          maxWorkers: 3,
          adapters: ['fake'],
          permissionTierMax: 'edit',
          fsRoots: [root],
          network: ['example.org'],
          secrets: ['API_TOKEN'],
          connections: ['wiki'],
        },
      },
      account: { credentialMode: 'vault-token' },
    })
    conductor.vault.setCredential('personal-account', ACCOUNT_TOKEN, 'operator')
    ;(conductor.vault.secrets as FileSecrets).set('API_TOKEN', SECRET)
    ;(conductor.vault.secrets as FileSecrets).set('WIKI_TOKEN', 'wiki-token-canary-7u8i')
    conductor.connections.add(
      {
        id: 'wiki',
        service: 'wiki',
        brandsOutput: 'no',
        allowedAccounts: ['personal-account'],
        allowedNodes: ['alpha'],
        config: { kind: 'api', baseUrl: 'http://127.0.0.1:9/', secret: 'WIKI_TOKEN' },
      },
      'operator',
    )
    // A job that has the secret, prints it, writes it to an artifact and asks for more.
    const { cookie } = await signIn()
    const thread = conductor.threads.open(
      {
        title: 'Publish the weekly report',
        prompt: [
          '!env API_TOKEN',
          '!env FAKE_TOKEN',
          `!tool Read {"file_path":"${root}/notes.md"}`,
          '!write out/report.txt the weekly report',
          '!mcp access_request {"kind":"network","name":"example.org","reason":"to publish"}',
          '!sleep 60000',
        ].join('\n'),
        project: 'website',
        scope: { tier: 'edit', fsRoots: [root], secrets: ['API_TOKEN'] },
      },
      { surface: 'memory', chatRef: 'chat-operator', actor: 'operator' },
    )
    await h.heard(/Access request from worker/)
    await waitFor(() => conductor.store.artifactList().length === 1, 'the artifact', 15_000)
    conductor.engine.proposePolicy(
      'alpha',
      {
        ...conductor.policies.active(node.id)?.policy,
        master: { spawnWorkers: true, maxWorkers: 9 },
      },
      'more room',
      'master',
    )

    const fleet = (await get('/api/fleet', cookie)).body as never as {
      nodes: Record<string, unknown>[]
      waiting: Record<string, Record<string, unknown>[]>
    }
    expect(fleet.nodes).toEqual([
      expect.objectContaining({
        node: 'alpha',
        online: true,
        freeMemMB: expect.any(Number),
        totalMemMB: expect.any(Number),
        load1: expect.any(Number),
        allowedAccounts: ['personal-account'],
        workers: 1,
        maxWorkers: 3,
      }),
    ])
    expect(fleet.waiting.accessRequests).toEqual([
      expect.objectContaining({ kind: 'network', name: 'example.org', reason: 'to publish' }),
    ])
    expect(fleet.waiting.proposals).toEqual([
      expect.objectContaining({ kind: 'node_policy', by: 'master', reason: 'more room' }),
    ])

    const detail = (await get('/api/nodes/alpha', cookie)).body as never as Record<string, never>
    expect(detail).toMatchObject({
      node: 'alpha',
      online: true,
      policy: { node: 'alpha', master: { maxWorkers: 3 } },
      accounts: [{ account: 'personal-account', provider: 'fake', credentialMode: 'vault-token' }],
      connections: [{ connection: 'wiki', kind: 'api', service: 'wiki', listedInPolicy: true }],
      workers: [
        { account: 'personal-account', state: 'running', purpose: 'Publish the weekly report' },
      ],
    })
    expect((detail.audit as unknown as unknown[]).length).toBeGreaterThan(0)
    expect((await get('/api/nodes/ghost', cookie)).status).toBe(404)

    const threads = (await get('/api/threads', cookie)).body as never as { threads: unknown[] }
    expect(threads.threads).toEqual([
      expect.objectContaining({
        thread: 't1',
        title: 'Publish the weekly report',
        state: 'waiting_owner',
        node: 'alpha',
        account: 'personal-account',
        project: 'website',
      }),
    ])
    const one = (await get('/api/threads/t1', cookie)).body as never as {
      timeline: { kind: string; text: string }[]
      artifacts: Record<string, unknown>[]
    }
    const lines = one.timeline.map((item) => `${item.kind}: ${item.text}`)
    // The secret the worker printed is not shown; the tool call is one line.
    expect(lines).toEqual(
      expect.arrayContaining([
        'progress: [redacted]',
        `tool: Read {"file_path":"${root}/notes.md"}`,
        'progress: wrote out/report.txt',
      ]),
    )
    expect(one.artifacts).toEqual([
      expect.objectContaining({ name: 'report.txt', origin: 'alpha', account: 'personal-account' }),
    ])
    expect((await get(`/api/threads/${thread.id}`, cookie)).status).toBe(200)
    expect((await get('/api/threads/t99', cookie)).status).toBe(404)

    const artifacts = (await get('/api/artifacts?node=alpha', cookie)).body as never as {
      artifacts: Record<string, unknown>[]
    }
    expect(artifacts.artifacts).toEqual([expect.objectContaining({ name: 'report.txt' })])
    expect(
      ((await get('/api/artifacts?thread=t1', cookie)).body as never as { artifacts: [] })
        .artifacts,
    ).toHaveLength(1)

    const worker = conductor.store.threadWorkers(thread.id)[0]?.id as string
    const all = (await get('/api/audit', cookie)).body as never as {
      intact: boolean
      entries: { action: string; target: string | null }[]
    }
    expect(all.intact).toBe(true)
    expect(all.entries.length).toBeGreaterThan(5)
    expect(all.entries.length).toBeLessThanOrEqual(50)
    const byKind = (await get('/api/audit?kind=worker', cookie)).body as never as typeof all
    expect(byKind.entries.every((entry) => entry.action.startsWith('worker.'))).toBe(true)
    const byWorker = (await get(`/api/audit?worker=${worker}`, cookie)).body as never as typeof all
    expect(byWorker.entries.length).toBeGreaterThan(0)
    expect(byWorker.entries.every((entry) => JSON.stringify(entry).includes(worker))).toBe(true)
    const byNode = (await get('/api/audit?node=alpha&kind=worker.spawned', cookie))
      .body as never as typeof all
    expect(byNode.entries).toHaveLength(1)

    const form = (await get('/api/settings?node=alpha', cookie)).body as never as {
      csrf: string
      scope: string
      settings: Record<string, unknown>[]
    }
    expect(form.scope).toBe('node')
    expect(form.csrf).toMatch(/^[\w-]{20,}$/)
    expect(form.settings).toContainEqual(
      expect.objectContaining({
        key: 'limits.maxWorkers',
        value: 3,
        source: 'default',
        capped: { wanted: 64, by: 'the policy of alpha' },
        live: true,
      }),
    )
    expect(form.settings).toContainEqual(
      expect.objectContaining({
        key: 'approvals.mode',
        value: 'chat',
        sensitive: 'always',
        scopes: ['global'],
      }),
    )

    // Acceptance 11 for the web: no credential or secret in anything a browser can get.
    const pages = await Promise.all(
      [
        '/',
        '/api/fleet',
        '/api/nodes/alpha',
        '/api/threads',
        '/api/threads/t1',
        '/api/artifacts',
        '/api/audit?limit=500',
        '/api/settings',
        '/api/settings?node=alpha',
        '/api/settings?project=website',
        '/api/chats',
        '/api/projects',
        '/api/accounts',
        // The screens (PLAN 5.18), every one this install serves.
        '/fleet',
        '/fleet/add',
        '/nodes/alpha',
        '/artifacts',
        '/artifacts?view=list&node=alpha',
        '/artifacts?project=website',
        '/audit',
        '/audit?kind=worker&node=alpha',
        '/settings',
        ...SECTIONS.map(([id]) => `/settings/${id}`),
        '/settings/nodes/alpha',
        '/settings/projects/website',
        '/settings/accounts/personal-account',
        '/settings?q=chat',
        // The account usage page (acceptance 33 d).
        '/usage/personal-account',
        '/api/usage',
      ].map((path) =>
        fetch(url(path), { headers: { cookie } }).then(async (response) => {
          expect(response.status, path).toBe(200)
          return response.text()
        }),
      ),
    )
    // The live timeline too: read the open event stream of the running thread for a moment.
    const streamed = await new Promise<string>((resolve) => {
      let text = ''
      const { port } = new URL(h.conductor.web.url)
      const stream = request({
        host: '127.0.0.1',
        port,
        path: '/api/threads/t1/events',
        headers: { cookie },
      })
      stream.on('response', (res) => {
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          text += chunk
        })
      })
      stream.end()
      setTimeout(() => {
        stream.destroy()
        resolve(text)
      }, 1000)
    })
    expect(streamed).toContain('data: ')
    pages.push(streamed)
    const everything = pages.join('\n')
    for (const value of [ACCOUNT_TOKEN, SECRET, BOT_TOKEN, 'wiki-token-canary-7u8i']) {
      expect(everything).not.toContain(value)
    }
    expect(everything).not.toContain('master-token')
    expect(everything).toContain('report.txt')
  })

  it('streams a running thread: what there is, then each event as it happens', async () => {
    await start()
    await h.allow(node, 'personal-account')
    const { cookie } = await signIn()
    expect(
      await command(
        '/run "!echo started\n!sleep 800\n!echo nearly there\n!sleep 300\n!echo all done"',
      ),
    ).toBe('t1 running')
    await h.heard(/\[t1\] started$/)
    const { port } = new URL(h.conductor.web.url)
    const items: { kind: string; text: string }[] = []
    const stream = request({
      host: '127.0.0.1',
      port,
      path: '/api/threads/t1/events',
      headers: { cookie },
    })
    stream.on('response', (res) => {
      expect(res.headers['content-type']).toBe('text/event-stream')
      res.setEncoding('utf8')
      let buffer = ''
      res.on('data', (chunk: string) => {
        buffer += chunk
        const events = buffer.split('\n\n')
        buffer = events.pop() ?? ''
        for (const event of events) {
          if (!event.startsWith('data: ')) continue
          items.push(JSON.parse(event.slice(6)))
        }
      })
    })
    stream.end()
    await waitFor(() => items.some((item) => item.kind === 'state'), 'the end of the stream')
    stream.destroy()
    const lines = items.map((item) => `${item.kind}: ${item.text}`)
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^operator: \/run "!echo started/),
        'progress: started',
        'progress: nearly there',
        'progress: all done',
        'result: all done',
        'state: done',
      ]),
    )
    // The stream began with what had already happened and carried the rest live.
    expect(lines.indexOf('progress: started')).toBeLessThan(lines.indexOf('progress: nearly there'))
    expect(lines.indexOf('result: all done')).toBeLessThan(lines.indexOf('state: done'))
    await sleep(50)
  })
})

describe('the settings form (acceptance 19 c, d, h)', () => {
  it('(h) refuses a request without the session cookie or the anti-forgery token', async () => {
    await start()
    const { cookie, csrf } = await signIn()
    const change = { key: 'notifications.level', value: 'progress' }
    expect(await post('/api/settings', change)).toMatchObject({ status: 401 })
    expect(await post('/api/settings', change, { csrf })).toMatchObject({ status: 401 })
    expect(await post('/api/settings', change, { cookie })).toMatchObject({
      status: 403,
      body: { error: expect.stringContaining('anti-forgery token') },
    })
    expect(await post('/api/settings', change, { cookie, csrf: 'guessed' })).toMatchObject({
      status: 403,
    })
    expect(
      await post('/api/settings', { ...change, csrf: 'guessed' }, { cookie, form: true }),
    ).toMatchObject({
      status: 403,
    })
    expect(h.conductor.settings.get('notifications.level')).toBe('all')
    // Another session's token is not this session's.
    const other = await signIn()
    expect(await post('/api/settings', change, { cookie, csrf: other.csrf })).toMatchObject({
      status: 403,
    })

    // With both, as JSON or as a posted form.
    expect(await post('/api/settings', change, { cookie, csrf })).toEqual({
      status: 200,
      body: { state: 'applied', message: 'notifications.level is now progress.' },
    })
    expect(
      await post(
        '/api/settings',
        { key: 'limits.maxWorkers', value: '5', node: 'alpha', csrf },
        { cookie, form: true },
      ),
    ).toMatchObject({ status: 200, body: { state: 'applied' } })
    expect(h.conductor.settings.effective('limits.maxWorkers', { nodeId: node.id })).toMatchObject({
      source: 'node',
    })
    expect(
      await post(
        '/api/settings',
        { key: 'limits.maxWorkers', unset: true, node: 'alpha' },
        { cookie, csrf },
      ),
    ).toMatchObject({ status: 200, body: { state: 'applied' } })
    expect(await post('/logout', {}, { cookie })).toMatchObject({ status: 403 })
    expect(await post('/logout', {}, { cookie, csrf })).toMatchObject({ status: 200 })
    expect((await get('/api/me', cookie)).status).toBe(401)
  })

  it('(c) validates like the chat does, in the same words', async () => {
    await start()
    const { cookie, csrf } = await signIn()
    const send = (body: Record<string, unknown>) => post('/api/settings', body, { cookie, csrf })
    for (const [body, text] of [
      [{ key: 'nothing.here', value: 1 }, '/set nothing.here 1'],
      [{ key: 'limits.maxWorkers', value: 0 }, '/set limits.maxWorkers 0'],
      [{ key: 'chat.ackSeconds', value: 3, node: 'alpha' }, '/set chat.ackSeconds 3 --node alpha'],
      [{ key: 'git.identity', value: 'nobody' }, '/set git.identity nobody'],
    ] as const) {
      const web = await send(body)
      expect(web.status, text).toBe(400)
      expect(`Error: ${web.body.error}`, text).toBe(await command(text))
    }
    expect(await send({ key: 'limits.maxWorkers' })).toMatchObject({
      status: 400,
      body: { error: 'give a value, or unset the key' },
    })
    expect(await send({ key: 'limits.maxWorkers', value: 2, node: 'ghost' })).toMatchObject({
      status: 404,
    })
    const changed = audit('setting.changed')
    expect(changed).toEqual([])
    expect(audit('setting.refused').filter((row) => row.surface === 'web')).toHaveLength(4)
  })

  it('(d) a sensitive key changed on the web waits for the confirmation in the chat', async () => {
    await start()
    const { cookie, csrf } = await signIn()
    const sent = await post(
      '/api/settings',
      { key: 'attribution.omitAi', value: false },
      { cookie, csrf },
    )
    expect(sent).toMatchObject({
      status: 200,
      body: {
        state: 'pending',
        message: expect.stringMatching(/is not changed yet: confirm it in the chat/),
      },
    })
    expect(h.conductor.settings.get('attribution.omitAi')).toBe(true)
    const form = (await get('/api/settings', cookie)).body as never as {
      settings: Record<string, unknown>[]
    }
    expect(form.settings).toContainEqual(
      expect.objectContaining({ key: 'attribution.omitAi', value: true, pending: true }),
    )
    const ask = await h.heard(/^You asked to change a setting everywhere \(from the web\)\./)
    expect(await h.surface.press(`ap:${ask.approvalId}:y`, 'stranger')).toBeUndefined()
    expect(h.conductor.settings.get('attribution.omitAi')).toBe(true)
    expect(await h.surface.press(`ap:${ask.approvalId}:y`)).toBe(
      'applied. attribution.omitAi is now false.',
    )
    expect(h.conductor.settings.get('attribution.omitAi')).toBe(false)
    expect(await h.surface.press(`ap:${ask.approvalId}:y`)).toMatch(/already answered/)
    expect(audit('setting.changed')).toEqual([
      expect.objectContaining({
        target: 'attribution.omitAi',
        old: null,
        new: false,
        surface: 'web',
      }),
    ])
  })
})

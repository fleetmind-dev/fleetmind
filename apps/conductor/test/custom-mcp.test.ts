import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomToken, sha256Hex } from '@fleetmind/core'
import { afterEach, describe, expect, it } from 'vitest'
import type { FileSecrets } from '../src/secrets.js'
import { Harness, waitFor } from './harness.js'

const ECHO_MCP = fileURLToPath(
  new URL('../../../packages/adapter-sdk/fixtures/echo-mcp.mjs', import.meta.url),
)
const NODE = process.execPath
const HEADER_SECRET = 'header-secret-canary-9k8j'

let h: Harness
const servers: Server[] = []
afterEach(async () => {
  await h?.close()
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    server.close()
  }
})

async function start(): Promise<void> {
  h = await Harness.start({ config: { approvals: { mode: 'chat' } } })
  await h.pair()
  await h.heard(/Paired/)
}

const store = () => h.conductor.store
const secrets = () => h.conductor.vault.secrets as FileSecrets
const audit = (action: string) =>
  store()
    .auditRows({ action, limit: 200 })
    .map((row) => ({ actor: row.actor, target: row.target, ...JSON.parse(row.detail_json) }))
const policy = (connections: string[]) => ({
  policy: {
    master: { spawnWorkers: true, maxWorkers: 4, adapters: ['fake'], connections },
  },
})

async function run(prompt: string, extra: Record<string, unknown> = {}): Promise<string[]> {
  const spawned = h.conductor.workers.spawn({ prompt, spawnedBy: 'test', ...extra })
  if (!spawned.ok) throw new Error(`spawn refused: ${spawned.rule}: ${spawned.message}`)
  await waitFor(() => {
    const state = store().worker(spawned.workerId)?.state
    return state !== 'starting' && state !== 'running'
  }, 'the worker to end')
  return store()
    .events(spawned.workerId)
    .filter((event) => event.type === 'text')
    .map((event) => (JSON.parse(event.payload_json) as { text: string }).text)
}
const toolsOf = (said: string[]) =>
  (JSON.parse(said[0] ?? '[]') as string[]).filter((name) => name.includes('__'))

/** A web session for the operator, made in the store: these tests are not about signing in. */
function session() {
  const id = randomToken(32)
  const csrf = randomToken(24)
  const operator = store().operators()[0]?.id as string
  store().addWebSession(sha256Hex(id), operator, csrf, store().now() + 3_600_000)
  return { cookie: `fm_session=${id}`, csrf }
}

async function web(path: string, body?: unknown, auth = session()) {
  const response = await fetch(`${h.conductor.web.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      cookie: auth.cookie,
      ...(body === undefined
        ? {}
        : { 'content-type': 'application/json', 'x-csrf-token': auth.csrf }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  })
  const text = await response.text()
  let json: Record<string, unknown> = {}
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: response.status, body: json, headers: response.headers }
}

const TOOLS = [
  {
    name: 'search',
    description: 'Searches notes.',
    inputSchema: { type: 'object' },
    annotations: { readOnlyHint: true },
  },
  { name: 'capture', description: 'Adds a note.', inputSchema: { type: 'object' } },
  { name: 'wipe', description: 'Deletes every note.', inputSchema: { type: 'object' } },
]

/**
 * A remote MCP server behind OAuth, with its own authorization server: protected-resource
 * metadata, authorization server metadata, dynamic registration, PKCE and refresh with
 * rotation. Or, with `header`, a server that wants a plain header instead.
 */
async function remote(options: { header?: string; expiresIn?: number } = {}) {
  const codes = new Map<string, { challenge: string; clientId: string; redirect: string }>()
  const access = new Set<string>()
  const refresh = new Set<string>()
  const seen = { calls: [] as string[], tokens: [] as string[], registered: 0, refreshed: 0 }
  let n = 0
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const url = new URL(req.url ?? '/', origin)
      const text = Buffer.concat(chunks).toString('utf8')
      const json = (status: number, body: unknown) =>
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
      if (url.pathname === '/.well-known/oauth-protected-resource/mcp') {
        return json(200, {
          resource: `${origin}/mcp`,
          authorization_servers: [`${origin}/auth`],
          scopes_supported: ['notes'],
        })
      }
      if (url.pathname === '/.well-known/oauth-authorization-server/auth') {
        return json(200, {
          issuer: `${origin}/auth`,
          authorization_endpoint: `${origin}/auth/authorize`,
          token_endpoint: `${origin}/auth/token`,
          registration_endpoint: `${origin}/auth/register`,
          code_challenge_methods_supported: ['S256'],
        })
      }
      if (url.pathname === '/auth/register') {
        seen.registered++
        const asked = JSON.parse(text)
        expect(asked.token_endpoint_auth_method).toBe('none')
        return json(201, { client_id: 'client-1', redirect_uris: asked.redirect_uris })
      }
      if (url.pathname === '/auth/authorize') {
        // The operator approves at once.
        const q = url.searchParams
        expect(q.get('code_challenge_method')).toBe('S256')
        expect(q.get('resource')).toBe(`${origin}/mcp`)
        expect(q.get('scope')).toBe('notes')
        const code = `code-${++n}`
        codes.set(code, {
          challenge: q.get('code_challenge') as string,
          clientId: q.get('client_id') as string,
          redirect: q.get('redirect_uri') as string,
        })
        const back = new URL(q.get('redirect_uri') as string)
        back.searchParams.set('code', code)
        back.searchParams.set('state', q.get('state') as string)
        return void res.writeHead(302, { location: back.toString() }).end()
      }
      if (url.pathname === '/auth/token') {
        const form = new URLSearchParams(text)
        const issue = () => {
          const token = `access-${++n}`
          const next = `refresh-${n}`
          access.add(token)
          refresh.add(next)
          return json(200, {
            access_token: token,
            refresh_token: next,
            token_type: 'Bearer',
            expires_in: options.expiresIn ?? 3600,
          })
        }
        if (form.get('grant_type') === 'authorization_code') {
          const code = codes.get(form.get('code') ?? '')
          codes.delete(form.get('code') ?? '')
          const verifier = form.get('code_verifier') ?? ''
          const challenge = createHash('sha256').update(verifier).digest('base64url')
          if (
            !code ||
            code.challenge !== challenge ||
            code.redirect !== form.get('redirect_uri') ||
            code.clientId !== form.get('client_id')
          ) {
            return json(400, { error: 'invalid_grant' })
          }
          return issue()
        }
        if (form.get('grant_type') === 'refresh_token') {
          const old = form.get('refresh_token') ?? ''
          if (!refresh.delete(old)) return json(400, { error: 'invalid_grant' })
          seen.refreshed++
          return issue()
        }
        return json(400, { error: 'unsupported_grant_type' })
      }
      if (url.pathname === '/mcp') {
        const auth = req.headers.authorization ?? ''
        const ok = options.header
          ? req.headers['x-api-key'] === options.header
          : access.has(auth.replace(/^Bearer /, ''))
        if (!ok) {
          return void res
            .writeHead(401, {
              'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
            })
            .end()
        }
        seen.tokens.push(options.header ? 'header' : auth.replace(/^Bearer /, ''))
        const message = JSON.parse(text)
        if (message.id === undefined) return void res.writeHead(202).end()
        if (message.method === 'tools/call') seen.calls.push(message.params.name)
        const result =
          message.method === 'initialize'
            ? {
                protocolVersion: message.params.protocolVersion,
                capabilities: { tools: {} },
                serverInfo: { name: 'notes', version: '0' },
              }
            : message.method === 'tools/list'
              ? // Two tools per page, so every listing follows nextCursor.
                (() => {
                  const from = Number(message.params?.cursor ?? 0)
                  const next = from + 2 < TOOLS.length ? String(from + 2) : undefined
                  return {
                    tools: TOOLS.slice(from, from + 2),
                    ...(next ? { nextCursor: next } : {}),
                  }
                })()
              : { content: [{ type: 'text', text: `${message.params.name} done` }] }
        return json(200, { jsonrpc: '2.0', id: message.id, result })
      }
      res.writeHead(404).end()
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
  return { url, seen }
}

/** Opens the authorization link as the operator's browser would, up to the conductor's page. */
async function authorize(link: string) {
  const approved = await fetch(link, { redirect: 'manual' })
  const back = approved.headers.get('location') as string
  const callback = await fetch(back, { redirect: 'manual' })
  return { back, status: callback.status, location: callback.headers.get('location') }
}

describe('custom MCP servers (acceptance 26)', () => {
  it('(a, d) a remote server with a header secret and a local one reach an allowed worker with only their allowed tools', async () => {
    await start()
    const { url, seen } = await remote({ header: HEADER_SECRET })
    const alpha = await h.addNode('alpha')
    await h.allow(alpha, 'personal-account', policy(['notes', 'local']))
    await h.allow(alpha, 'second-account', policy(['notes', 'local']))
    secrets().set('NOTES_KEY', HEADER_SECRET)
    const who = { allowedAccounts: ['personal-account'], allowedNodes: ['alpha'] }
    // Added from the web form, as the Connections page does.
    const added = await web('/api/connections', {
      id: 'notes',
      service: 'notes',
      brandsOutput: 'no',
      ...who,
      config: {
        kind: 'mcp-http',
        url,
        headers: { 'X-Api-Key': 'NOTES_KEY' },
        tools: { search: 'read', capture: 'write', wipe: 'blocked' },
      },
    })
    expect(added.status).toBe(201)
    h.conductor.connections.add(
      {
        id: 'local',
        service: 'scratch',
        brandsOutput: 'no',
        ...who,
        allowedProjects: ['site'],
        config: { kind: 'mcp-stdio', command: [NODE, ECHO_MCP], tools: { echo: 'read' } },
      },
      'operator',
    )

    const said = await run(
      '!tools\n!mcp notes__search {}\n!mcp notes__capture {"text":"x"}\n!mcp notes__wipe {}\n!mcp local__echo {"text":"hi"}\n!mcp local__post {"text":"no"}',
      { account: 'personal-account', project: 'site' },
    )
    expect(toolsOf(said).sort()).toEqual(['local__echo', 'notes__capture', 'notes__search'])
    expect(said.slice(1)).toEqual([
      'search done',
      'capture done',
      'MCP_ERROR: no such tool notes__wipe',
      'hi',
      'MCP_ERROR: no such tool local__post',
    ])
    expect(seen.calls).toEqual(['search', 'capture'])

    // Another project: the local server is not there. Another account: neither is.
    expect(toolsOf(await run('!tools', { account: 'personal-account', project: 'blog' }))).toEqual([
      'notes__capture',
      'notes__search',
    ])
    expect(toolsOf(await run('!tools', { account: 'second-account', project: 'site' }))).toEqual([])

    // (d) The header's value is in no configuration, log, event, audit row or file on disk: the
    // conductor's and every node's (config, state, worker directories); the vault is sealed.
    const config = JSON.stringify(h.conductor.connections.list())
    expect(config).toContain('NOTES_KEY')
    const files = readdirSync(h.dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => readFileSync(join(entry.parentPath, entry.name)).toString('latin1'))
    expect(files.length).toBeGreaterThan(5)
    const everything = [
      config,
      ...files,
      JSON.stringify(store().auditRows({ limit: 1000 })),
      ...h.logs,
    ]
    for (const text of everything) expect(text).not.toContain(HEADER_SECRET)
    expect(audit('connection.delivered').length).toBeGreaterThan(0)
  })

  it('(b) test connection lists the tools of a remote server from the conductor and of a local one from a node', async () => {
    await start()
    const { url } = await remote({ header: HEADER_SECRET })
    const alpha = await h.addNode('alpha')
    await h.addNode('beta')
    await h.allow(alpha, 'personal-account', policy(['local']))
    secrets().set('NOTES_KEY', HEADER_SECRET)
    const c = h.conductor.connections
    c.add(
      {
        id: 'notes',
        service: 'notes',
        config: { kind: 'mcp-http', url, headers: { 'X-Api-Key': 'NOTES_KEY' } },
      },
      'operator',
    )
    c.add(
      {
        id: 'local',
        service: 'scratch',
        allowedNodes: ['alpha', 'beta'],
        config: { kind: 'mcp-stdio', command: [NODE, ECHO_MCP], tools: { echo: 'read' } },
      },
      'operator',
    )
    const tested = await web('/api/connections/notes/test', {})
    expect(tested.status).toBe(200)
    expect(tested.body.tools).toEqual([
      { name: 'search', description: 'Searches notes.', readOnlyHint: true, access: 'read' },
      { name: 'capture', description: 'Adds a note.', readOnlyHint: false, access: 'write' },
      { name: 'wipe', description: 'Deletes every note.', readOnlyHint: false, access: 'write' },
    ])
    const local = await web('/api/connections/local/test', { node: 'alpha' })
    expect(local.body.tools).toEqual([
      expect.objectContaining({ name: 'echo', access: 'read' }),
      expect.objectContaining({ name: 'post', access: 'blocked' }),
    ])
    // A local server needs a node, and one whose policy lists it.
    expect((await web('/api/connections/local/test', {})).status).toBe(400)
    const refused = await web('/api/connections/local/test', { node: 'beta' })
    expect(refused.status).toBe(400)
    expect(refused.body.error).toMatch(/does not list the connection local|no policy/)

    // The marks the operator picks are kept and apply to the next worker.
    expect(
      (await web('/api/connections/notes/tools', { tools: { search: 'read', wipe: 'nope' } }))
        .status,
    ).toBe(400)
    await web('/api/connections/notes/tools', { tools: { search: 'read' } })
    expect(c.get('notes')?.config).toMatchObject({ tools: { search: 'read' } })
    expect(audit('connection.tested').map((row) => row.ok)).toEqual([false, false, true, true])
    // Without a session or the form token, nothing.
    const bare = await fetch(`${h.conductor.web.url}/api/connections/notes/test`, {
      method: 'POST',
    })
    expect(bare.status).toBe(401)
    const auth = session()
    expect((await web('/api/connections/notes/test', {}, { ...auth, csrf: 'forged' })).status).toBe(
      403,
    )
  })

  it('(a, b, d) the Connections page adds a remote server with a new vault secret, tests it and keeps its tool marks and scope', async () => {
    await start()
    const { url } = await remote({ header: HEADER_SECRET })
    await h.addNode('alpha')
    await h.addNode('beta')
    secrets().set('OTHER_KEY', 'other-value')
    const auth = session()
    const page = async (path: string) =>
      (await fetch(`${h.conductor.web.url}${path}`, { headers: { cookie: auth.cookie } })).text()

    // The dialog picks nodes, accounts and vault secrets from real data, never a typed value.
    const dialog = await page('/settings/connections?dialog=add')
    expect(dialog).toContain('data-mcp-add="remote"')
    expect(dialog).toContain('name="nodes" value="alpha" checked')
    expect(dialog).toContain('<option value="OTHER_KEY"')
    expect(dialog).toContain('New secret…')
    expect(await page('/settings/connections?dialog=add-local')).toContain('name="command"')

    // "New secret…": stored in the vault by name, never echoed or audited with its value.
    const bad = await web('/api/vault/secrets', { name: 'no spaces', value: 'x' }, auth)
    expect(bad.status).toBe(400)
    const made = await web('/api/vault/secrets', { name: 'KB_KEY', value: HEADER_SECRET }, auth)
    expect(made).toMatchObject({ status: 201, body: { name: 'KB_KEY' } })
    expect((await web('/api/vault/secrets', { name: 'KB_KEY', value: 'y' }, auth)).status).toBe(409)
    expect(await secrets().get('KB_KEY')).toBe(HEADER_SECRET)

    // What the dialog's Save posts.
    const added = await web(
      '/api/connections',
      {
        id: 'kb',
        service: 'kb',
        allowedAccounts: [],
        allowedNodes: ['alpha'],
        allowedProjects: [],
        config: { kind: 'mcp-http', url, headers: { 'X-Api-Key': 'KB_KEY' }, oauth: false },
      },
      auth,
    )
    expect(added.status).toBe(201)
    const list = await page('/settings/connections')
    expect(list).toContain('href="/settings/connections/kb"')
    expect(list).toContain('Custom MCP · remote · Headers')

    // The connection's page tests itself on arrival, lists the tools and saves the marks.
    const one = await page('/settings/connections/kb?test=1')
    expect(one).toMatch(/data-mcp-test="kb"[^>]*data-auto/)
    expect(one).toContain('data-tool-template')
    expect(one).toContain('name="nodes" value="alpha" checked')
    expect(one).toContain('name="nodes" value="beta">')
    const tested = await web('/api/connections/kb/test', {}, auth)
    expect(tested.body.tools).toHaveLength(3)
    await web(
      '/api/connections/kb/tools',
      { tools: { search: 'read', capture: 'write', wipe: 'blocked' } },
      auth,
    )
    const scoped = await web(
      '/api/connections/kb/scope',
      {
        allowedProjects: [],
        allowedAccounts: [],
        allowedNodes: ['alpha', 'beta'],
      },
      auth,
    )
    expect(scoped.status).toBe(200)
    expect(h.conductor.connections.get('kb')?.nodeIds).toHaveLength(2)
    expect((await web('/api/connections/kb/scope', { allowedNodes: ['ghost'] }, auth)).status).toBe(
      400,
    )
    const saved = await page('/settings/connections/kb')
    expect(saved).toContain('2 allowed')
    expect(saved).toMatch(/data-tool="wipe".*?value="blocked" checked/s)
    expect(saved).toMatch(/data-tool="search".*?value="read" checked/s)
    expect(await page('/settings/connections')).toContain('2 of 3 tools allowed')

    // Nothing shows or records the secret's value.
    const audit = JSON.stringify(store().auditRows({ limit: 500 }))
    for (const text of [list, one, saved, audit, ...h.logs])
      expect(text).not.toContain(HEADER_SECRET)
    expect(audit).toContain('"secret.set"')
  })

  it('a connection page keeps a scope project that is not registered, so Save does not widen it', async () => {
    await start()
    const { url } = await remote()
    const auth = session()
    await web(
      '/api/connections',
      {
        id: 'kb',
        service: 'kb',
        allowedProjects: ['not-registered'],
        config: { kind: 'mcp-http', url, oauth: false },
      },
      auth,
    )
    const page = await (
      await fetch(`${h.conductor.web.url}/settings/connections/kb`, {
        headers: { cookie: auth.cookie },
      })
    ).text()
    // Save posts the checked boxes; an empty project list would mean every project.
    expect(page).toContain('name="projects" value="not-registered" checked')
  })

  it('the Connections page shows an OAuth server that waits for its sign-in', async () => {
    await start()
    const { url } = await remote()
    const auth = session()
    await web(
      '/api/connections',
      { id: 'brain', service: 'brain', config: { kind: 'mcp-http', url, oauth: true } },
      auth,
    )
    const page = async (path: string) =>
      (await fetch(`${h.conductor.web.url}${path}`, { headers: { cookie: auth.cookie } })).text()
    expect(await page('/settings/connections')).toMatch(/Sign-in needed.*data-mcp-signin="brain"/s)
    const waiting = await page('/settings/connections/brain?dialog=signin')
    expect(waiting).toContain('data-signin-wait="brain"')
    expect(waiting).toMatch(/data-mcp-test="brain"[^>]*disabled/)
    const link = await web('/api/connections/brain/sign-in', {}, auth)
    expect(String(link.body.url)).toMatch(/code_challenge=/)
  })

  it('(d) a header secret that fetch refuses is not quoted in the error or the audit', async () => {
    await start()
    const { url } = await remote({ header: HEADER_SECRET })
    const broken = `${HEADER_SECRET}\nsecond-line`
    secrets().set('NOTES_KEY', broken)
    h.conductor.connections.add(
      {
        id: 'notes',
        service: 'notes',
        brandsOutput: 'no',
        config: { kind: 'mcp-http', url, headers: { 'X-Api-Key': 'NOTES_KEY' } },
      },
      'operator',
    )
    const tested = await web('/api/connections/notes/test', {})
    expect(tested.status).toBe(400)
    expect(JSON.stringify(tested.body)).not.toContain(HEADER_SECRET)
    expect(JSON.stringify(audit('connection.tested'))).not.toContain(HEADER_SECRET)
    expect(audit('connection.tested').at(-1)).toMatchObject({ ok: false })
  })

  it('(c) signs in to an OAuth server: discovery, registration, PKCE, callback, vault-only tokens, refresh', async () => {
    await start()
    const { url, seen } = await remote({ expiresIn: 30 })
    const alpha = await h.addNode('alpha')
    await h.allow(alpha, 'personal-account', policy(['brain']))
    const c = h.conductor.connections
    c.add(
      {
        id: 'brain',
        service: 'notes',
        brandsOutput: 'no',
        allowedAccounts: ['personal-account'],
        allowedNodes: ['alpha'],
        config: { kind: 'mcp-http', url, oauth: true },
      },
      'operator',
    )
    expect(c.get('brain')?.state).toBe('needs_sign_in')
    // Not signed in yet: a worker runs without it, and the audit says why.
    expect(toolsOf(await run('!tools'))).toEqual([])
    expect(audit('connection.unavailable').at(-1)).toMatchObject({ connection: 'brain' })

    const started = await web('/api/connections/brain/sign-in', {})
    const link = new URL(started.body.url as string)
    expect(link.searchParams.get('redirect_uri')).toBe(`${h.conductor.web.url}/oauth/callback`)
    expect(seen.registered).toBe(1)

    // A made-up state, or one with no code, is refused and changes nothing.
    const forged = await fetch(`${h.conductor.web.url}/oauth/callback?code=x&state=forged`)
    expect(forged.status).toBe(400)
    expect(c.get('brain')?.state).toBe('needs_sign_in')

    const done = await authorize(link.toString())
    expect(done.status).toBe(303)
    expect(done.location).toBe('/settings/connections/brain?connected=1&test=1')
    expect(c.get('brain')?.state).toBe('active')
    // The same callback again: the state was single-use.
    expect((await fetch(done.back)).status).toBe(400)

    // The token expires within the refresh margin: the spawn refreshes it first.
    const said = await run('!tools\n!mcp brain__search {}')
    expect(toolsOf(said)).toContain('brain__search')
    expect(said[1]).toBe('search done')
    expect(seen.refreshed).toBe(1)
    expect(seen.tokens.every((token) => token === 'access-3')).toBe(true)

    // Tokens are only in the vault: not in the store, the logs or the audit.
    const db = readFileSync(join(h.dir, 'conductor', 'fleetmind.sqlite')).toString('latin1')
    for (const text of [db, ...h.logs, JSON.stringify(store().auditRows({ limit: 1000 }))]) {
      expect(text).not.toMatch(/access-\d|refresh-\d/)
    }
    expect(audit('connection.oauth_connected')).toEqual([
      expect.objectContaining({ target: 'brain' }),
    ])

    // An expired state is refused too.
    const late = new URL((await web('/api/connections/brain/sign-in', {})).body.url as string)
    h.advance(11 * 60_000)
    expect((await authorize(late.toString())).status).toBe(400)
    // A second sign-in reuses the registered client, and abandoning it breaks nothing.
    expect(seen.registered).toBe(1)
    expect(c.get('brain')?.state).toBe('active')
    expect((await run('!mcp brain__search {}'))[0]).toBe('search done')

    // Removing the connection forgets its tokens.
    c.remove('brain', 'operator')
    await expect(c.signIn('brain', 'operator')).rejects.toThrow(/no connection/)
  })

  it('refuses an OAuth server without PKCE and a connection that wants OAuth and a token', async () => {
    await start()
    const server = createServer((req, res) => {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      if (req.url === '/.well-known/oauth-authorization-server') {
        res.writeHead(200, { 'content-type': 'application/json' })
        return void res.end(
          JSON.stringify({
            issuer: origin,
            authorization_endpoint: `${origin}/a`,
            token_endpoint: `${origin}/t`,
          }),
        )
      }
      res.writeHead(404).end()
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
    const c = h.conductor.connections
    c.add({ id: 'old', service: 'notes', config: { kind: 'mcp-http', url, oauth: true } }, 'x')
    await expect(c.signIn('old', 'operator')).rejects.toThrow(/PKCE/)
    expect(() =>
      c.add(
        {
          id: 'both',
          service: 'notes',
          config: { kind: 'mcp-http', url, oauth: true, secret: 'T' },
        },
        'x',
      ),
    ).toThrow(/OAuth or uses a static token/)
  })

  it('does the same from the chat: flags for headers, tools and projects, test and sign-in', async () => {
    await start()
    const { url } = await remote({ header: HEADER_SECRET })
    secrets().set('NOTES_KEY', HEADER_SECRET)
    const say = async (text: string) => {
      const id = await h.surface.say(text)
      return (
        await waitFor(
          () => h.surface.sent.find((message) => message.replyTo === id),
          `an answer to ${text}`,
        )
      ).text
    }
    expect(
      await say(
        `/connection add notes --kind mcp-http --service notes --url ${url} --headers X-Api-Key=NOTES_KEY --tools search=read,capture=write --projects site`,
      ),
    ).toMatch(/^Connection notes added/)
    expect(h.conductor.connections.get('notes')).toMatchObject({
      projects: ['site'],
      config: {
        headers: { 'X-Api-Key': 'NOTES_KEY' },
        tools: { search: 'read', capture: 'write' },
      },
    })
    expect(await say('/connection test notes')).toBe('search: read\ncapture: write\nwipe: blocked')
    await say('/connection set notes --tools all')
    expect(await say('/connection test notes')).toBe('search: read\ncapture: write\nwipe: write')
    expect(await say('/connection sign-in notes')).toMatch(
      /not a remote MCP server that signs in with OAuth/,
    )
  })
})

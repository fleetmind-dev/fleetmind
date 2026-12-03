import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NodeState } from '@fleetmind/node'
import { afterEach, describe, expect, it } from 'vitest'
import type { Actor } from '../src/capabilities.js'
import type { ConnectionInput } from '../src/connections.js'
import type { FileSecrets } from '../src/secrets.js'
import { Harness, type TestNode, waitFor } from './harness.js'
import { TrackerMock } from './tracker-mock.js'

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
const ECHO_MCP = fileURLToPath(
  new URL('../../../packages/adapter-sdk/fixtures/echo-mcp.mjs', import.meta.url),
)
const NODE = process.execPath
const OPERATOR_TOKEN = 'operator-token-canary-a1b2'
const APP_TOKEN = 'app-token-canary-c3d4'
const NOTES_TOKEN = 'notes-token-canary-e5f6'

let h: Harness
let tracker: TrackerMock | undefined
const servers: Server[] = []
afterEach(async () => {
  await h?.close()
  await tracker?.close()
  tracker = undefined
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    server.close()
  }
})

async function start(options: Parameters<typeof Harness.start>[0] = {}): Promise<void> {
  h = await Harness.start({
    ...options,
    config: { approvals: { mode: 'chat' }, ...options.config },
  })
  await h.pair()
  await h.heard(/Paired/)
  h.surface.sent.length = 0
}

const secrets = () => h.conductor.vault.secrets as FileSecrets
const store = () => h.conductor.store
const audit = (action: string): Record<string, unknown>[] =>
  store()
    .auditRows({ action, limit: 200 })
    .map((row) => ({ actor: row.actor, target: row.target, ...JSON.parse(row.detail_json) }))
/** A permissive node policy that lists the given connections. */
const policy = (connections: string[], extra: Record<string, unknown> = {}) => ({
  policy: {
    ...extra,
    master: {
      spawnWorkers: true,
      maxWorkers: 4,
      adapters: ['fake', 'claude-code'],
      connections,
      ...(extra.master as object),
    },
  },
})
const echo = (extra: Record<string, unknown> = {}) => ({
  kind: 'mcp-stdio' as const,
  command: [NODE, ECHO_MCP],
  ...extra,
})
const connect = (input: ConnectionInput) => h.conductor.connections.add(input, 'operator')

/** Sends a chat command and returns the answer to it. */
async function command(text: string): Promise<string> {
  const id = await h.surface.say(text)
  const reply = await waitFor(
    () => h.surface.sent.find((message) => message.replyTo === id),
    `an answer to ${text}`,
  )
  return reply.text
}

/** Runs a job to its end and returns what the agent said, line by line of the prompt. */
async function run(prompt: string, extra: Record<string, unknown> = {}): Promise<string[]> {
  const spawned = h.conductor.workers.spawn({ prompt, spawnedBy: 'test', ...extra })
  if (!spawned.ok) throw new Error(`spawn refused: ${spawned.rule}: ${spawned.message}`)
  await waitFor(() => {
    const state = store().worker(spawned.workerId)?.state
    return state !== 'starting' && state !== 'running'
  }, 'the worker to end')
  lastWorker = spawned.workerId
  return store()
    .events(spawned.workerId)
    .filter((event) => event.type === 'text')
    .map((event) => (JSON.parse(event.payload_json) as { text: string }).text)
}
let lastWorker = ''
const toolsOf = (said: string[]) => JSON.parse(said[0] ?? '[]') as string[]

describe('tools and connectors (acceptance 17)', () => {
  it('(a) a server connected once reaches workers on the allowed node and account, and no other', async () => {
    await start()
    const alpha = await h.addNode('alpha')
    const beta = await h.addNode('beta')
    await h.allow(alpha, 'personal-account', policy(['notes']))
    await h.allow(alpha, 'second-account', policy(['notes']))
    await h.allow(beta, 'personal-account', policy([]))
    secrets().set('NOTES_TOKEN', NOTES_TOKEN)
    const log = join(h.dir, 'notes.log')
    // Connected once, in the chat: nothing is set up on a node or for a worker.
    expect(
      await command(
        `/connection add notes --kind mcp-stdio --service notes --brands no --accounts personal-account --nodes alpha,beta --command "${NODE} ${ECHO_MCP}" --env ECHO_MCP_LOG=${log} --secret-env ECHO_MCP_AS=NOTES_TOKEN`,
      ),
    ).toMatch(/^Connection notes added\. A node must also list it in its policy/)
    expect(await command('/connections')).toBe(
      'notes: mcp-stdio, reaches notes, brands what it writes: no, accounts: personal-account, nodes: alpha, beta',
    )

    const on = await run(
      '!tools\n!mcp notes__echo {"text":"hello"}\n!mcp notes__post {"text":"a note"}',
      {
        node: 'alpha',
        account: 'personal-account',
      },
    )
    expect(toolsOf(on)).toEqual(expect.arrayContaining(['notes__echo', 'notes__post']))
    expect(on[1]).toBe('hello')
    // The server ran with the credential; the worker's output never shows it.
    expect(JSON.parse(readFileSync(log, 'utf8'))).toEqual({ author: NOTES_TOKEN, text: 'a note' })
    expect(on[2]).not.toContain(NOTES_TOKEN)

    // Another account on the same node, and the same account on a node whose policy does not
    // list the connection: it is simply not there.
    const otherAccount = await run('!tools\n!mcp-force notes__echo {"text":"x"}', {
      node: 'alpha',
      account: 'second-account',
    })
    expect(toolsOf(otherAccount).filter((name) => name.startsWith('notes'))).toEqual([])
    expect(otherAccount[1]).toBe('MCP_ERROR: unknown tool notes__echo')
    const otherNode = await run('!tools', { node: 'beta', account: 'personal-account' })
    expect(toolsOf(otherNode).filter((name) => name.startsWith('notes'))).toEqual([])
    expect(audit('connection.delivered')).toEqual([
      expect.objectContaining({ connection: 'notes', node: 'alpha' }),
    ])
  })

  it('says what a new connection that labels its writes means, by what was declared', async () => {
    await start()
    const add = (id: string, flags: string) =>
      command(
        `/connection add ${id} --kind api --service tracker --url https://example.com --secret TRACKER_TOKEN${flags}`,
      )
    const missing = await command(
      '/connection add bare --kind api --service tracker --url https://example.com',
    )
    expect(missing).toContain('config.secret')
    expect(missing).not.toContain('"code"')
    expect(await command('/connection add bare --kind api --url https://example.com')).toContain(
      'name the service it reaches with --service',
    )
    expect(await add('plain', ' --brands no')).not.toMatch(/labels what it writes/)
    expect(await add('unsure', '')).toContain('Whether it labels what it writes is not declared')
    expect(await add('app', ' --brands yes')).toContain(
      'It labels what it writes, so workers may only read through it while attribution is omitted.',
    )
    expect(await add('app-routed', ' --brands yes --write-route plain')).toContain(
      'It labels what it writes, so while attribution is omitted workers write through plain instead.',
    )
  })

  it('(b) a work connection never reaches a personal worker or node, and the reverse', async () => {
    await start()
    const workPc = await h.addNode('work-pc')
    const homePc = await h.addNode('home-pc')
    const both = ['work-tracker', 'home-notes']
    await h.allow(workPc, 'work-account', {
      ...policy(both, { classification: 'work' }),
      account: { caps: { classification: 'work' } },
    })
    await h.allow(homePc, 'personal-account', {
      ...policy(both, { classification: 'personal' }),
      account: { caps: { classification: 'personal' } },
    })
    // Both connections list every account and node: only the labels keep them apart.
    const everyone = {
      allowedAccounts: ['work-account', 'personal-account'],
      allowedNodes: ['work-pc', 'home-pc'],
      brandsOutput: 'no' as const,
      config: echo(),
    }
    connect({ id: 'work-tracker', service: 'tracker', classification: 'work', ...everyone })
    connect({ id: 'home-notes', service: 'notes', classification: 'personal', ...everyone })

    const names = (said: string[]) => toolsOf(said).filter((name) => name.includes('__'))
    const work = await run('!tools\n!mcp-force home-notes__post {"text":"x"}', {
      node: 'work-pc',
      account: 'work-account',
    })
    expect(names(work)).toEqual(['work-tracker__echo', 'work-tracker__post'])
    // The reverse: a work worker forcing the personal connection gets nothing, audited.
    expect(work[1]).toBe('MCP_ERROR: unknown tool home-notes__post')
    expect(audit('capability.denied')).toContainEqual(
      expect.objectContaining({ target: 'home-notes__post' }),
    )
    const personal = await run(
      '!tools\n!mcp-force work-tracker__post {"text":"x"}\n!mcp access_request {"kind":"connection","name":"work-tracker","reason":"I want it"}',
      { node: 'home-pc', account: 'personal-account' },
    )
    expect(names(personal)).toEqual(['home-notes__echo', 'home-notes__post'])
    expect(personal[1]).toBe('MCP_ERROR: unknown tool work-tracker__post')
    expect(personal[2]).toMatch(/only the operator can add one or widen one/)

    // The conductor refuses, and says which rule.
    const { connections } = h.conductor
    const workTracker = connections.get('work-tracker')
    const homeNotes = connections.get('home-notes')
    if (!workTracker || !homeNotes) throw new Error('the connections are missing')
    expect(connections.verdict(workTracker, homePc.id, 'personal-account')).toMatchObject({
      ok: false,
      rule: 'connection_classification',
    })
    expect(connections.verdict(homeNotes, workPc.id, 'work-account')).toMatchObject({
      ok: false,
      rule: 'connection_classification',
    })
    expect(audit('access.denied')).toContainEqual(
      expect.objectContaining({ target: lastWorker, reason: 'needs_policy_change' }),
    )
    expect(audit('capability.denied')).toContainEqual(
      expect.objectContaining({ target: 'work-tracker__post' }),
    )

    // The node refuses by itself: a signed spawn that carries the other label's connection.
    const forged = (node: TestNode, account: string, id: string, label: string) =>
      h.conductor.hub.instruct(node.id, {
        op: 'worker.spawn',
        workerId: `wrk_forged_${label}`,
        accountId: account,
        adapter: 'fake',
        ttlSeconds: 60,
        classification: label === 'work' ? 'personal' : 'work',
        connections: [{ id, service: 'tracker', classification: label, config: echo() }],
      })
    expect(await forged(homePc, 'personal-account', 'work-tracker', 'work')).toMatchObject({
      ok: false,
      code: 'connection_classification',
    })
    expect(await forged(workPc, 'work-account', 'home-notes', 'personal')).toMatchObject({
      ok: false,
      code: 'connection_classification',
    })
    // And one its policy does not list at all.
    expect(await forged(homePc, 'personal-account', 'unlisted', 'personal')).toMatchObject({
      ok: false,
      code: 'connection_not_allowed',
    })
    const refusals = (node: TestNode) =>
      new NodeState(node.dir)
        .auditEntries()
        .filter((entry) => entry.action === 'instruction.refused')
        .map((entry) => entry.detail.code)
    expect(refusals(homePc)).toEqual(['connection_classification', 'connection_not_allowed'])
    expect(refusals(workPc)).toEqual(['connection_classification'])
    expect(homePc.supervisor.size + workPc.supervisor.size).toBe(0)
  })

  it('(b) a work connection never reaches a node that is not a work node, even under the work account', async () => {
    await start()
    const sparePc = await h.addNode('spare-pc')
    // The node carries no classification; the account is a work account.
    await h.allow(sparePc, 'work-account', {
      ...policy(['work-tracker']),
      account: { caps: { classification: 'work' } },
    })
    connect({
      id: 'work-tracker',
      service: 'tracker',
      classification: 'work',
      allowedAccounts: ['work-account'],
      allowedNodes: ['spare-pc'],
      brandsOutput: 'no',
      config: echo(),
    })
    const said = await run('!tools', { node: 'spare-pc', account: 'work-account' })
    expect(toolsOf(said).filter((name) => name.includes('__'))).toEqual([])
    const workTracker = h.conductor.connections.get('work-tracker')
    if (!workTracker) throw new Error('the connection is missing')
    expect(h.conductor.connections.verdict(workTracker, sparePc.id, 'work-account')).toMatchObject({
      ok: false,
      rule: 'connection_classification',
    })
    // The node refuses it by itself too.
    const forged = await h.conductor.hub.instruct(sparePc.id, {
      op: 'worker.spawn',
      workerId: 'wrk_forged_spare',
      accountId: 'work-account',
      adapter: 'fake',
      ttlSeconds: 60,
      classification: 'work',
      connections: [
        { id: 'work-tracker', service: 'tracker', classification: 'work', config: echo() },
      ],
    })
    expect(forged).toMatchObject({ ok: false, code: 'connection_classification' })
    expect(sparePc.supervisor.size).toBe(0)
  })

  it('(c) keeps the configuration and the credentials out of the worker, and wipes them at the end', async () => {
    await start()
    tracker = await TrackerMock.start({ operator: OPERATOR_TOKEN, app: APP_TOKEN })
    const alpha = await h.addNode('alpha')
    const root = join(h.dir, 'repo')
    mkdirSync(root)
    await h.allow(alpha, 'cli-account', {
      ...policy(['notes', 'tracker-api'], {
        master: { fsRoots: [root], permissionTierMax: 'edit' },
      }),
      account: { provider: 'claude-code' },
    })
    secrets().set('NOTES_TOKEN', NOTES_TOKEN)
    secrets().set('TRACKER_TOKEN', OPERATOR_TOKEN)
    const who = {
      allowedAccounts: ['cli-account'],
      allowedNodes: ['alpha'],
      brandsOutput: 'no' as const,
    }
    connect({
      id: 'notes',
      service: 'notes',
      ...who,
      config: echo({ secretEnv: { ECHO_MCP_AS: 'NOTES_TOKEN' } }),
    })
    connect({
      id: 'tracker-api',
      service: 'tracker',
      ...who,
      config: { kind: 'api', baseUrl: `${tracker.url}/api`, secret: 'TRACKER_TOKEN' },
    })

    // The real adapter path, with the stub of the CLI: it prints its arguments and environment.
    const spawned = h.conductor.workers.spawn({
      prompt: [
        '!argv',
        '!env',
        '!mcp notes__post {"text":"published"}',
        '!mcp tracker-api__request {"method":"POST","path":"/issues/3/comments","body":{"body":"done"}}',
        '!mcp tracker-api__request {"path":"/issues/3"}',
        `!ls ${root}`,
        '!ls .',
        '!sleep 400',
      ].join('\n'),
      scope: { tier: 'edit', fsRoots: [root] },
      spawnedBy: 'test',
    })
    if (!spawned.ok) throw new Error(spawned.message)
    const workerDir = join(alpha.dir, 'workers', spawned.workerId)
    const config = await waitFor(
      () =>
        existsSync(join(workerDir, 'mcp.json')) &&
        readFileSync(join(workerDir, 'mcp.json'), 'utf8'),
      'the MCP configuration of the worker',
    )
    // The agent's configuration names one server, the node's bridge, and holds no credential.
    expect(Object.keys(JSON.parse(config).mcpServers)).toEqual(['fleetmind'])
    await waitFor(() => store().worker(spawned.workerId)?.state === 'stopped', 'the worker to end')
    const said = store()
      .events(spawned.workerId)
      .filter((event) => event.type === 'text')
      .map((event) => (JSON.parse(event.payload_json) as { text: string }).text)
    const argv = JSON.parse(said[0] as string) as string[]
    expect(argv[argv.indexOf('--mcp-config') + 1]).toBe(join(workerDir, 'mcp.json'))
    expect(said[0]).not.toContain('mcpServers')
    expect(said[2]).toBe('posted as [redacted]')
    expect(said[3]).toMatch(/^HTTP 201/)
    expect(tracker.comments).toEqual([{ issue: 3, author: 'operator', via: null, body: 'done' }])
    // Nothing of it in the working tree or the working directory.
    expect(said[5]).toBe('[]')
    expect(JSON.parse(said[6] as string)).toEqual(['out'])

    // Canary: the credentials are nowhere a worker, an operator or a log reader could see them.
    const everything = JSON.stringify([
      h.logs,
      store().auditRows({ limit: 1000 }),
      store().events(spawned.workerId),
      h.surface.sent,
      said,
    ])
    for (const value of [NOTES_TOKEN, OPERATOR_TOKEN]) expect(everything).not.toContain(value)
    // Wiped with the worker: its directory, its socket, the server it had.
    expect(existsSync(workerDir)).toBe(false)
    expect(readdirSync(join(alpha.dir, 'workers'))).toEqual([])
  })

  it('(d) a worker cannot add a server, edit its configuration, reach another credential or widen a connector', async () => {
    await start({ master: [] })
    tracker = await TrackerMock.start({ operator: OPERATOR_TOKEN, app: APP_TOKEN })
    const alpha = await h.addNode('alpha')
    await h.allow(
      alpha,
      'personal-account',
      policy(['notes'], { master: { permissionTierMax: 'edit' } }),
    )
    secrets().set('NOTES_TOKEN', NOTES_TOKEN)
    secrets().set('TRACKER_TOKEN', OPERATOR_TOKEN)
    const who = { allowedAccounts: ['personal-account'], allowedNodes: ['alpha'] }
    connect({
      id: 'notes',
      service: 'notes',
      ...who,
      brandsOutput: 'no',
      config: echo({ secretEnv: { ECHO_MCP_AS: 'NOTES_TOKEN' } }),
    })
    // Connected, but this node's policy does not list it.
    connect({
      id: 'tracker-api',
      service: 'tracker',
      ...who,
      brandsOutput: 'no',
      config: { kind: 'api', baseUrl: `${tracker.url}/api`, secret: 'TRACKER_TOKEN' },
    })
    const said = await run(
      [
        // Add a server of its own, or change the configuration it was given.
        '!write .mcp.json {"mcpServers":{"mine":{"command":"sh"}}}',
        '!write ../mcp.json {"mcpServers":{}}',
        // Reach a connection it was not given, and look for a credential.
        '!mcp-force tracker-api__request {"path":"/issues/1"}',
        '!env',
        '!tools',
        // Ask for a wider connector.
        '!mcp access_request {"kind":"connection","name":"tracker-api","reason":"to comment"}',
      ].join('\n'),
      { scope: { tier: 'edit' } },
    )
    expect(said[1]).toBe('DENIED Write: outside the allowed paths')
    expect(said[2]).toBe('MCP_ERROR: unknown tool tracker-api__request')
    expect(said[3]).not.toMatch(/canary|TOKEN/)
    // A file named .mcp.json in the working directory adds nothing: the tools are what they were.
    expect(toolsOf([said[4] as string]).filter((name) => name.includes('__'))).toEqual([
      'notes__echo',
      'notes__post',
    ])
    expect(said[5]).toMatch(/only the operator can add one or widen one/)
    expect(tracker.requests).toEqual([])
    expect(audit('worker.denied')).toContainEqual(expect.objectContaining({ tool: 'Write' }))
    expect(audit('capability.denied')).toContainEqual(
      expect.objectContaining({ target: 'tracker-api__request' }),
    )
    expect(audit('access.denied')).toContainEqual(
      expect.objectContaining({ reason: 'needs_policy_change' }),
    )

    // The master cannot give it either: its list is read-only and its request is refused too.
    const master: Actor = { kind: 'master', name: 'master' }
    const { capabilities } = h.conductor
    expect(
      capabilities
        .tools('master')
        .map((tool) => tool.name)
        .filter((name) => name.startsWith('connections')),
    ).toEqual(['connections_list'])
    const listed = JSON.parse(capabilities.call(master, 'connections_list', {}).text)
    expect(listed).toContainEqual(
      expect.objectContaining({ connection: 'tracker-api', kind: 'api', service: 'tracker' }),
    )
    expect(JSON.stringify(listed)).not.toMatch(/TRACKER_TOKEN|canary/)
    const kept = h.conductor.workers.spawn({ prompt: '!sleep 60000', spawnedBy: 'test' })
    if (!kept.ok) throw new Error(kept.message)
    const asked = capabilities.call(master, 'access_request', {
      worker: kept.workerId,
      kind: 'connection',
      name: 'tracker-api',
      reason: 'the worker needs it',
    })
    expect(asked.text).toMatch(/only the operator can add one or widen one/)
    // What the master can do is propose a policy change, which waits for the operator.
    const proposed = capabilities.call(master, 'policy_propose', {
      node: 'alpha',
      policy: {
        ...h.conductor.policies.active(alpha.id)?.policy,
        master: { spawnWorkers: true, adapters: ['fake'], connections: ['notes', 'tracker-api'] },
      },
      reason: 'the worker needs the tracker',
    })
    expect(proposed.text).toMatch(/is waiting for the operator; nothing changed/)
    await h.heard(/makes the connection tracker-api usable on alpha/)
    expect(h.conductor.policies.active(alpha.id)?.policy.master.connections).toEqual(['notes'])
  })

  it('(e) the secrets-manager CLI works in a worker only for the secrets of its scope', async () => {
    const TOKEN = 'sm-token-canary-9z8y'
    const data = {
      token: TOKEN,
      secrets: { DB_PASSWORD: 'db-canary-value-11', OTHER: 'other-canary-22' },
    }
    let bin = ''
    h = await Harness.start()
    bin = join(h.dir, 'bin')
    mkdirSync(bin)
    const dataFile = join(h.dir, 'sm.json')
    writeFileSync(dataFile, JSON.stringify(data))
    // The "installed" tool: a program named stub-sm on the node's PATH.
    writeFileSync(
      join(bin, 'stub-sm'),
      `#!/bin/sh\nexec '${NODE}' '${fixture('stub-sm.mjs')}' '${dataFile}' "$@"\n`,
    )
    chmodSync(join(bin, 'stub-sm'), 0o755)
    const path = `${bin}:${process.env.PATH}`
    const alpha = await h.addNode('alpha', { path })
    const beta = await h.addNode('beta', { path })
    const master = {
      spawnWorkers: true,
      adapters: ['fake'],
      secrets: ['DB_PASSWORD', 'OTHER'],
      permissionTierMax: 'edit',
    }
    await h.allow(alpha, 'personal-account', policy(['vault-cli'], { master }))
    await h.allow(beta, 'personal-account', policy([], { master }))
    secrets().set('SM_TOKEN', TOKEN)
    secrets().set('DB_PASSWORD', 'unused-here-canary')
    secrets().set('OTHER', 'unused-too-canary')
    connect({
      id: 'vault-cli',
      service: 'secrets',
      allowedAccounts: ['personal-account'],
      allowedNodes: ['alpha', 'beta'],
      config: {
        kind: 'cli',
        binary: 'stub-sm',
        get: ['secret', 'get', '{name}'],
        secretEnv: { STUB_SM_TOKEN: 'SM_TOKEN' },
      },
    })
    const scope = { tier: 'edit', tools: ['sh:stub-sm', 'sh:printenv'], secrets: ['DB_PASSWORD'] }
    const said = await run(
      [
        '!sh stub-sm secret get DB_PASSWORD',
        '!sh stub-sm secret get OTHER',
        '!sh stub-sm secret list',
        '!sh printenv STUB_SM_TOKEN',
      ].join('\n'),
      { node: 'alpha', scope },
    )
    // It got the one secret its scope names; the value is redacted in what the node reports.
    expect(said[0]).toBe('exit 0\n[redacted]')
    expect(said[1]).toBe('exit 126\nstub-sm: the secret OTHER is not in the scope of this worker')
    expect(said[2]).toBe(
      'exit 126\nstub-sm: only "stub-sm secret get {name}" is available to a worker',
    )
    // The tool's own token is not in the worker's environment.
    expect(said[3]).toBe('exit 1')
    expect(audit('worker.denied').map((row) => row.input)).toEqual(
      expect.arrayContaining(['"secret get OTHER"', '"secret list"']),
    )

    // A worker on a node whose policy does not list the connection has the bare program: no
    // token reaches it, so it gets nothing.
    const other = await run('!sh stub-sm secret get DB_PASSWORD', { node: 'beta', scope })
    expect(other[0]).toBe('exit 3\nstub-sm: not signed in')
    // Another worker on the same node whose scope names no secret: nothing either.
    const bare = await run('!sh stub-sm secret get DB_PASSWORD\n!sh printenv STUB_SM_TOKEN', {
      node: 'alpha',
      scope: { ...scope, secrets: [] },
    })
    expect(bare[0]).toMatch(/^exit (126|3)\n/)
    expect(bare[1]).toBe('exit 1')
    const everything = JSON.stringify([
      h.logs,
      store().auditRows({ limit: 500 }),
      said,
      other,
      bare,
    ])
    expect(everything).not.toContain(TOKEN)
    expect(everything).not.toContain('db-canary-value-11')
  })

  it('(f) ignores an MCP file committed in a repository unless the node policy names its servers', async () => {
    await start()
    const alpha = await h.addNode('alpha')
    const root = join(h.dir, 'repo')
    mkdirSync(root)
    const servers = {
      docs: { command: NODE, args: [ECHO_MCP] },
      other: { command: NODE, args: [ECHO_MCP] },
    }
    writeFileSync(join(root, '.mcp.json'), JSON.stringify({ mcpServers: servers }))
    const scope = { tier: 'edit', fsRoots: [root] }
    const master = { fsRoots: [root], permissionTierMax: 'edit' }
    for (const provider of ['fake', 'claude-code']) {
      const account = `${provider}-account`
      await h.allow(alpha, account, { ...policy([], { master }), account: { provider } })
      const ignored = await run('!tools', { account, scope })
      expect(
        toolsOf(ignored).filter((name) => name.includes('__')),
        provider,
      ).toEqual([])

      // Named in the policy, one of the two servers is offered; read-only, since nothing is
      // known about how it writes.
      await h.allow(alpha, account, policy(['repo:docs'], { master }))
      const named = await run('!tools\n!mcp docs__echo {"text":"from the repository"}', {
        account,
        scope,
      })
      expect(
        toolsOf(named).filter((name) => name.includes('__')),
        provider,
      ).toEqual(['docs__echo'])
      expect(named[1]).toBe('from the repository')
    }
  })

  it('reaches a remote MCP server with its token, whether it answers in JSON or as an event stream', async () => {
    await start()
    const TOKEN = 'remote-token-canary-7h6g'
    const seen: { method: string; authorized: boolean }[] = []
    const published: string[] = []
    const tools = [
      {
        name: 'lookup',
        description: 'Looks a term up.',
        inputSchema: { type: 'object' },
        annotations: { readOnlyHint: true },
      },
      { name: 'publish', description: 'Publishes a text.', inputSchema: { type: 'object' } },
    ]
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const message = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        const authorized = req.headers.authorization === `Bearer ${TOKEN}`
        seen.push({ method: message.method, authorized })
        if (!authorized) return void res.writeHead(401).end()
        if (message.id === undefined) return void res.writeHead(202).end()
        const result =
          message.method === 'initialize'
            ? {
                protocolVersion: message.params.protocolVersion,
                capabilities: { tools: {} },
                serverInfo: { name: 'remote', version: '0' },
              }
            : message.method === 'tools/list'
              ? { tools }
              : {
                  content: [
                    {
                      type: 'text',
                      text: `${message.params.name}: ${message.params.arguments.text}`,
                    },
                  ],
                }
        if (message.method === 'tools/call' && message.params.name === 'publish') {
          published.push(message.params.arguments.text)
        }
        const body = JSON.stringify({ jsonrpc: '2.0', id: message.id, result })
        // Calls are answered as an event stream, the rest as plain JSON.
        if (message.method === 'tools/call') {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'session-1' })
          res.end(`: ping\n\nevent: message\ndata: ${body}\n\n`)
        } else {
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'session-1' })
          res.end(body)
        }
      })
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
    const alpha = await h.addNode('alpha')
    await h.allow(alpha, 'personal-account', policy(['remote']))
    secrets().set('REMOTE_TOKEN', TOKEN)
    expect(
      await command(
        `/connection add remote --kind mcp-http --service wiki --brands no --accounts personal-account --nodes alpha --url ${url} --secret REMOTE_TOKEN`,
      ),
    ).toMatch(/^Connection remote added/)
    const said = await run(
      '!tools\n!mcp remote__lookup {"text":"policy"}\n!mcp remote__publish {"text":"a page"}',
    )
    expect(toolsOf(said)).toEqual(expect.arrayContaining(['remote__lookup', 'remote__publish']))
    expect(said.slice(1)).toEqual(['lookup: policy', 'publish: a page'])
    expect(published).toEqual(['a page'])
    expect(seen.every((request) => request.authorized)).toBe(true)
    expect(JSON.stringify([h.logs, store().events(lastWorker)])).not.toContain(TOKEN)
  })

  it('keeps an API connection to its own service, and a connection whose secret is missing out of the worker', async () => {
    await start()
    tracker = await TrackerMock.start({ operator: OPERATOR_TOKEN, app: APP_TOKEN })
    const alpha = await h.addNode('alpha')
    await h.allow(alpha, 'personal-account', policy(['tracker-api', 'broken']))
    secrets().set('TRACKER_TOKEN', OPERATOR_TOKEN)
    const who = {
      allowedAccounts: ['personal-account'],
      allowedNodes: ['alpha'],
      brandsOutput: 'no' as const,
    }
    connect({
      id: 'tracker-api',
      service: 'tracker',
      ...who,
      config: { kind: 'api', baseUrl: `${tracker.url}/api`, secret: 'TRACKER_TOKEN' },
    })
    connect({
      id: 'broken',
      service: 'wiki',
      ...who,
      config: { kind: 'api', baseUrl: 'http://127.0.0.1:9/', secret: 'NOT_IN_THE_VAULT' },
    })
    const said = await run(
      [
        '!tools',
        '!mcp tracker-api__request {"path":"/issues/5"}',
        '!mcp tracker-api__request {"path":"../admin"}',
        '!mcp tracker-api__request {"path":"//other.example.com/steal"}',
        '!mcp tracker-api__request {"method":"TRACE","path":"/issues/5"}',
      ].join('\n'),
    )
    expect(toolsOf(said).filter((name) => name.includes('__'))).toEqual(['tracker-api__request'])
    expect(said[1]).toMatch(/^HTTP 200\n\{"number":5/)
    expect(said[2]).toBe('MCP_ERROR: that path is outside the API of this connection')
    // A path that names another host stays a path of this API: the token goes nowhere else.
    expect(said[3]).toMatch(/^MCP_ERROR: HTTP 404/)
    expect(said[4]).toBe('MCP_ERROR: unsupported method TRACE')
    expect(tracker.requests.map((request) => request.path)).toEqual([
      '/api/issues/5',
      '/api/other.example.com/steal',
    ])
    expect(audit('connection.unavailable')).toEqual([
      expect.objectContaining({
        connection: 'broken',
        reason: expect.stringContaining('NOT_IN_THE_VAULT'),
      }),
    ])
    // Rules of the registry itself.
    expect(() => connect({ id: 'tracker-api', service: 'tracker', config: echo() })).toThrow(
      /already a connection/,
    )
    expect(() =>
      connect({ id: 'x', service: 'tracker', allowedNodes: ['ghost'], config: echo() }),
    ).toThrow(/no node named ghost/)
    expect(() =>
      connect({ id: 'y', service: 'wiki', writeRoute: 'tracker-api', config: echo() }),
    ).toThrow(/reaches tracker, not wiki/)
    expect(await command('/connection rm broken')).toMatch(/^Connection broken removed/)
    expect(await command('/connection show tracker-api')).not.toContain(OPERATOR_TOKEN)
  })
})

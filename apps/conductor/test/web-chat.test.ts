import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { accountProfileDir, deviceHint } from '@fleetmind/node'
import { afterEach, describe, expect, it } from 'vitest'
import type { ThreadRow } from '../src/store.js'
import { Harness, openLink, sleep, type TestNode, waitFor } from './harness.js'

const said = (pattern: string) => `^New message from the operator:\\n[^\\n]*${pattern}`
const scenario = [
  {
    match: said('long job (\\w+)'),
    do: [
      '!mcp threads_open {"title":"Long job $1","prompt":"!echo working on $1\\n!input\\n!echo finished $1"}',
      '!echo Started $1.',
    ],
  },
  // The master acting in other chats for the operator (PLAN 5.18).
  { match: said('tell (t\\d+): (.*)'), do: ['!mcp threads_send {"thread":"$1","message":"$2"}'] },
  { match: said('what is (t\\d+) doing'), do: ['!mcp threads_read {"thread":"$1"}'] },
  {
    match: said('(t\\d+) on (\\S+)'),
    do: ['!mcp threads_setModel {"thread":"$1","model":"$2"}'],
  },
  { match: said('again (t\\d+)'), do: ['!mcp threads_restart {"thread":"$1"}'] },
  { match: said('halt (t\\d+)'), do: ['!mcp threads_stop {"thread":"$1"}'] },
  {
    match: said('ask (\\w+) to (.*)'),
    do: ['!mcp nodes_chat_send {"node":"$1","message":"$2"}'],
  },
]

let h: Harness
let node: TestNode
afterEach(() => h?.close())

async function start(options: Parameters<typeof Harness.start>[0] = {}): Promise<void> {
  h = await Harness.start({
    master: scenario,
    ...options,
    config: { approvals: { mode: 'chat' }, notifications: { level: 'all' }, ...options.config },
  })
  node = await h.addNode('alpha')
  await h.allow(node, 'personal-account', {
    account: { maxConcurrent: 8 },
    policy: { master: { spawnWorkers: true, maxWorkers: 8, adapters: ['fake'] } },
  })
  await h.pair()
  await h.heard(/Paired/)
  h.surface.sent.length = 0
}

const url = (path: string) => `${h.conductor.web.url}${path}`
type Body = Record<string, unknown>
async function get(path: string, cookie?: string) {
  const response = await fetch(url(path), { headers: cookie ? { cookie } : {} })
  return { status: response.status, body: (await response.json()) as Body }
}
async function post(path: string, body: Body, auth: { cookie?: string; csrf?: string } = {}) {
  const response = await fetch(url(path), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(auth.cookie ? { cookie: auth.cookie } : {}),
      ...(auth.csrf ? { 'x-csrf-token': auth.csrf } : {}),
    },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: (await response.json()) as Body }
}

async function signIn(): Promise<{ cookie: string; csrf: string }> {
  const id = await h.surface.say('/web')
  const reply = await waitFor(() => h.surface.sent.find((m) => m.replyTo === id), 'the link')
  const link = /(http:\/\/\S+)/.exec(reply.text)?.[1] as string
  const response = await openLink(link)
  const cookie = (response.headers.get('set-cookie') ?? '').split(';')[0] as string
  const settings = await get('/api/settings', cookie)
  return { cookie, csrf: settings.body.csrf as string }
}

interface Item {
  from: string
  text: string
  thread?: string
}
const messages = async (chat: string, cookie: string) =>
  (await get(`/api/chats/${chat}`, cookie)).body.messages as Item[]
const heardIn = (chat: string, cookie: string, pattern: RegExp) =>
  waitFor(
    async () =>
      (await messages(chat, cookie)).find((m) => m.from === 'fleet' && pattern.test(m.text)),
    `a message matching ${pattern} in the web chat`,
  )

describe('web chat targets (PLAN 5.18)', () => {
  it('opens the chat of a task that finished before anyone opened it, read-only', async () => {
    await start()
    const auth = await signIn()
    const thread = h.conductor.threads.open(
      { title: 'Quick job', prompt: '!echo quick result' },
      { actor: 'operator' },
    )
    const tag = h.conductor.threads.tag(thread)
    await waitFor(() => h.conductor.store.thread(thread.id)?.state === 'done', 'the task done')
    const opened = await post('/api/chats', { target: 'thread', id: tag }, auth)
    expect(opened).toMatchObject({ status: 200, body: { thread: tag, open: false } })
    const view = await get(`/api/chats/${opened.body.id}`, auth.cookie)
    expect(JSON.stringify(view.body.timeline)).toContain('quick result')
    const page = await (
      await fetch(url(`/chats/task/${tag}`), { headers: { cookie: auth.cookie } })
    ).text()
    expect(page).toContain('Quick job')
    expect(page).not.toContain('This chat is not available')
    const late = await post(`/api/chats/${opened.body.id}/messages`, { text: 'more' }, auth)
    expect(late.status).toBe(409)
  })

  it('talks to the master, never blocks, and opens a task chat from a reply', async () => {
    await start()
    const auth = await signIn()
    const opened = await post('/api/chats', { target: 'master' }, auth)
    expect(opened).toMatchObject({ status: 200, body: { target: 'master', open: true } })
    const chat = opened.body.id as string
    // The same target gives the same chat.
    expect((await post('/api/chats', { target: 'master' }, auth)).body.id).toBe(chat)

    expect(
      await post(`/api/chats/${chat}/messages`, { text: 'long job alpha' }, auth),
    ).toMatchObject({
      status: 202,
    })
    await heardIn(chat, auth.cookie, /Started alpha\./)
    const card = await heardIn(chat, auth.cookie, /^\[t1\] started/)
    expect(card.thread).toBe('t1')
    // While the task runs, the composer takes more.
    const second = await post(`/api/chats/${chat}/messages`, { text: 'long job beta' }, auth)
    expect(second.status).toBe(202)
    await heardIn(chat, auth.cookie, /Started beta\./)

    // One click: the task's own chat. Messages there go to its worker, not to the master.
    const task = await post('/api/chats', { target: 'thread', id: card.thread }, auth)
    expect(task.body).toMatchObject({ target: 'thread', thread: 't1', open: true })
    const taskChat = task.body.id as string
    await post(`/api/chats/${taskChat}/messages`, { text: 'go on' }, auth)
    await heardIn(taskChat, auth.cookie, /^Sent to t1\.$/)
    await heardIn(chat, auth.cookie, /^\[t1\] done: finished alpha/)
    const view = await get(`/api/chats/${taskChat}`, auth.cookie)
    expect(view.body).toMatchObject({ open: false, state: 'done' })
    expect(JSON.stringify(view.body.timeline)).toContain('finished alpha')
    // A finished task's chat stays readable and takes nothing new.
    const late = await post(`/api/chats/${taskChat}/messages`, { text: 'more' }, auth)
    expect(late).toMatchObject({
      status: 409,
      body: { error: expect.stringMatching(/t1 is done/) },
    })

    // A retry of the same message from the page counts once.
    const before = (await messages(chat, auth.cookie)).length
    for (let i = 0; i < 2; i++) {
      await post(`/api/chats/${chat}/messages`, { text: 'status?', clientId: 'retry-1' }, auth)
    }
    const after = (await messages(chat, auth.cookie)).filter((m) => m.text === 'status?')
    expect(after).toHaveLength(1)
    expect((await messages(chat, auth.cookie)).length).toBeGreaterThan(before)

    const list = await get('/api/chats', auth.cookie)
    expect(list.body).toMatchObject({
      defaultTarget: { kind: 'master' },
      master: { id: chat },
      nodes: [{ node: 'alpha', available: true }],
    })
  })

  it('a node chat whose last turn waits on the operator goes on with the next message', async () => {
    await start()
    const auth = await signIn()
    h.conductor.threads.judge = () => ({ state: 'waiting', note: 'a write waits for a route' })
    const chat = (await post('/api/chats', { target: 'node', id: 'alpha' }, auth)).body.id as string
    await post(`/api/chats/${chat}/messages`, { text: '!echo first' }, auth)
    await heardIn(chat, auth.cookie, /^\[t1\] done so far: first/)
    const t1 = () => h.conductor.threads.find('t1')
    const idle = () =>
      h.conductor.store
        .threadWorkers(t1()?.id ?? '')
        .every((w) => w.state !== 'starting' && w.state !== 'running')
    await waitFor(() => t1()?.state === 'waiting_owner' && idle(), 't1 to wait')
    // Before the fix every message here was refused until the turn was stopped.
    await post(`/api/chats/${chat}/messages`, { text: '!echo answer' }, auth)
    await heardIn(chat, auth.cookie, /^t1 continues with this\.$/)
    await heardIn(chat, auth.cookie, /^\[t1\] done so far: answer/)
  })

  it('talks to an agent on a chosen node, with the earlier turns, inside its policy', async () => {
    await start()
    const auth = await signIn()
    const opened = await post('/api/chats', { target: 'node', id: 'alpha' }, auth)
    expect(opened.body).toMatchObject({ target: 'node', node: 'alpha', open: true })
    const chat = opened.body.id as string
    await post(`/api/chats/${chat}/messages`, { text: '!echo hello from alpha' }, auth)
    await heardIn(chat, auth.cookie, /^Sent to t1 on alpha\.$/)
    await heardIn(chat, auth.cookie, /^\[t1\] done: hello from alpha/)
    await post(`/api/chats/${chat}/messages`, { text: '!echo second turn' }, auth)
    await heardIn(chat, auth.cookie, /^\[t2\] done: second turn/)
    const t2 = h.conductor.threads.find('t2')
    const prompt = JSON.parse(t2?.request_json ?? '{}').prompt as string
    expect(prompt).toContain('Operator: !echo hello from alpha')
    expect(prompt).toMatch(/The operator says:\n!echo second turn$/)
    expect(JSON.parse(t2?.request_json ?? '{}').node).toBe('alpha')
    // Nothing of it went to the master.
    expect(h.conductor.store.auditRows({ action: 'thread.opened', limit: 10 })).toHaveLength(2)

    // A node that cannot run agents, or is offline, is not a target.
    const beta = await h.addNode('beta')
    expect(await post('/api/chats', { target: 'node', id: 'beta' }, auth)).toMatchObject({
      status: 409,
      body: { error: expect.stringMatching(/does not let agents run/) },
    })
    await beta.agent.stop()
    await waitFor(() => !h.conductor.hub.isOnline(beta.id), 'beta offline')
    expect((await post('/api/chats', { target: 'node', id: 'beta' }, auth)).status).toBe(409)
    expect((await post('/api/chats', { target: 'node', id: 'nowhere' }, auth)).status).toBe(409)
  })

  it('the master reads, writes into, re-models, stops and restarts other chats (PLAN 5.18)', async () => {
    await start()
    const auth = await signIn()
    const master = (await post('/api/chats', { target: 'master' }, auth)).body.id as string
    const ask = async (text: string, reply: RegExp) => {
      await post(`/api/chats/${master}/messages`, { text }, auth)
      return heardIn(master, auth.cookie, reply)
    }
    await ask('long job alpha', /Started alpha\./)
    await waitFor(() => h.conductor.threads.find('t1')?.state === 'running', 't1 to run')
    const request = (text: string) =>
      h.conductor.store
        .chatLog('web', master)
        .find((row) => h.conductor.store.text(row.body_ref) === text)?.id

    // Read: state, node, account and output, without touching the task.
    const read = await ask('what is t1 doing', /"thread":"t1"/)
    expect(JSON.parse(read.text)).toMatchObject({
      state: 'running',
      node: 'alpha',
      account: 'personal-account',
      output: ['working on alpha'],
    })
    // A model change for the next turn, inside what the account offers.
    await ask('t1 on fake-small', /Model fake-small, effort default from the next turn\./)
    await ask('t1 on giant', /the provider has no model giant/)
    // Write into the task's chat: the worker gets it, and the chat shows it as the master's.
    await ask('tell t1: use the blue one', /sent to t1/)
    await waitFor(() => h.conductor.threads.find('t1')?.state === 'done', 't1 to finish')
    const t1 = h.conductor.store.threadWorkers(h.conductor.threads.find('t1')?.id ?? '')[0]
    expect(
      h.conductor.store.events(t1?.id ?? '').map((event) => JSON.parse(event.payload_json).text),
    ).toContain('input: use the blue one')
    const taskChat = (await post('/api/chats', { target: 'thread', id: 't1' }, auth)).body
      .id as string
    const notes = (await messages(taskChat, auth.cookie)).filter(
      (m) => (m as { via?: unknown }).via,
    ) as (Item & { via: { by: string; request: string } })[]
    expect(notes.map((m) => m.text)).toEqual([
      'Model fake-small, effort default from the next turn.',
      'use the blue one',
    ])
    expect(notes[1]?.via).toEqual({ by: 'master', request: request('tell t1: use the blue one') })

    // Re-run a finished task as a new thread, and stop it.
    await ask('again t1', /"thread":"t2"/)
    await waitFor(() => h.conductor.threads.find('t2')?.state === 'running', 't2 to run')
    await ask('halt t2', /stopped t2/)
    const t2Chat = h.conductor.store.webChatFor(
      'thread',
      h.conductor.threads.find('t2')?.id ?? '',
      null,
    )
    // t2 had no chat yet when it was stopped: nothing to note there; t1 says it was run again.
    expect(t2Chat).toBeUndefined()
    expect((await messages(taskChat, auth.cookie)).at(-1)?.text).toBe('Run again as t2.')

    // A node chat, written into for the operator: the node's agent gets it as the next turn.
    await ask('ask alpha to !echo from the master', /"node":"alpha"/)
    const nodeChat = (await post('/api/chats', { target: 'node', id: 'alpha' }, auth)).body
      .id as string
    await heardIn(nodeChat, auth.cookie, /done: from the master/)
    const sent = (await messages(nodeChat, auth.cookie)).find((m) => m.from === 'operator') as
      | (Item & { via?: unknown })
      | undefined
    expect(sent).toMatchObject({ text: '!echo from the master', via: { by: 'master' } })

    // Everything the master did is audited with the operator's request.
    const actions = h.conductor.store
      .auditRows({ limit: 500 })
      .filter((row) => row.actor === 'master' && JSON.parse(row.detail_json).request)
      .map((row) => row.action)
    for (const action of [
      'thread.read',
      'thread.model',
      'thread.sent',
      'thread.restarted',
      'chat.sent_by_master',
    ]) {
      expect(actions).toContain(action)
    }
    // A policy the operator would not get, the master does not get either.
    await ask('ask nowhere to !echo x', /there is no node named nowhere/)
  })

  it('the master runs a task again from its first prompt, once per message', async () => {
    await start()
    const auth = await signIn()
    const master = (await post('/api/chats', { target: 'master' }, auth)).body.id as string
    const { threads, store, capabilities } = h.conductor
    const first = threads.open({ title: 'Job', prompt: '!echo original' }, { actor: 'test' })
    const idle = () =>
      store.threadWorkers(first.id).every((w) => w.state !== 'starting' && w.state !== 'running')
    await waitFor(() => threads.find(first.id)?.state === 'done' && idle(), 'the job to finish')
    // A follow-up replaced its prompt, and a move of its node was under way.
    store.setThread(first.id, { state: 'waiting_owner' })
    expect(threads.resume(threads.find(first.id) as ThreadRow, '!echo follow-up')).toBe(true)
    await waitFor(() => threads.find(first.id)?.state === 'done', 'the follow-up to finish')
    const request = JSON.parse(threads.find(first.id)?.request_json ?? '{}')
    expect(request.prompt).toBe('!echo follow-up')
    const move = { from: 'alpha', since: 0 }
    store.setThread(first.id, { request_json: JSON.stringify({ ...request, move }) })

    await post(`/api/chats/${master}/messages`, { text: `again ${threads.tag(first)}` }, auth)
    const again = await heardIn(master, auth.cookie, /"thread":"t\d+"/)
    const tag = JSON.parse(again.text).thread as string
    const rerun = JSON.parse(threads.find(tag)?.request_json ?? '{}')
    expect(rerun).toMatchObject({ prompt: '!echo original', restartOf: first.id })
    expect(rerun.move).toBeUndefined()
    await waitFor(() => threads.find(tag)?.state === 'done', 'the rerun to finish')
    const output = store
      .threadWorkers(threads.find(tag)?.id ?? '')
      .flatMap((worker) => store.events(worker.id))
      .map((event) => JSON.parse(event.payload_json).text)
    expect(output).toContain('original')
    expect(output).not.toContain('follow-up')

    // A second restart in that same message would stop a task and run nothing: refused.
    const busy = threads.open({ title: 'Busy', prompt: '!input' }, { actor: 'test' })
    await waitFor(() => threads.find(busy.id)?.state === 'running', 'the busy job to run')
    const messageId = threads.find(tag)?.opened_by_message_id as string
    const actor = { kind: 'master' as const, name: 'master', messageId }
    const twice = capabilities.call(actor, 'threads_restart', { thread: threads.tag(busy) })
    expect(twice.isError).toBe(true)
    expect(threads.find(busy.id)?.state).toBe('running')
    // The same restart again (triage replayed after a crash) gives back the same thread.
    const replay = capabilities.call(actor, 'threads_restart', { thread: threads.tag(first) })
    expect(JSON.parse(replay.text).thread).toBe(tag)
  })

  it('the master acts once per message and target, even when its step runs again', async () => {
    await start()
    await signIn()
    const { capabilities, store } = h.conductor
    const actor = { kind: 'master' as const, name: 'master', messageId: 'msg-replayed' }
    for (let run = 0; run < 2; run++) {
      const sent = capabilities.call(actor, 'nodes_chat_send', { node: 'alpha', message: 'hi' })
      expect(sent.isError).toBeFalsy()
    }
    const chat = JSON.parse(
      capabilities.call(actor, 'nodes_chat_send', { node: 'alpha', message: 'hi' }).text,
    ).chat as string
    await waitFor(() => store.chatLog('web', chat).some((row) => row.direction === 'in'), 'it')
    await sleep(300)
    expect(store.chatLog('web', chat).filter((row) => row.direction === 'in')).toHaveLength(1)
    expect(store.auditRows({ action: 'chat.sent_by_master' })).toHaveLength(1)

    // A step that runs again words its calls differently: still one proposal per node.
    const policy = h.conductor.policies.active(node.id)?.policy
    for (const reason of ['more room', 'the job needs more room']) {
      capabilities.call(actor, 'policy_propose', { node: 'alpha', policy, reason })
    }
    expect(store.proposals()).toHaveLength(1)
    // Another message is another request.
    const next = { ...actor, messageId: 'msg-next' }
    capabilities.call(next, 'policy_propose', { node: 'alpha', policy, reason: 'again' })
    expect(store.proposals()).toHaveLength(2)
  })

  it('a command the master writes into a chat is text, not the operator approving (acceptance 5e)', async () => {
    await start()
    const auth = await signIn()
    const master = (await post('/api/chats', { target: 'master' }, auth)).body.id as string
    const policy = h.conductor.policies.active(node.id)?.policy
    const wider = { ...policy, master: { ...policy?.master, network: ['*'] } }
    const proposal = h.conductor.engine.proposePolicy('alpha', wider, 'more room', 'master')
    await post(
      `/api/chats/${master}/messages`,
      { text: `ask alpha to /approve ${proposal.id}` },
      auth,
    )
    await heardIn(master, auth.cookie, /"node":"alpha"/)
    const nodeChat = (await post('/api/chats', { target: 'node', id: 'alpha' }, auth)).body
      .id as string
    // It reaches the node's agent as a turn, and the agent answers it.
    await waitFor(
      async () => (await messages(nodeChat, auth.cookie)).some((m) => m.from !== 'operator'),
      "the node agent's answer",
    )
    expect(h.conductor.store.proposal(proposal.id)?.state).toBe('pending')
    expect(h.conductor.policies.active(node.id)?.policy.master.network).toEqual([])
  })

  it('shows the model per chat and changes it for the next turn (PLAN 5.18)', async () => {
    await start()
    const auth = await signIn()
    // The master: what its account offers; anything else is refused (decision 277).
    const master = (await post('/api/chats', { target: 'master' }, auth)).body.id as string
    expect((await get(`/api/chats/${master}/model`, auth.cookie)).body).toMatchObject({
      changeable: true,
      model: null,
    })
    expect((await post(`/api/chats/${master}/model`, { model: 'fake-small' }, auth)).status).toBe(
      409,
    )
    const set = await post(`/api/chats/${master}/model`, { model: 'haiku' }, auth)
    expect(set).toMatchObject({ status: 200, body: { model: 'haiku', modelFrom: 'master' } })

    // A node chat: the pair is kept by the chat, and the next agent there starts with it.
    const chat = (await post('/api/chats', { target: 'node', id: 'alpha' }, auth)).body.id as string
    const menu = (await get(`/api/chats/${chat}/model`, auth.cookie)).body
    expect(menu).toMatchObject({
      changeable: true,
      model: null,
      models: [
        { name: 'fake-large', allowed: true },
        { name: 'fake-small', allowed: true },
      ],
    })
    expect(
      (await post(`/api/chats/${chat}/model`, { model: 'fake-large', effort: 'high' }, auth)).body,
    ).toMatchObject({ model: 'fake-large', effort: 'high' })
    expect((await post(`/api/chats/${chat}/model`, { model: 'giant' }, auth)).status).toBe(409)
    await post(`/api/chats/${chat}/messages`, { text: '!model\n!input\n!model' }, auth)
    await heardIn(chat, auth.cookie, /^Sent to t1 on alpha\.$/)
    await waitFor(() => h.conductor.threads.find('t1')?.state === 'running', 'the task to run')
    const listed = (await get('/api/chats', auth.cookie)).body as {
      projects: { chats: Record<string, unknown>[] }[]
    }
    expect(listed.projects[0]?.chats[0]).toMatchObject({
      model: 'fake-large',
      effort: 'high',
      runsOn: 'alpha',
      account: 'personal-account',
    })
    // While it runs, the menu changes the worker; the change waits for the next turn.
    expect(
      (await post(`/api/chats/${chat}/model`, { model: 'fake-small', effort: '' }, auth)).body,
    ).toMatchObject({ model: 'fake-small', effort: null })
    const worker = h.conductor.store.threadWorkers(h.conductor.threads.find('t1')?.id ?? '')[0]
    expect(h.conductor.store.auditRows({ action: 'worker.model', limit: 5 })).toEqual([
      expect.objectContaining({ target: worker?.id }),
    ])
  })

  it('uses chat.defaultTarget, falling back to the master when that node is unavailable', async () => {
    await start()
    const auth = await signIn()
    const set = await post(
      '/api/settings',
      { key: 'chat.defaultTarget', value: 'node:alpha' },
      auth,
    )
    expect(set.status).toBe(200)
    expect((await get('/api/chats', auth.cookie)).body.defaultTarget).toEqual({
      kind: 'node',
      label: 'alpha',
    })
    await post('/api/settings', { key: 'chat.defaultTarget', value: 'node:gone' }, auth)
    expect((await get('/api/chats', auth.cookie)).body.defaultTarget).toEqual({ kind: 'master' })
    const bad = await post('/api/settings', { key: 'chat.defaultTarget', value: 'somewhere' }, auth)
    expect(bad.status).toBe(400)
    expect((await post('/api/settings', { key: 'ui.language', value: 'fr' }, auth)).status).toBe(
      400,
    )
  })

  it('refuses strangers, forged forms and bad input', async () => {
    await start()
    const auth = await signIn()
    const chat = (await post('/api/chats', { target: 'master' }, auth)).body.id as string
    for (const path of ['/api/chats', `/api/chats/${chat}`, '/api/projects', '/api/accounts']) {
      expect((await get(path)).status, path).toBe(401)
    }
    expect(
      (await post(`/api/chats/${chat}/messages`, { text: 'x' }, { cookie: auth.cookie })).status,
    ).toBe(403)
    expect((await post(`/api/chats/${chat}/messages`, { text: '  ' }, auth)).status).toBe(400)
    expect(
      (await post(`/api/chats/${chat}/messages`, { text: 'x', clientId: '../x' }, auth)).status,
    ).toBe(400)
    expect((await post('/api/chats/nope/messages', { text: 'x' }, auth)).status).toBe(404)
    expect((await post('/api/chats', { target: 'thread', id: 't99' }, auth)).status).toBe(404)
    expect((await post('/api/chats', { target: 'elsewhere' }, auth)).status).toBe(400)
  })
})

describe('web chat and secrets (acceptance 11)', () => {
  it('a credential typed in a web chat is stored without it and never sent back', async () => {
    await start()
    const auth = await signIn()
    const chat = (await post('/api/chats', { target: 'master' }, auth)).body.id as string
    const canary = 'web-chat-secret-canary-9o0p'
    await post(`/api/chats/${chat}/messages`, { text: `/secret set WEB_TOKEN ${canary}` }, auth)
    await heardIn(chat, auth.cookie, /WEB_TOKEN/)
    const streamed = await new Promise<string>((resolve) => {
      let text = ''
      const controller = new AbortController()
      void fetch(url(`/api/chats/${chat}/events`), {
        headers: { cookie: auth.cookie },
        signal: controller.signal,
      })
        .then(async (response) => {
          const reader = response.body?.getReader()
          for (;;) {
            const part = await reader?.read()
            if (!part || part.done) break
            text += Buffer.from(part.value).toString('utf8')
          }
        })
        .catch(() => {})
      setTimeout(() => {
        controller.abort()
        resolve(text)
      }, 500)
    })
    expect(streamed).toContain('data: ')
    expect(streamed).toContain('[removed]')
    const everything = [
      streamed,
      JSON.stringify((await get(`/api/chats/${chat}`, auth.cookie)).body),
      JSON.stringify(h.conductor.store.db.prepare('SELECT * FROM texts').all()),
    ].join('\n')
    expect(everything).not.toContain(canary)
  })
})

describe('approvals from the web (PLAN 5.18 inline approvals)', () => {
  it('answers a proposal once, and leaves sensitive settings to the chat', async () => {
    await start()
    const auth = await signIn()
    const id = await h.surface.say('/policy alpha set master.maxWorkers 3')
    await waitFor(() => h.surface.sent.find((m) => m.replyTo === id), 'the proposal')
    const fleet = await get('/api/fleet', auth.cookie)
    const proposal = (fleet.body.waiting as { proposals: { approval: string }[] }).proposals[0]
    expect(proposal?.approval).toMatch(/^[\w-]+$/)
    const first = await post(
      '/api/approvals',
      { approval: proposal?.approval, approve: true },
      auth,
    )
    expect(first.body.answer).toMatch(/approved|applied/i)
    expect(h.conductor.policies.active(node.id)?.policy.master.maxWorkers).toBe(3)
    const again = await post(
      '/api/approvals',
      { approval: proposal?.approval, approve: true },
      auth,
    )
    expect(again.body.answer).toMatch(/already answered/)

    // A sensitive setting asked for on the web waits for the chat; the web cannot confirm it.
    const set = await post('/api/settings', { key: 'attribution.omitAi', value: 'false' }, auth)
    expect(set.body.state).toBe('pending')
    const pending = h.conductor.store.proposals().find((p) => p.target_kind === 'setting')
    const approval = h.conductor.store.openApproval('setting', pending?.id ?? '')
    const refused = await post('/api/approvals', { approval: approval?.id, approve: true }, auth)
    expect(refused.status).toBe(403)
    // Nor by typing the command into the web chat: the chat service is the second channel.
    const chat = (await post('/api/chats', { target: 'master' }, auth)).body.id as string
    await post(`/api/chats/${chat}/messages`, { text: `/approve ${pending?.id}` }, auth)
    await heardIn(chat, auth.cookie, /is confirmed in the paired chat service/)
    expect(h.conductor.settings.get('attribution.omitAi')).toBe(true)
  })
})

describe('account sign-in per node (PLAN 5.16 Accounts)', () => {
  it('starts the provider sign-in on the node and shows its link and code until it ends', async () => {
    await start()
    const auth = await signIn()
    await h.allow(node, 'work-account')
    const profile = accountProfileDir(node.dir, 'work-account', 'fake')
    rmSync(join(profile, 'login.json'))
    writeFileSync(join(profile, 'device-flow'), '')
    const state = async () => {
      const matrix = (await get('/api/accounts', auth.cookie)).body.accounts as {
        account: string
        nodes: Record<string, unknown>[]
      }[]
      return matrix.find((a) => a.account === 'work-account')?.nodes[0] as Record<string, unknown>
    }
    expect(await state()).toMatchObject({ node: 'alpha', state: 'not_signed_in' })

    const started = await post(
      '/api/accounts/sign-in',
      { node: 'alpha', account: 'work-account' },
      auth,
    )
    expect(started).toMatchObject({ status: 202, body: { state: 'pending' } })
    await waitFor(async () => (await state()).link, 'the device link')
    expect(await state()).toMatchObject({
      state: 'pending',
      link: 'https://example.com/device',
      code: 'ABCD-1234',
    })
    const twice = await post(
      '/api/accounts/sign-in',
      { node: 'alpha', account: 'work-account' },
      auth,
    )
    expect(twice.status).toBe(409)

    writeFileSync(join(profile, 'device-approved'), '')
    await waitFor(async () => (await state()).state === 'signed_in', 'the sign-in')
    expect(await state()).not.toHaveProperty('link')
    expect(h.conductor.store.auditRows({ action: 'account.signed_in', limit: 5 })).toHaveLength(1)

    // Signed out on the provider's side: the next sign-in that is refused leaves it expired.
    rmSync(join(profile, 'login.json'))
    rmSync(join(profile, 'device-approved'))
    writeFileSync(join(profile, 'device-denied'), '')
    await post('/api/accounts/sign-in', { node: 'alpha', account: 'work-account' }, auth)
    await waitFor(async () => (await state()).state === 'expired', 'the failed sign-in')
    expect(
      h.conductor.store.auditRows({ action: 'account.sign_in_failed', limit: 5 }),
    ).toHaveLength(1)
  })

  it('refuses a sign-in where the account is not allowed, or needs none', async () => {
    await start({ config: { accounts: { allowVaultToken: true } } })
    const auth = await signIn()
    h.conductor.accounts.add({ id: 'other-account', provider: 'fake' }, 'test')
    h.conductor.accounts.add(
      {
        id: 'token-account',
        provider: 'fake',
        credentialMode: 'vault-token',
        allowedNodes: ['alpha'],
      },
      'test',
    )
    const matrix = (await get('/api/accounts', auth.cookie)).body.accounts as {
      account: string
      nodes: { state: unknown }[]
    }[]
    const of = (id: string) => matrix.find((a) => a.account === id)?.nodes[0]?.state
    expect(of('other-account')).toBe('not_allowed')
    expect(of('token-account')).toBe('not_allowed')
    const refused = await post(
      '/api/accounts/sign-in',
      { node: 'alpha', account: 'other-account' },
      auth,
    )
    expect(refused).toMatchObject({
      status: 409,
      body: { error: expect.stringMatching(/not allowed/) },
    })
    expect(
      (await post('/api/accounts/sign-in', { node: 'alpha', account: 'token-account' }, auth))
        .status,
    ).toBe(409)
    expect(
      (await post('/api/accounts/sign-in', { node: 'nowhere', account: 'x' }, auth)).status,
    ).toBe(404)
  })
})

describe('deviceHint', () => {
  it('finds the link and the code a provider prints, and nothing else', () => {
    expect(
      deviceHint('Open https://example.com/activate. Enter code: WXYZ-9876 to continue'),
    ).toEqual({
      link: 'https://example.com/activate',
      code: 'WXYZ-9876',
    })
    expect(deviceHint('Browse to https://example.com/x?state=abc')).toEqual({
      link: 'https://example.com/x?state=abc',
    })
    expect(deviceHint('http://example.com plain text')).toEqual({})
  })
})

describe('projects and their task history (PLAN 5.18)', () => {
  it('lists projects with counts, shows one, and filters its history', async () => {
    await start()
    const auth = await signIn()
    const { threads } = h.conductor
    const origin = { surface: 'memory', chatRef: 'chat-operator', actor: 'operator' }
    const open = (title: string, prompt: string, project?: string, model?: string) =>
      threads.open({ title, prompt, project, model }, origin)
    const done = open('Fix the date tests', '!echo fixed the dates', 'website', 'fake-large')
    const failed = open('Bump the driver', '!fail migrations break', 'website', 'fake-small')
    const running = open('Add the export', '!input', 'website')
    const quick = open('Free some disk', '!echo freed 2 GB')
    const tag = (row: { seq: number }) => `t${row.seq}`
    await waitFor(
      () =>
        threads.find(tag(done))?.state === 'done' &&
        threads.find(tag(failed))?.state === 'failed' &&
        threads.find(tag(quick))?.state === 'done' &&
        threads.find(tag(running))?.state === 'running',
      'the tasks to settle',
    )
    const cancelled = open('Rename the enum', '!input', 'website')
    await waitFor(() => threads.find(tag(cancelled))?.state === 'running', 'the fifth task')
    threads.stop(threads.find(tag(cancelled)) as never, 'graceful', 'operator')
    await waitFor(() => threads.find(tag(cancelled))?.state === 'stopped', 'the cancel')

    const list = (await get('/api/projects', auth.cookie)).body
    expect(list).toMatchObject({
      projects: [
        {
          project: 'website',
          tasks: { running: 1, waiting: 0, done: 1, failed: 1, cancelled: 1 },
        },
      ],
      noProject: { tasks: { done: 1 } },
    })

    const overview = (await get('/api/projects/website', auth.cookie)).body
    expect(overview).toMatchObject({ project: 'website', nodes: [], notAllowed: [] })
    expect((overview.recent as { title: string }[]).map((task) => task.title)).toEqual([
      'Rename the enum',
      'Add the export',
      'Bump the driver',
      'Fix the date tests',
    ])
    expect((await get('/api/projects/nowhere', auth.cookie)).status).toBe(404)

    const history = async (query = '') =>
      (await get(`/api/projects/website/tasks${query}`, auth.cookie)).body as {
        total: number
        items: Record<string, unknown>[]
        nodes: string[]
        models: string[]
      }
    const all = await history()
    expect(all.total).toBe(4)
    expect(all.nodes).toEqual(['alpha'])
    expect(all.models).toEqual(['fake-large', 'fake-small'])
    expect(all.items.at(-1)).toMatchObject({
      thread: tag(done),
      title: 'Fix the date tests',
      status: 'done',
      node: 'alpha',
      account: 'personal-account',
      model: 'fake-large',
      effort: null,
      result: expect.stringContaining('fixed the dates'),
      durationMs: expect.any(Number),
    })
    expect((await history('?status=failed')).items.map((item) => item.title)).toEqual([
      'Bump the driver',
    ])
    expect((await history('?status=cancelled')).items.map((item) => item.status)).toEqual([
      'cancelled',
    ])
    expect((await history('?model=fake-small')).total).toBe(1)
    expect((await history('?q=export')).items.map((item) => item.title)).toEqual(['Add the export'])
    // Searching the result line too; a % in the search is literal text.
    expect((await history('?q=fixed%20the')).total).toBe(1)
    expect((await history('?q=%25')).total).toBe(0)
    expect((await history('?node=alpha&days=1')).total).toBe(4)
    expect((await history('?from=0&to=1')).total).toBe(0)
    // Work outside any project.
    const outside = (await get('/api/projects/-/tasks', auth.cookie)).body
    expect(outside).toMatchObject({ project: null, total: 1 })
    // Bad filters are refused, not guessed.
    for (const query of [
      '?status=lost',
      '?status=toString',
      '?node=nowhere',
      '?days=-1',
      '?offset=x',
    ]) {
      expect((await get(`/api/projects/website/tasks${query}`, auth.cookie)).status).toBe(400)
    }
    expect((await get('/api/projects/website/tasks', undefined)).status).toBe(401)
  })
})

describe('the chat and waiting screens (PLAN 5.18)', () => {
  const page = async (path: string, cookie: string) => {
    const response = await fetch(url(path), { headers: { cookie }, redirect: 'manual' })
    return { status: response.status, text: await response.text() }
  }
  /** A form as the page posts it without its script: form-encoded, the token in a field. */
  const form = async (path: string, fields: Record<string, string>, auth: { cookie: string }) => {
    const response = await fetch(url(path), {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: auth.cookie },
      body: new URLSearchParams(fields).toString(),
    })
    return { status: response.status, location: response.headers.get('location') }
  }

  it('works without its script: send, open the task, change its model, answer an approval', async () => {
    await start()
    const auth = await signIn()
    const home = await page('/', auth.cookie)
    expect(home.status).toBe(200)
    const chat = /data-thread="([^"]+)"/.exec(home.text)?.[1] as string
    expect(home.text).toContain(`action="/api/chats/${chat}/messages"`)
    expect(home.text).toContain('Message the master')

    const sent = await form(
      `/api/chats/${chat}/messages`,
      { csrf: auth.csrf, back: '/', text: 'long job alpha' },
      auth,
    )
    expect(sent).toEqual({ status: 303, location: '/' })
    await heardIn(chat, auth.cookie, /Started alpha\./)
    await waitFor(() => h.conductor.threads.find('t1')?.state === 'running', 't1 to run')
    const after = await page('/', auth.cookie)
    expect(after.text).toContain('href="/chats/task/t1"')
    // A link elsewhere is not followed back.
    const away = await form(
      `/api/chats/${chat}/messages`,
      { csrf: auth.csrf, back: '//attacker.example/', text: 'status?' },
      auth,
    )
    expect(away.status).toBe(202)
    // Browsers read a backslash as a slash: `/\host` is another site too.
    const slash = await form(
      `/api/chats/${chat}/messages`,
      { csrf: auth.csrf, back: '/\\attacker.example/', text: 'status?' },
      auth,
    )
    expect(slash.status).toBe(202)

    // The task's chat: its model menu lists what the account offers, and a pick applies.
    const task = await page('/chats/task/t1', auth.cookie)
    expect(task.text).toContain('Long job alpha')
    expect(task.text).toContain('name="model" value="fake-small"')
    const taskChat = /data-thread="([^"]+)"/.exec(task.text)?.[1] as string
    const picked = await form(
      `/api/chats/${taskChat}/model`,
      { csrf: auth.csrf, back: '/chats/task/t1', model: 'fake-small' },
      auth,
    )
    expect(picked).toEqual({ status: 303, location: '/chats/task/t1' })
    const worker = h.conductor.store.threadWorkers(h.conductor.threads.find('t1')?.id ?? '')[0]
    expect(h.conductor.store.worker(worker?.id ?? '')?.model).toBe('fake-small')
    expect((await page('/chats/task/t1', auth.cookie)).text).toContain(
      'fake-small · default effort',
    )
    // Without the token, nothing happens.
    expect(
      (await form(`/api/chats/${taskChat}/model`, { back: '/', model: 'fake-large' }, auth)).status,
    ).toBe(403)

    // An access request waits on the operator: a card on /waiting, answered from there.
    await h.allow(node, 'personal-account', {
      policy: {
        master: { spawnWorkers: true, maxWorkers: 8, adapters: ['fake'], network: ['example.org'] },
      },
    })
    h.conductor.threads.open(
      {
        title: 'Publish the report',
        prompt:
          '!mcp access_request {"kind":"network","name":"example.org","reason":"to publish"}\n!sleep 60000',
      },
      { actor: 'operator' },
    )
    const pending = await waitFor(() => h.conductor.store.openApprovals()[0], 'an approval')
    const waiting = await page('/waiting', auth.cookie)
    expect(waiting.text).toContain('example.org')
    expect(waiting.text).toContain(`name="approval" value="${pending.id}"`)
    const answered = await form(
      '/api/approvals',
      { csrf: auth.csrf, back: '/waiting', approval: pending.id, approve: 'true' },
      auth,
    )
    expect(answered).toEqual({ status: 303, location: '/waiting' })
    expect(h.conductor.store.approval(pending.id)?.used_at).not.toBeNull()
    expect((await page('/waiting', auth.cookie)).text).toContain('Nothing waits on you')

    // A node that cannot be talked to: the reason, and the way back to the master.
    const nowhere = await page('/chats/node/nowhere', auth.cookie)
    expect(nowhere.text).toContain('there is no node named nowhere')
    expect(nowhere.text).toContain('href="/"')
    expect((await page('/chats/no-such-chat', auth.cookie)).status).toBe(404)
  })
})

describe('a web-only install (no chat service paired)', () => {
  const CLI = { via: 'cli' as const, actor: 'cli' }
  async function hostSignIn(): Promise<{ cookie: string; csrf: string }> {
    const answer = await h.conductor.commands.run('web', CLI)
    const link = /(http:\/\/\S+)/.exec(answer)?.[1] as string
    const response = await openLink(link)
    const cookie = (response.headers.get('set-cookie') ?? '').split(';')[0] as string
    const settings = await get('/api/settings', cookie)
    return { cookie, csrf: settings.body.csrf as string }
  }

  it('the host link signs in as the operator, and the master answers in the web chat', async () => {
    h = await Harness.start({
      master: scenario,
      config: { approvals: { mode: 'chat' }, notifications: { level: 'all' } },
    })
    node = await h.addNode('alpha')
    await h.allow(node, 'personal-account', {
      policy: { master: { spawnWorkers: true, maxWorkers: 4, adapters: ['fake'] } },
    })
    expect(h.conductor.store.operators()).toEqual([])
    const auth = await hostSignIn()
    // One operator, on the web, writing to the master's web chat; a second link reuses it.
    const [operator] = h.conductor.store.operators()
    expect(operator).toMatchObject({ chat_surface: 'web' })
    await hostSignIn()
    expect(h.conductor.store.operators()).toHaveLength(1)
    expect(h.conductor.store.auditRows({ action: 'operator.added', limit: 5 })).toHaveLength(1)

    const chat = (await post('/api/chats', { target: 'master' }, auth)).body.id as string
    expect(operator?.chat_ref).toBe(chat)
    expect(
      await post(`/api/chats/${chat}/messages`, { text: 'long job gamma' }, auth),
    ).toMatchObject({ status: 202 })
    await heardIn(chat, auth.cookie, /Started gamma\./)
    await heardIn(chat, auth.cookie, /^\[t1\] started/)
  })

  it('confirms a sensitive setting in the web chat, its only chat', async () => {
    h = await Harness.start({ config: { approvals: { mode: 'chat' } } })
    const auth = await hostSignIn()
    const chat = (await post('/api/chats', { target: 'master' }, auth)).body.id as string
    const set = await post('/api/settings', { key: 'attribution.omitAi', value: 'false' }, auth)
    expect(set.body.state).toBe('pending')
    const pending = h.conductor.store.proposals().find((p) => p.target_kind === 'setting')
    const approval = h.conductor.store.openApproval('setting', pending?.id ?? '')
    // The card in the web chat has its buttons, and they work.
    const card = await (
      await fetch(url(`/chats/${chat}`), { headers: { cookie: auth.cookie } })
    ).text()
    expect(card).toContain(`name="approval" value="${approval?.id}"`)
    const answered = await post('/api/approvals', { approval: approval?.id, approve: true }, auth)
    expect(answered.body.answer).toMatch(/applied/)
    expect(h.conductor.settings.get('attribution.omitAi')).toBe(false)
    // The host CLI still cannot confirm one.
    expect(await h.conductor.commands.run('set attribution.omitAi true', CLI)).toMatch(/confirm/)
    const next = h.conductor.store.proposals().find((p) => p.target_kind === 'setting')
    expect(await h.conductor.commands.run(`approve ${next?.id}`, CLI)).toMatch(/not here/)
  })

  it('a session that is not the operator is refused out loud, not dropped', async () => {
    h = await Harness.start({ config: { approvals: { mode: 'chat' } } })
    // A link made for an actor that is no operator (what an older host link did).
    const link = h.conductor.web.loginLink('cli')
    const response = await openLink(link)
    const cookie = (response.headers.get('set-cookie') ?? '').split(';')[0] as string
    const csrf = (await get('/api/settings', cookie)).body.csrf as string
    const chat = (await post('/api/chats', { target: 'master' }, { cookie, csrf })).body.id
    const sent = await post(`/api/chats/${chat}/messages`, { text: 'hello' }, { cookie, csrf })
    expect(sent).toMatchObject({
      status: 403,
      body: { error: expect.stringMatching(/not signed in as the operator.*fleetmind web/) },
    })
    expect(h.conductor.store.db.prepare('SELECT count(*) AS n FROM chat_messages').get()).toEqual({
      n: 0,
    })
  })

  it('with an operator paired from a chat service, the host link signs in as that operator', async () => {
    await start()
    const [paired] = h.conductor.store.operators()
    const auth = await hostSignIn()
    expect(h.conductor.store.operators()).toHaveLength(1)
    expect((await get('/api/me', auth.cookie)).body).toMatchObject({ operator: paired?.id })
  })
})

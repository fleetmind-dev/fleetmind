import { afterEach, describe, expect, it } from 'vitest'
import type { Actor } from '../src/capabilities.js'
import { Harness, openLink, type TestNode, waitFor } from './harness.js'

let h: Harness
let node: TestNode
afterEach(() => h?.close())

async function start(): Promise<void> {
  h = await Harness.start({ config: { approvals: { mode: 'chat' } } })
  node = await h.addNode('alpha')
  await h.allow(node, 'personal-account')
  await h.pair()
  await h.heard(/Paired/)
}

async function command(text: string): Promise<string> {
  const id = await h.surface.say(text)
  const reply = await waitFor(
    () => h.surface.sent.find((message) => message.replyTo === id),
    `an answer to ${text}`,
  )
  return reply.text
}

const audit = (action: string) =>
  h.conductor.store.auditRows({ action, limit: 10 }).map((row) => ({
    actor: row.actor,
    target: row.target,
    ...(JSON.parse(row.detail_json) as Record<string, unknown>),
  }))

const spawn = (prompt: string) => h.conductor.workers.spawn({ prompt, spawnedBy: 'test' })
const state = (id: string) => h.conductor.store.worker(id)?.state

describe('pausing a node', () => {
  it('takes no new work while paused, lets running workers finish, and resumes', async () => {
    await start()
    const running = spawn('!sleep 1500\n!echo finished')
    if (!running.ok) throw new Error(running.message)
    await waitFor(() => node.supervisor.size === 1, 'a worker')

    expect(await command('/node_pause alpha')).toMatch(/alpha is paused.*1 running worker/)
    expect(await command('/nodes')).toMatch(/alpha: online, paused/)
    // New work is refused with a reason that passes by itself, so a thread waits for it.
    expect(spawn('!echo never')).toMatchObject({ ok: false, rule: 'node_paused', transient: true })
    // The worker that was running finishes its job.
    await waitFor(() => state(running.workerId) === 'stopped', 'the running job to end')
    expect(h.conductor.store.worker(running.workerId)?.end_reason).toBe('job done')

    // Another node still takes work while this one is paused.
    const beta = await h.addNode('beta')
    await h.allow(beta, 'personal-account')
    const elsewhere = spawn('!echo elsewhere')
    expect(elsewhere).toMatchObject({ ok: true, node: 'beta' })
    if (elsewhere.ok) await waitFor(() => state(elsewhere.workerId) === 'stopped', 'beta to finish')

    expect(await command('/node_resume alpha')).toBe('alpha takes work again.')
    expect(
      h.conductor.workers.spawn({ prompt: '!echo again', node: 'alpha', spawnedBy: 'test' }),
    ).toMatchObject({ ok: true, node: 'alpha' })
    expect(audit('node.paused')[0]).toMatchObject({ target: node.id, now: false, running: 1 })
    expect(audit('node.resumed')).toHaveLength(1)
    const operator = h.conductor.store.operators()[0]?.id
    expect(audit('node.paused')[0]?.actor).toBe(operator)
    expect(audit('node.resumed')[0]?.actor).toBe(operator)
  })

  it('with now, stops the running workers too', async () => {
    await start()
    const running = spawn('!sleep 60000')
    if (!running.ok) throw new Error(running.message)
    await waitFor(() => node.supervisor.size === 1, 'a worker')
    expect(await command('/node_pause alpha now')).toMatch(/1 worker\(s\) were stopped/)
    expect(h.conductor.store.worker(running.workerId)).toMatchObject({
      state: 'stopped',
      end_reason: 'node paused',
    })
    await waitFor(() => node.supervisor.size === 0, 'the worker to be gone from the node')
    expect(await command('/node_pause alpha later')).toMatch(/usage: node pause/)
    // On the host, the same command applies at once and names the host as who asked.
    const cli = { via: 'cli' as const, actor: 'cli' }
    expect(await h.conductor.commands.run('node resume alpha', cli)).toBe('alpha takes work again.')
    expect(await h.conductor.commands.run('node pause alpha', cli)).toMatch(/alpha is paused/)
    expect(audit('node.paused')[0]).toMatchObject({ actor: 'cli', now: false })
  })

  it('a thread waits on a paused node and starts once it is resumed', async () => {
    await start()
    await command('/node_pause alpha')
    const thread = h.conductor.threads.open(
      { title: 'report', prompt: '!echo report done', node: 'alpha', scope: {} },
      { surface: 'test', actor: 'operator' },
    )
    expect(h.conductor.store.threadWorkers(thread.id)).toHaveLength(0)
    expect(h.conductor.threads.find(h.conductor.threads.tag(thread))?.note).toMatch(/is paused/)
    await command('/node_resume alpha')
    h.conductor.threads.tick()
    await waitFor(
      () => h.conductor.store.threadWorkers(thread.id).length === 1,
      'the thread to start',
    )
  })

  it('the master can pause and resume within the same rules, audited with the request', async () => {
    await start()
    const master: Actor = { kind: 'master', name: 'master', messageId: 'msg-1' }
    const { capabilities } = h.conductor
    expect(capabilities.call(master, 'nodes_pause', { node: 'alpha' }).isError).toBeUndefined()
    expect(h.conductor.store.nodeByLabel('alpha')?.paused_by).toBe('master')
    expect(audit('node.paused')[0]).toMatchObject({ actor: 'master', request: 'msg-1' })
    expect(capabilities.call(master, 'nodes_pause', { node: 'nowhere' }).isError).toBe(true)
    expect(capabilities.call(master, 'nodes_resume', { node: 'alpha' }).isError).toBeUndefined()
    expect(h.conductor.store.nodeByLabel('alpha')?.paused_at).toBeNull()
  })
})

describe('pausing a node with move (acceptance 22e)', () => {
  const store = () => h.conductor.store
  const promptOf = (workerId: string) =>
    store().text(store().tasks(workerId)[0]?.prompt_ref as string)
  const said = (pattern: RegExp) =>
    waitFor(() => h.surface.sent.find((message) => pattern.test(message.text)), `${pattern}`)

  it('saves the work, writes a handoff and continues on the node the operator names', async () => {
    await start()
    const beta = await h.addNode('beta')
    await h.allow(beta, 'personal-account')
    const thread = h.conductor.threads.open(
      { title: 'site', prompt: '!input', node: 'alpha', scope: {} },
      { surface: 'memory', chatRef: 'chat-operator', actor: 'operator' },
    )
    const [first] = store().threadWorkers(thread.id)
    if (!first) throw new Error('no worker')
    await waitFor(() => store().worker(first.id)?.state === 'running', 'the worker on alpha')
    await waitFor(() => store().tasks(first.id)[0]?.state === 'running', 'its task')
    // A model picked in the task's chat while it runs goes along to beta.
    expect(h.conductor.workers.setModel(first.id, { model: 'fake-large' }, 'operator')).toEqual({
      ok: true,
    })

    expect(await command('/node_pause alpha move beta')).toMatch(
      /alpha is paused.*1 thread\(s\) save their work and move to beta/,
    )
    await said(/alpha is being paused: saving the work there to move it to beta/)
    // The worker answers the request to save its work; that answer is the handoff.
    await waitFor(() => store().threadWorkers(thread.id).length === 2, 'the thread to move')
    const second = store()
      .threadWorkers(thread.id)
      .find((worker) => worker.id !== first.id)
    expect(store().node(second?.node_id as string)?.label).toBe('beta')
    expect(second).toMatchObject({ model: 'fake-large', model_from: 'chat', effort: null })
    expect(promptOf(second?.id as string)).toMatch(
      /^!input\n\nThis task was moved from alpha, .*\ninput: Stop working on the task now: this machine is being paused/,
    )
    await said(/moved from alpha to beta: site/)
    expect(store().worker(first.id)).toMatchObject({ state: 'stopped' })
    expect(audit('thread.moved')[0]).toMatchObject({
      target: thread.id,
      from: 'alpha',
      handoff: true,
    })
    expect(audit('node.paused')[0]).toMatchObject({ how: 'move', to: 'beta', running: 1 })
    expect(await command('/node_pause alpha move alpha')).toMatch(/cannot move work to alpha/)
    expect(await command('/node_pause alpha now beta')).toMatch(/usage: node pause/)
  })

  it('with no node named, the thread continues on the node placement picks', async () => {
    await start()
    const beta = await h.addNode('beta')
    await h.allow(beta, 'personal-account')
    // gamma is enrolled but may not run the account: placement must pass it over.
    const gamma = await h.addNode('gamma')
    const thread = h.conductor.threads.open(
      { title: 'report', prompt: '!input', node: 'alpha', scope: {} },
      { surface: 'memory', chatRef: 'chat-operator', actor: 'operator' },
    )
    const [first] = store().threadWorkers(thread.id)
    if (!first) throw new Error('no worker')
    await waitFor(() => store().tasks(first.id)[0]?.state === 'running', 'its task')

    expect(await command('/node_pause alpha move')).toMatch(/alpha is paused/)
    await waitFor(() => store().threadWorkers(thread.id).length === 2, 'the thread to move')
    const second = store()
      .threadWorkers(thread.id)
      .find((worker) => worker.id !== first.id)
    expect(store().node(second?.node_id as string)?.label).toBe('beta')
    expect(promptOf(second?.id as string)).toMatch(/This task was moved from alpha/)
    await said(/moved from alpha to beta: report/)
    expect(gamma.supervisor.size).toBe(0)
  })

  it('the master cannot move work to a node whose policy refuses it', async () => {
    await start()
    h.conductor.threads.moveGraceMs = 0
    // beta is enrolled but keeps deny-all: it may not run personal-account.
    const beta = await h.addNode('beta')
    const thread = h.conductor.threads.open(
      { title: 'job', prompt: '!sleep 60000', scope: {} },
      { surface: 'memory', chatRef: 'chat-operator', actor: 'operator' },
    )
    const [first] = store().threadWorkers(thread.id)
    if (!first) throw new Error('no worker')
    await waitFor(() => store().tasks(first.id)[0]?.state === 'running', 'its task')

    const master: Actor = { kind: 'master', name: 'master', messageId: 'msg-3' }
    const paused = h.conductor.capabilities.call(master, 'nodes_pause', {
      node: 'alpha',
      move: true,
      to: 'beta',
    })
    expect(paused.isError).toBeUndefined()
    h.conductor.threads.tick()
    await waitFor(() => store().worker(first.id)?.state === 'stopped', 'the worker to stop')
    h.conductor.threads.tick()
    // The thread waits with the reason; nothing ever ran on beta and beta's policy is unchanged.
    expect(store().thread(thread.id)).toMatchObject({ state: 'open' })
    expect(store().thread(thread.id)?.note).toMatch(/personal-account is not allowed on beta/)
    expect(store().threadWorkers(thread.id)).toHaveLength(1)
    expect(store().activeWorkers({ nodeId: beta.id })).toHaveLength(0)
    expect(beta.supervisor.size).toBe(0)
    expect(audit('node.paused')[0]).toMatchObject({ actor: 'master', to: 'beta', request: 'msg-3' })
  })

  it('without an eligible node the thread waits and says why; a silent worker is stopped', async () => {
    await start()
    h.conductor.threads.moveGraceMs = 0
    // This agent ignores the request to save its work.
    const thread = h.conductor.threads.open(
      { title: 'long job', prompt: '!sleep 60000', scope: {} },
      { surface: 'memory', chatRef: 'chat-operator', actor: 'operator' },
    )
    const [first] = store().threadWorkers(thread.id)
    if (!first) throw new Error('no worker')
    await waitFor(() => store().tasks(first.id)[0]?.state === 'running', 'its task')

    const master: Actor = { kind: 'master', name: 'master', messageId: 'msg-2' }
    const paused = h.conductor.capabilities.call(master, 'nodes_pause', {
      node: 'alpha',
      move: true,
    })
    expect(paused.isError).toBeUndefined()
    h.conductor.threads.tick()
    await waitFor(() => store().worker(first.id)?.state === 'stopped', 'the silent worker to stop')
    expect(store().worker(first.id)?.end_reason).toBe('moved')
    expect(store().thread(thread.id)).toMatchObject({ state: 'open' })
    expect(store().thread(thread.id)?.note).toMatch(/is paused/)
    await said(/saved on alpha, waiting for a node to continue on: .*is paused/)
    expect(audit('thread.moved')[0]).toMatchObject({ handoff: false })

    // Once a node can take it, the thread continues with a note that no handoff came.
    await command('/node_resume alpha')
    h.conductor.threads.tick()
    await waitFor(() => store().threadWorkers(thread.id).length === 2, 'the thread to continue')
    const second = store()
      .threadWorkers(thread.id)
      .find((worker) => worker.id !== first.id)
    expect(promptOf(second?.id as string)).toMatch(/wrote no handoff in time/)
    await said(/moved from alpha to alpha: long job/)
  })
})

describe('pausing a node with move: the old worker ends during the move', () => {
  it('a silent worker stopped by the move starts the thread on the new node once', async () => {
    await start()
    h.conductor.threads.moveGraceMs = 0
    const beta = await h.addNode('beta')
    await h.allow(beta, 'personal-account')
    const store = h.conductor.store
    const thread = h.conductor.threads.open(
      { title: 'long job', prompt: '!sleep 60000', node: 'alpha', scope: {} },
      { surface: 'memory', chatRef: 'chat-operator', actor: 'operator' },
    )
    const [first] = store.threadWorkers(thread.id)
    if (!first) throw new Error('no worker')
    await waitFor(() => store.tasks(first.id)[0]?.state === 'running', 'its task')

    expect(await command('/node_pause alpha move beta')).toMatch(/move to beta/)
    h.conductor.threads.tick()
    await waitFor(() => store.worker(first.id)?.state === 'stopped', 'the silent worker to stop')
    await waitFor(() => store.threadWorkers(thread.id).length === 2, 'the thread to move')
    const second = store.threadWorkers(thread.id).find((worker) => worker.id !== first.id)
    await waitFor(() => store.tasks(second?.id as string)[0]?.state === 'running', 'the new task')
    // The old worker's task ended after the move: the thread runs on, on beta.
    await waitFor(() => store.tasks(first.id)[0]?.state !== 'running', 'the old task to end')
    expect(store.thread(thread.id)).toMatchObject({ state: 'running' })
    expect(audit('thread.failed')).toHaveLength(0)
    // The freed slot and the move both start the thread: one worker, no second try.
    expect(store.threadWorkers(thread.id)).toHaveLength(2)
    expect(audit('worker.refused')).toHaveLength(0)
    expect(h.surface.sent.some((message) => /waiting to start/.test(message.text))).toBe(false)
    expect(store.worker(second?.id as string)?.state).toBe('running')
  })
})

describe('pausing a node from the web', () => {
  it('needs the anti-forgery token, shows the state and goes back to the node page', async () => {
    await start()
    const id = await h.surface.say('/web')
    const reply = await waitFor(
      () => h.surface.sent.find((message) => message.replyTo === id),
      'the sign-in link',
    )
    const link = /(http:\/\/\S+)/.exec(reply.text)?.[1] as string
    const opened = await openLink(link)
    const cookie = (opened.headers.get('set-cookie') ?? '').split(';')[0] as string
    const url = (path: string) => `${h.conductor.web.url}${path}`
    const page = async (path: string) => (await fetch(url(path), { headers: { cookie } })).text()
    const before = await page('/nodes/alpha')
    const csrf = /<meta name="csrf" content="([^"]+)">/.exec(before)?.[1] as string
    expect(before).toContain('action="/api/nodes/alpha/pause"')

    const forged = await fetch(url('/api/nodes/alpha/pause'), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
      body: 'back=/nodes/alpha',
    })
    expect(forged.status).toBe(403)
    expect(h.conductor.store.nodeByLabel('alpha')?.paused_at).toBeNull()

    const form = (path: string, extra = '') =>
      fetch(url(path), {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
        body: `csrf=${encodeURIComponent(csrf)}&back=/nodes/alpha${extra}`,
        redirect: 'manual',
      })
    const paused = await form('/api/nodes/alpha/pause', '&now=true')
    expect(paused.status).toBe(303)
    expect(paused.headers.get('location')).toBe('/nodes/alpha')
    expect(audit('node.paused')[0]).toMatchObject({ now: true })
    const after = await page('/nodes/alpha')
    expect(after).toContain('action="/api/nodes/alpha/resume"')
    expect(after).toMatch(/Paused by [^<]+ /)
    expect(await page('/fleet')).toContain('Paused')
    const fleet = (await (await fetch(url('/api/fleet'), { headers: { cookie } })).json()) as {
      nodes: { node: string; paused: boolean }[]
    }
    expect(fleet.nodes[0]).toMatchObject({ node: 'alpha', paused: true })

    expect((await form('/api/nodes/alpha/resume')).status).toBe(303)
    expect(h.conductor.store.nodeByLabel('alpha')?.paused_at).toBeNull()
    // Both are audited with the signed-in operator as who asked (acceptance 22d).
    const operator = h.conductor.store.operators()[0]?.id
    expect(audit('node.paused')[0]?.actor).toBe(operator)
    expect(audit('node.resumed')[0]?.actor).toBe(operator)
    expect((await form('/api/nodes/nowhere/pause')).status).toBe(404)

    // Move: the page offers the other nodes as targets; a bad target changes nothing.
    await h.addNode('beta')
    const offered = await page('/nodes/alpha')
    expect(offered).toContain('name="how" value="move"')
    expect(offered).toContain('<option value="beta">beta</option>')
    expect(offered).not.toContain('<option value="alpha">')
    for (const bad of ['alpha', 'nowhere']) {
      const refused = await form('/api/nodes/alpha/pause', `&how=move&to=${bad}`)
      expect(refused.status).toBe(400)
      expect(h.conductor.store.nodeByLabel('alpha')?.paused_at).toBeNull()
    }
    expect((await form('/api/nodes/alpha/pause', '&how=move&to=beta')).status).toBe(303)
    expect(audit('node.paused')[0]).toMatchObject({ how: 'move', to: 'beta', now: false })
    expect((await form('/api/nodes/alpha/resume')).status).toBe(303)
    // "Any allowed node" sends an empty target: placement chooses.
    expect((await form('/api/nodes/alpha/pause', '&how=move&to=')).status).toBe(303)
    expect(audit('node.paused')[0]).toMatchObject({ how: 'move' })
    expect(audit('node.paused')[0]).not.toHaveProperty('to')
  })
})

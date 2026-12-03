import { afterEach, describe, expect, it } from 'vitest'
import { modelFrom, modelName } from '../src/ui/chat.js'
import { LANGUAGES } from '../src/ui/messages.js'
import type { ModelMenu } from '../src/web-chat.js'
import type { SpawnResult } from '../src/workers.js'
import { Harness, type TestNode, waitFor } from './harness.js'

// The master's model from the UI, and default models per account, node and project (PLAN 5.18,
// acceptance 34).
let h: Harness
let node: TestNode
afterEach(() => h?.close())

const said = (pattern: string) => `^New message from the operator:\\n[^\\n]*${pattern}`
const scenario = [{ match: said('which model'), do: ['!model'] }]

async function start(master = false): Promise<void> {
  h = await Harness.start(master ? { master: scenario } : {})
  node = await h.addNode('alpha')
  await h.allow(node, 'personal-account', { account: { maxConcurrent: 8 } })
  if (master) {
    await h.pair()
    await h.heard(/Paired/)
    h.surface.sent.length = 0
  }
}

function spawned(result: SpawnResult): Extract<SpawnResult, { ok: true }> {
  if (!result.ok) throw new Error(`spawn refused: ${result.rule}: ${result.message}`)
  return result
}

/** Runs one task and returns what it ran with and where each part came from. */
async function run(options: { project?: string; model?: string; effort?: string } = {}) {
  const { workers, store } = h.conductor
  const done = spawned(workers.spawn({ prompt: '!model', spawnedBy: 'test', ...options }))
  await waitFor(() => store.task(done.taskId)?.state === 'done', 'the task')
  const text = store
    .events(done.workerId)
    .filter((event) => event.type === 'text')
    .map((event) => (JSON.parse(event.payload_json) as { text: string }).text)
  const worker = store.worker(done.workerId)
  return { ran: text[0], modelFrom: worker?.model_from, effortFrom: worker?.effort_from }
}

const operator = { actor: 'operator', surface: 'cli' as const, operator: true }
const setting = (
  key: string,
  value: string | undefined,
  scope: { kind: 'node' | 'project' | 'global'; id: string },
) =>
  h.conductor.settings.request(
    value === undefined ? { key, scope } : { key, value, scope },
    operator,
  )

// Ids of our own: a restarted harness counts surface ids from 1 again, and the conductor
// ignores an id it has already seen.
let sent = 0
async function command(text: string): Promise<string> {
  const id = await h.surface.say(text, { id: `cmd-${++sent}` })
  return (await waitFor(() => h.surface.sent.find((m) => m.replyTo === id), text)).text
}

describe('default models (PLAN 5.18)', () => {
  it('resolves chat, then project, then node, then account, then provider', async () => {
    await start()
    const { accounts } = h.conductor
    const alpha = { kind: 'node' as const, id: node.id }
    expect(await run()).toEqual({ ran: 'default/default', modelFrom: null, effortFrom: null })

    accounts.setDefaults('personal-account', { model: 'fake-small', effort: 'low' }, 'operator')
    expect(await run()).toEqual({
      ran: 'fake-small/low',
      modelFrom: 'account',
      effortFrom: 'account',
    })

    setting('workers.model', 'fake-large', alpha)
    expect(await run()).toEqual({ ran: 'fake-large/low', modelFrom: 'node', effortFrom: 'account' })

    setting('workers.model', 'fake-small', { kind: 'project', id: 'site' })
    setting('workers.effort', 'high', { kind: 'project', id: 'site' })
    expect(await run({ project: 'site' })).toEqual({
      ran: 'fake-small/high',
      modelFrom: 'project',
      effortFrom: 'project',
    })
    // Another project falls through to the node.
    expect(await run({ project: 'other' })).toMatchObject({ ran: 'fake-large/low' })
    // The chat's own choice beats every default.
    expect(await run({ project: 'site', model: 'fake-large' })).toEqual({
      ran: 'fake-large/high',
      modelFrom: 'chat',
      effortFrom: 'project',
    })
    // Clearing the node's default brings back the account's.
    setting('workers.model', undefined, alpha)
    expect(await run()).toMatchObject({ ran: 'fake-small/low', modelFrom: 'account' })

    expect(h.conductor.store.auditRows({ action: 'account.model', limit: 5 })).toHaveLength(1)
  })

  it('passes over a default the node policy forbids, and refuses unknown values', async () => {
    await start()
    await h.allow(node, 'personal-account', {
      policy: {
        master: { spawnWorkers: true, maxWorkers: 4, adapters: ['fake'], models: ['fake-small'] },
      },
    })
    const { accounts, settings } = h.conductor
    accounts.setDefaults('personal-account', { model: 'fake-small' }, 'operator')
    setting('workers.model', 'fake-large', { kind: 'project', id: 'site' })
    // The project asks for a model the node may not run: the account's default runs instead.
    expect(await run({ project: 'site' })).toMatchObject({
      ran: 'fake-small/default',
      modelFrom: 'account',
    })
    // An explicit choice is still refused, as before.
    expect(
      h.conductor.workers.spawn({ prompt: '!model', model: 'fake-large', spawnedBy: 'test' }),
    ).toMatchObject({ ok: false, rule: 'model_not_allowed' })

    expect(() => setting('workers.model', 'giant', { kind: 'node', id: node.id })).toThrow(
      'no provider offers the model giant',
    )
    expect(() => setting('workers.model', 'fake-small', { kind: 'global', id: '' })).toThrow()
    expect(() => accounts.setDefaults('personal-account', { model: 'giant' }, 'op')).toThrow(
      'account personal-account does not offer the model giant',
    )
    expect(() => accounts.setDefaults('personal-account', { effort: 'max' }, 'op')).toThrow()
    expect(settings.get('workers.model', { nodeId: node.id })).toBeUndefined()
  })

  it("changing only a task's effort keeps saying where its model came from", async () => {
    await start()
    setting('workers.model', 'fake-large', { kind: 'node', id: node.id })
    const { workers, store } = h.conductor
    const running = spawned(workers.spawn({ prompt: '!sleep 60000', spawnedBy: 'test' }))
    await waitFor(() => store.worker(running.workerId)?.state === 'running', 'the worker')
    expect(workers.setModel(running.workerId, { effort: 'high' }, 'operator')).toEqual({ ok: true })
    expect(store.worker(running.workerId)).toMatchObject({
      model: 'fake-large',
      model_from: 'node',
      effort: 'high',
      effort_from: 'chat',
    })
    expect(workers.setModel(running.workerId, { model: 'fake-small' }, 'operator')).toEqual({
      ok: true,
    })
    expect(store.worker(running.workerId)).toMatchObject({
      model_from: 'chat',
      effort_from: 'chat',
    })
    // Clearing the chat's choice brings back the defaults chain, not the provider's default.
    expect(workers.setModel(running.workerId, { model: null, effort: null }, 'operator')).toEqual({
      ok: true,
    })
    expect(store.worker(running.workerId)).toMatchObject({
      model: 'fake-large',
      model_from: 'node',
      effort: null,
      effort_from: null,
    })
  })

  it('sets defaults with the model command for an account, a node and a project', async () => {
    await start(true)
    expect(await command('/model --account personal-account fake-large high')).toBe(
      'Account personal-account: default model fake-large, effort high.',
    )
    await command('/model --node alpha fake-small')
    await command('/model --project site fake-large low')
    expect(h.conductor.settings.effective('workers.model', { nodeId: node.id })).toMatchObject({
      value: 'fake-small',
      source: 'node',
    })
    expect(await run()).toMatchObject({ ran: 'fake-small/high', modelFrom: 'node' })
    expect(await run({ project: 'site' })).toMatchObject({ ran: 'fake-large/low' })
    expect(await command('/model --node alpha giant')).toMatch(/no provider offers the model giant/)
    // `default` clears a node's and a project's default (acceptance 34 f).
    await command('/model --node alpha default')
    await command('/model --project site default default')
    const { settings } = h.conductor
    expect(settings.get('workers.model', { nodeId: node.id })).toBeUndefined()
    expect(settings.get('workers.model', { project: 'site' })).toBeUndefined()
    expect(settings.get('workers.effort', { project: 'site' })).toBeUndefined()
    expect(await run({ project: 'site' })).toMatchObject({
      ran: 'fake-large/high',
      modelFrom: 'account',
    })
    expect(await command('/model --account personal-account default default')).toBe(
      "Account personal-account: default model the provider's default, effort the provider's default.",
    )
  })
})

describe("the master's model (PLAN 5.18)", () => {
  const masterChat = () => {
    const { webChats } = h.conductor
    return webChats.open({ kind: 'master' }, 'operator')
  }
  const ask = async (text: string) => {
    const id = await h.surface.say(text, { id: `ask-${++sent}` })
    // A slow turn on a loaded machine sends the receipt first; the answer comes after it.
    const answer = (m: { replyTo?: string; text: string }) =>
      m.replyTo === id && m.text !== 'Received. Working on it.'
    return (await waitFor(() => h.surface.sent.find(answer), text)).text
  }

  it('is changed from the chat header, persisted, audited and used from the next step', async () => {
    await start(true)
    expect(await command('/status')).toMatch(
      /^master: (ready|starting|off) \(account master-account/,
    )
    // Pinned behind the binding rules' back: a pinned account cannot power the master either way.
    h.conductor.store.setAccountPinned('master-account', true)
    expect(await command('/status')).toMatch(
      /^master: cannot answer, master-account is pinned to a node and cannot power the master/,
    )
    h.conductor.store.setAccountPinned('master-account', false)
    const { webChats, settings, store } = h.conductor
    const menu = webChats.modelMenu(masterChat())
    expect(menu).toMatchObject({ changeable: true, model: null, modelFrom: null })
    expect(menu.models.map((m) => m.name)).toEqual(['opus', 'sonnet', 'haiku'])
    expect(menu.efforts.map((e) => e.name)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])

    // Nothing set: the provider says which model it ran, and the header names it.
    expect(await ask('which model')).toBe('default/default')
    expect(modelFrom(webChats.modelMenu(masterChat()))).toBe('stub (provider default)')

    webChats.setModel(masterChat(), { model: 'sonnet', effort: 'high' }, 'operator')
    expect(settings.effective('master.model')).toMatchObject({ value: 'sonnet', source: 'global' })
    expect(store.auditRows({ action: 'setting.changed', limit: 5 }).map((r) => r.target)).toEqual(
      expect.arrayContaining(['master.model', 'master.effort']),
    )
    expect(await ask('which model')).toBe('sonnet/high')
    expect(modelFrom(webChats.modelMenu(masterChat()))).toBe('sonnet')

    // A model the master's account does not offer is refused, from the header and from /model.
    expect(() => webChats.setModel(masterChat(), { model: 'giant' }, 'operator')).toThrow(
      /does not offer giant/,
    )
    expect(() => webChats.setModel(masterChat(), { effort: 'turbo' }, 'operator')).toThrow(/turbo/)
    expect(await command('/model giant')).toMatch(/does not offer giant/)

    // The setting outlives a restart; the configuration's value was only the first default.
    await h.restartConductor()
    h.surface.sent.length = 0
    expect(h.conductor.workers.masterPair()).toMatchObject({ model: 'sonnet', effort: 'high' })

    // Back to the account's default, which the header says.
    expect(await command('/model default default')).toMatch(/master\.model/)
    h.conductor.accounts.setDefaults('master-account', { model: 'opus' }, 'operator')
    expect(await command('/model')).toBe(
      "The master runs with opus (its account's default), effort the provider's default.",
    )
    expect(modelFrom(h.conductor.webChats.modelMenu(masterChat()))).toBe('opus (account default)')
  })

  it('names models as people say them', () => {
    expect(modelName('claude-sonnet-5-5')).toBe('Sonnet 5.5')
    expect(modelName('claude-opus-4-1-20250805')).toBe('Opus 4.1')
    expect(modelName('fake-large')).toBe('fake-large')
    const base: ModelMenu = {
      changeable: true,
      model: 'opus',
      effort: null,
      modelFrom: 'node',
      effortFrom: null,
      node: 'alpha',
      models: [],
      efforts: [],
    }
    expect(modelFrom(base)).toBe('opus (from node alpha)')
    expect(modelFrom({ ...base, modelFrom: 'chat' })).toBe('opus')
    expect(modelFrom({ ...base, model: null, modelFrom: null })).toBe('default model')
  })

  it('says one open task in the singular, in every language', () => {
    for (const [lang, messages] of Object.entries(LANGUAGES)) {
      expect(messages['chat.tasksRunningOne'], lang).toMatch(/^1 \S+ \S+ ·/)
      expect(messages['chat.tasksRunningOne'], lang).not.toMatch(/tasks|tarefas|tareas/)
    }
  })

  it('has a singular for every counted noun shown on a page, in every language', () => {
    const counted = [
      'chat.hosts',
      'chat.waitingLive',
      'fleet.waiting',
      'settings.results',
      'chat.openTasks',
    ]
    for (const [lang, messages] of Object.entries(LANGUAGES)) {
      const all = messages as Record<string, string>
      for (const key of counted) expect(all[`${key}One`], `${lang} ${key}One`).toBeTruthy()
      for (const [key, one] of Object.entries(all).filter(
        ([k]) => k.endsWith('One') && all[k.slice(0, -3)]?.includes('{n}'),
      )) {
        expect(one, `${lang} ${key}`).toMatch(/\b1\b/)
        expect(one, `${lang} ${key}`).not.toBe(all[key.slice(0, -3)]?.replace('{n}', '1'))
      }
    }
  })
})

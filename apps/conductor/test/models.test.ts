import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SpawnResult } from '../src/workers.js'
import { Harness, type TestNode, waitFor } from './harness.js'

// Model and effort per worker and task (PLAN 5.18).
let h: Harness
let node: TestNode
beforeEach(async () => {
  h = await Harness.start()
  node = await h.addNode('alpha')
})
afterEach(async () => {
  await h.close()
})

function spawned(result: SpawnResult): Extract<SpawnResult, { ok: true }> {
  if (!result.ok) throw new Error(`spawn refused: ${result.rule}: ${result.message}`)
  return result
}
const texts = (workerId: string) =>
  h.conductor.store
    .events(workerId)
    .filter((event) => event.type === 'text')
    .map((event) => (JSON.parse(event.payload_json) as { text: string }).text)
const audit = (action: string) =>
  h.conductor.store
    .auditRows({ action, limit: 20 })
    .map((row) => ({ actor: row.actor, target: row.target, ...JSON.parse(row.detail_json) }))

describe('model and effort (PLAN 5.18)', () => {
  it('runs with the chosen pair, and a change applies from the next turn on', async () => {
    await h.allow(node, 'personal-account')
    const { workers, store } = h.conductor
    const run = spawned(
      workers.spawn({
        prompt: '!model',
        keep: true,
        model: 'fake-large',
        effort: 'high',
        spawnedBy: 'test',
      }),
    )
    await waitFor(() => store.task(run.taskId)?.state === 'done', 'the first task')
    expect(texts(run.workerId)).toEqual(['fake-large/high'])
    expect(store.task(run.taskId)).toMatchObject({ model: 'fake-large', effort: 'high' })

    expect(workers.modelOptions(run.workerId)).toEqual({
      model: 'fake-large',
      effort: 'high',
      models: [
        { name: 'fake-large', allowed: true },
        { name: 'fake-small', allowed: true },
      ],
      efforts: [
        { name: 'low', allowed: true },
        { name: 'high', allowed: true },
      ],
    })
    expect(
      workers.setModel(run.workerId, { model: 'fake-small', effort: 'low' }, 'operator'),
    ).toEqual({ ok: true })
    const next = workers.send(run.workerId, '!model\n!history', { actor: 'test' })
    if (!next.ok) throw new Error(next.message)
    await waitFor(() => store.task(next.taskId)?.state === 'done', 'the second task')
    // The new pair, on the same session: the agent still has the first prompt.
    expect(texts(run.workerId).slice(1)).toEqual(['fake-small/low', JSON.stringify(['!model'])])
    // Each task keeps the pair it ran with.
    expect(store.task(run.taskId)).toMatchObject({ model: 'fake-large', effort: 'high' })
    expect(store.task(next.taskId)).toMatchObject({ model: 'fake-small', effort: 'low' })
    expect(audit('worker.model')).toEqual([
      expect.objectContaining({
        actor: 'operator',
        target: run.workerId,
        from: { model: 'fake-large', effort: 'high' },
        to: { model: 'fake-small', effort: 'low' },
      }),
    ])
    // Back to the provider's default.
    expect(workers.setModel(run.workerId, { model: null, effort: null }, 'operator').ok).toBe(true)
    const third = workers.send(run.workerId, '!model', { actor: 'test' })
    if (!third.ok) throw new Error(third.message)
    await waitFor(() => store.task(third.taskId)?.state === 'done', 'the third task')
    expect(texts(run.workerId).at(-1)).toBe('default/default')
  })

  it('greys out what the account or the node policy leaves out, and refuses it everywhere', async () => {
    await h.allow(node, 'personal-account', {
      policy: {
        master: {
          spawnWorkers: true,
          maxWorkers: 4,
          adapters: ['fake'],
          models: ['fake-large', 'fake-small'],
        },
      },
      account: { caps: { models: ['fake-small'] } },
    })
    const { workers, store } = h.conductor
    const refused = workers.spawn({ prompt: '!model', model: 'fake-large', spawnedBy: 'test' })
    expect(refused).toMatchObject({ ok: false, rule: 'model_not_allowed' })
    expect(workers.spawn({ prompt: '!model', model: 'giant', spawnedBy: 'test' })).toMatchObject({
      ok: false,
      rule: 'model_unknown',
    })
    expect(workers.spawn({ prompt: '!model', effort: 'max', spawnedBy: 'test' })).toMatchObject({
      ok: false,
      rule: 'effort_unknown',
    })

    const run = spawned(
      workers.spawn({ prompt: '!model', keep: true, model: 'fake-small', spawnedBy: 'test' }),
    )
    await waitFor(() => store.task(run.taskId)?.state === 'done', 'the task')
    expect(workers.modelOptions(run.workerId)?.models).toEqual([
      { name: 'fake-large', allowed: false, reason: 'account personal-account does not offer it' },
      { name: 'fake-small', allowed: true },
    ])
    expect(workers.setModel(run.workerId, { model: 'fake-large' }, 'operator')).toEqual({
      ok: false,
      message: 'model fake-large: account personal-account does not offer it',
    })
    expect(store.worker(run.workerId)).toMatchObject({ model: 'fake-small' })
    expect(audit('worker.model_refused')).toHaveLength(1)

    // The node decides too: a policy that drops the model refuses the next turn there.
    await h.allow(node, 'personal-account', {
      policy: {
        master: { spawnWorkers: true, maxWorkers: 4, adapters: ['fake'], models: ['fake-large'] },
      },
    })
    expect(workers.modelOptions(run.workerId)?.models[1]).toEqual({
      name: 'fake-small',
      allowed: false,
      reason: 'the policy of alpha does not allow it',
    })
  })
})

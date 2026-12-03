import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SpawnResult } from '../src/workers.js'
import { Harness, type TestNode } from './harness.js'

let h: Harness
let small: TestNode
let big: TestNode
beforeEach(async () => {
  h = await Harness.start()
  small = await h.addNode('small')
  big = await h.addNode('big')
  for (const node of [small, big]) {
    await h.allow(node, 'personal-account', { account: { maxConcurrent: 4 } })
    await h.allow(node, 'second-account', { account: { maxConcurrent: 4 } })
  }
  // The big machine wins whenever nothing else decides.
  await run('node prefer small 0')
  await run('node prefer big 1')
})
afterEach(async () => {
  await h.close()
})

const CLI = { via: 'cli' as const, actor: 'cli' }
const run = (line: string) => h.conductor.commands.run(line, CLI)
const plan = (request: { node?: string; account?: string; project?: string }) =>
  h.conductor.workers.plan({
    ...request,
    scope: { tier: 'strict', fsRoots: [], secrets: [], network: [], tools: [] } as never,
  })

function refused(result: SpawnResult): Extract<SpawnResult, { ok: false }> {
  if (result.ok) throw new Error('the spawn was not refused')
  return result
}

describe('projects (PLAN 5.18)', () => {
  it('pins a project to a node: its work runs only there, other work is untouched', async () => {
    expect(await run('project new website --repo https://example.com/site.git')).toMatch(/created/)
    expect(await run('project pin website --node small')).toMatch(/node small pinned/)
    expect(plan({})).toMatchObject({ ok: true, node: { label: 'big' } })
    expect(plan({ project: 'website' })).toMatchObject({ ok: true, node: { label: 'small' } })
    // Naming a node outside the pin is refused, with the rule that says why.
    expect(plan({ project: 'website', node: 'big' })).toMatchObject({
      ok: false,
      rule: 'project_pin',
    })
    // A worker actually lands on the pinned node.
    const spawned = h.conductor.workers.spawn({
      prompt: '!echo hi',
      project: 'website',
      spawnedBy: 'test',
    })
    expect(spawned).toMatchObject({ ok: true, node: 'small' })
    expect(await run('projects')).toMatch(
      /website: nodes small, any account, https:\/\/example.com\/site.git/,
    )
    expect(h.conductor.store.auditRows({ action: 'project.pinned', limit: 5 })).toHaveLength(1)
  })

  it('pins accounts, and a pin never widens what the node policy allows', async () => {
    await run('project new app')
    await run('project pin app --account second-account')
    expect(plan({ project: 'app' })).toMatchObject({ ok: true, account: { id: 'second-account' } })
    expect(plan({ project: 'app', account: 'personal-account' })).toMatchObject({
      ok: false,
      rule: 'project_pin',
    })
    // A third node whose policy allows no account: pinning the project to it does not help.
    const closed = await h.addNode('closed')
    await run('project pin app --node closed')
    await run('project pin app --node small')
    await run('project unpin app --node small')
    const placed = plan({ project: 'app' })
    expect(placed.ok).toBe(false)
    if (!placed.ok) {
      expect(
        placed.refused.every((item) => item.node === 'closed' || item.rule === 'project_pin'),
      ).toBe(true)
      expect(
        placed.refused.some((item) => item.node === 'closed' && item.rule !== 'project_pin'),
      ).toBe(true)
    }
    expect(closed.label).toBe('closed')
  })

  it('an archived project takes no new work until it is restored', async () => {
    await run('project new old')
    expect(await run('project archive old')).toMatch(/archived/)
    const result = refused(
      h.conductor.workers.spawn({ prompt: 'x', project: 'old', spawnedBy: 'test' }),
    )
    expect(result.rule).toBe('project_archived')
    expect(result.transient).toBe(false)
    await run('project restore old')
    expect(plan({ project: 'old' })).toMatchObject({ ok: true })
  })

  it('registers a project the first time work names it, and refuses a malformed name', async () => {
    const spawned = h.conductor.workers.spawn({
      prompt: '!echo hi',
      project: 'new-thing',
      spawnedBy: 'test',
    })
    expect(spawned.ok).toBe(true)
    expect(h.conductor.projects.list().map((p) => p.project)).toContain('new-thing')
    const bad = refused(
      h.conductor.workers.spawn({ prompt: 'x', project: '../etc', spawnedBy: 'test' }),
    )
    expect(bad.rule).toBe('bad_project')
    expect(await run('project new website')).toMatch(/created/)
    expect(await run('project new website')).toMatch(/already exists/)
    expect(await run('project pin website --node nowhere')).toMatch(/no node named nowhere/)
    expect(await run('project pin website')).toMatch(/usage/)
  })

  it('the master reads the projects and their pins, and cannot change them', async () => {
    await run('project new website')
    await run('project pin website --node small')
    const master = { kind: 'master' as const, name: 'master' }
    const listed = h.conductor.capabilities.call(master, 'projects_list', {})
    expect(listed.isError).toBeFalsy()
    expect(JSON.parse(listed.text)).toEqual([
      expect.objectContaining({ project: 'website', nodes: ['small'], accounts: [] }),
    ])
    const names = h.conductor.capabilities.tools('master').map((tool) => tool.name)
    expect(names.filter((name) => name.startsWith('projects_'))).toEqual(['projects_list'])
  })

  it("a project node chat's model menu offers what the project's pinned account offers", async () => {
    await h.allow(small, 'small-models', {
      account: { maxConcurrent: 4, caps: { models: ['fake-small'] } },
    })
    await run('project new website')
    await run('project pin website --account small-models')
    const { webChats } = h.conductor
    const chat = webChats.open({ kind: 'node', label: 'small', project: 'website' }, 'operator')
    expect(webChats.modelMenu(chat).models).toContainEqual(
      expect.objectContaining({ name: 'fake-large', allowed: false }),
    )
    expect(() => webChats.setModel(chat, { model: 'fake-large' }, 'operator')).toThrow(
      /does not offer it/,
    )
  })
})

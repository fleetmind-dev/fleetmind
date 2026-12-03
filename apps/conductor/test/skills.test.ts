import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Harness, openLink, type TestNode, waitFor } from './harness.js'

let h: Harness
afterEach(() => h?.close())

function install(node: TestNode, name: string, version: string, description: string): void {
  const dir = join(node.dir, 'skills', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\nversion: ${version}\ndescription: ${description}\nsource: git.example.com/acme/skills\n---\nSteps.\n`,
  )
}

const reported = (node: TestNode) => {
  const row = h.conductor.store.node(node.id)
  return ((row?.last_metrics_json && JSON.parse(row.last_metrics_json).skills) ?? []) as {
    name: string
  }[]
}

async function signIn(): Promise<{ cookie: string; csrf: string }> {
  const operator = h.conductor.store.operators()[0]?.id as string
  const opened = await openLink(h.conductor.web.loginLink(operator))
  const cookie = (opened.headers.get('set-cookie') ?? '').split(';')[0] as string
  const page = await (await fetch(`${h.conductor.web.url}/fleet`, { headers: { cookie } })).text()
  return { cookie, csrf: /<meta name="csrf" content="([^"]+)">/.exec(page)?.[1] as string }
}

/** Runs one job on the node and returns what the agent said. */
async function run(_node: TestNode, prompt: string, project?: string): Promise<string> {
  const before = h.surface.sent.length
  const thread = h.conductor.threads.open(
    { title: 'skills check', prompt, ...(project ? { project } : {}), scope: { tier: 'strict' } },
    { surface: 'memory', chatRef: 'chat-operator', actor: 'operator' },
  )
  const done = await waitFor(
    () =>
      h.surface.sent
        .slice(before)
        .find((message) => message.text.startsWith(`[${h.conductor.threads.tag(thread)}] done`)),
    'the job',
  )
  return done.text
}

describe('skills (PLAN 5.16 Skills)', () => {
  it('lists installed skills, turns one on through a policy proposal, and loads only that', async () => {
    h = await Harness.start({ config: { approvals: { mode: 'chat' } } })
    const node = await h.addNode('alpha')
    await h.pair()
    await h.heard(/Paired/)
    await h.allow(node, 'personal-account')
    install(node, 'test-runner', '1.4.0', 'Runs the test suite.')
    install(node, 'release-notes', '0.9.2', 'Drafts release notes.')
    // Not a skill: no SKILL.md, or a name that is not a slug.
    mkdirSync(join(node.dir, 'skills', 'empty-folder'), { recursive: true })
    mkdirSync(join(node.dir, 'skills', 'Bad Name'), { recursive: true })
    writeFileSync(join(node.dir, 'skills', 'Bad Name', 'SKILL.md'), 'x')
    node.agent.sendMetrics()
    await waitFor(() => reported(node).length === 2, 'the skills reported')
    expect(reported(node)).toEqual([
      expect.objectContaining({ name: 'release-notes', version: '0.9.2' }),
      expect.objectContaining({ name: 'test-runner', description: 'Runs the test suite.' }),
    ])

    // The node's policy lists no skill yet: a worker loads none, whatever is installed.
    expect(await run(node, '!skills')).toMatch(/done: \[\]$/)

    const auth = await signIn()
    const page = await (
      await fetch(`${h.conductor.web.url}/settings/skills`, { headers: { cookie: auth.cookie } })
    ).text()
    expect(page).toContain('test-runner')
    expect(page).toContain('git.example.com/acme/skills')
    expect(page).toContain(
      'data-propose="/api/skills/node" data-node="alpha" data-skill="test-runner"',
    )

    // Turning it on is a proposal; nothing changes until the operator confirms in the chat.
    const asked = await fetch(`${h.conductor.web.url}/api/skills/node`, {
      method: 'POST',
      headers: {
        cookie: auth.cookie,
        'x-csrf-token': auth.csrf,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ node: 'alpha', skill: 'test-runner', on: true }),
    })
    expect(asked.status).toBe(202)
    const proposal = await h.heard(/lets workers on alpha load the skill test-runner/)
    expect(h.conductor.policies.active(node.id)?.policy.master.skills).toEqual([])
    expect(await h.surface.press(`ap:${proposal.approvalId}:y`)).toMatch(/^approved/)
    await waitFor(
      () => h.conductor.policies.active(node.id)?.policy.master.skills.includes('test-runner'),
      'the policy with the skill',
    )
    expect(await run(node, '!skills')).toMatch(/done: \["test-runner"\]$/)

    // A project narrows the list; it can never add a skill the policy leaves out.
    await h.surface.say('/set skills.enabled release-notes --project website')
    await h.heard(/skills.enabled/)
    expect(await run(node, '!skills', 'website')).toMatch(/done: \[\]$/)
    await h.surface.say('/set skills.enabled test-runner,release-notes --project docs')
    await h.heard(/skills.enabled/)
    expect(await run(node, '!skills', 'docs')).toMatch(/done: \["test-runner"\]$/)
  })
})

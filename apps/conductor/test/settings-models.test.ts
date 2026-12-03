import { afterEach, describe, expect, it } from 'vitest'
import { Harness, openLink, type TestNode, waitFor } from './harness.js'

// Settings › Models in the web UI (PLAN 5.18, acceptance 34; docs/mockups-clean/settings-new-models.html).
let h: Harness
let node: TestNode
afterEach(() => h?.close())

async function start(options: { master?: boolean; models?: string[] } = {}) {
  h = await Harness.start(options.master ? { master: [] } : {})
  node = await h.addNode('alpha')
  await h.allow(node, 'personal-account', {
    account: { maxConcurrent: 8 },
    ...(options.models
      ? {
          policy: {
            master: {
              spawnWorkers: true,
              maxWorkers: 4,
              adapters: ['fake'],
              models: options.models,
            },
          },
        }
      : {}),
  })
  h.conductor.projects.ensure('site', 'operator')
  await h.pair()
  await h.heard(/Paired/)
}

async function signIn(): Promise<string> {
  const id = await h.surface.say('/web')
  const reply = await waitFor(() => h.surface.sent.find((m) => m.replyTo === id), 'the link')
  const opened = await openLink(/(http:\/\/\S+)/.exec(reply.text)?.[1] as string)
  return (opened.headers.get('set-cookie') ?? '').split(';')[0] as string
}

const url = (path: string) => `${h.conductor.web.url}${path}`

async function page(cookie: string, query = ''): Promise<string> {
  const response = await fetch(url(`/settings/models${query}`), { headers: { cookie } })
  expect(response.status).toBe(200)
  return response.text()
}

/** Posts the Models form the way a browser without the page script does. */
async function save(cookie: string, fields: Record<string, string>) {
  const html = await page(cookie)
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1] as string
  return fetch(url('/api/models'), {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf, back: '/settings/models', ...fields }),
  })
}

/** The chain's winning row and the answer under it, as text. */
const explained = (html: string) => ({
  win: /<li class="is-win"><span class="chain__k">([^<]+)/.exec(html)?.[1],
  answer: /<p class="answer">(.*?)<\/p>/
    .exec(html)?.[1]
    ?.replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' '),
})

describe('Settings › Models (acceptance 34)', () => {
  it('sets and clears the account, computer and project defaults, and explains the chain', async () => {
    await start()
    const cookie = await signIn()
    const where = '?project=site&node=alpha&account=personal-account'

    let html = await page(cookie, where)
    for (const label of ['Default model on personal-account', 'Default model on alpha']) {
      expect(html).toContain(`aria-label="${label}"`)
    }
    expect(html).toContain('aria-label="Default model for site"')
    // Pickers offer what exists, never a text field.
    expect(html).toContain('<option value="fake-large">fake-large</option>')
    expect(html).not.toMatch(/<input[^>]+name="[^"]*:model"/)
    expect(explained(html)).toEqual({
      win: 'Provider default',
      answer:
        'A new task in site on alpha uses the provider’s default model because nothing else sets one.',
    })

    // The account's default.
    expect((await save(cookie, { 'account:personal-account:model': 'fake-small' })).status).toBe(
      303,
    )
    expect(h.conductor.accounts.get('personal-account')?.caps.defaultModel).toBe('fake-small')
    expect(explained(await page(cookie, where)).win).toBe('Account · personal-account')

    // The computer's beats the account's; its effort too.
    await save(cookie, { 'node:alpha:model': 'fake-large', 'node:alpha:effort': 'high' })
    expect(h.conductor.settings.effective('workers.model', { nodeId: node.id })).toMatchObject({
      value: 'fake-large',
      source: 'node',
    })
    html = await page(cookie, where)
    expect(explained(html)).toEqual({
      win: 'Computer · alpha',
      answer:
        'A new task in site on alpha uses fake-large · high effort because the computer alpha sets it.',
    })
    expect(html).toContain('Set here')

    // The project's beats both.
    await save(cookie, { 'project:site:model': 'fake-small' })
    expect(explained(await page(cookie, where)).win).toBe('Project · site')
    // The same page and what a task really runs with agree.
    expect(h.conductor.workers.defaults(node.id, 'personal-account', 'site')).toMatchObject({
      model: 'fake-small',
      modelFrom: 'project',
      effort: 'high',
      effortFrom: 'node',
    })

    // "Use the default" clears a row, model and effort.
    await save(cookie, { clear: 'node:alpha' })
    expect(h.conductor.settings.effective('workers.model', { nodeId: node.id }).source).not.toBe(
      'node',
    )
    expect(h.conductor.settings.effective('workers.effort', { nodeId: node.id }).source).not.toBe(
      'node',
    )
    // Without a project, the account's default applies again.
    expect(explained(await page(cookie, '?project=&node=alpha&account=personal-account'))).toEqual({
      win: 'Account · personal-account',
      answer: 'A new task on alpha uses fake-small because the account personal-account sets it.',
    })

    // Every change is audited where the other surfaces audit it.
    expect(h.conductor.store.auditRows({ action: 'account.model', limit: 5 })).toHaveLength(1)
    expect(
      h.conductor.store
        .auditRows({ action: 'setting.changed', limit: 20 })
        .map((row) => row.target),
    ).toEqual(expect.arrayContaining(['workers.model', 'workers.effort']))
  })

  it('refuses what no provider or account offers, in the same words as the chat', async () => {
    await start()
    const cookie = await signIn()
    const refused = await save(cookie, { 'node:alpha:model': 'giant' })
    expect(refused.status).toBe(400)
    expect(await refused.text()).toContain('no provider offers the model giant')
    expect((await save(cookie, { 'account:personal-account:model': 'giant' })).status).toBe(400)
    expect((await save(cookie, { 'node:nowhere:model': 'fake-small' })).status).toBe(400)
    expect((await save(cookie, { 'everything:model': 'fake-small' })).status).toBe(400)
  })

  it('marks a default the computer may not run as passed over', async () => {
    await start({ models: ['fake-small'] })
    const cookie = await signIn()
    // The computer's picker only offers what its policy allows.
    const html = await page(cookie)
    const alpha = /aria-label="Default model on alpha"[\s\S]*?<\/select>/.exec(html)?.[0] ?? ''
    expect(alpha).toContain('fake-small')
    expect(alpha).not.toContain('fake-large')

    h.conductor.accounts.setDefaults('personal-account', { model: 'fake-small' }, 'operator')
    await save(cookie, { 'project:site:model': 'fake-large' })
    const chain = await page(cookie, '?project=site&node=alpha&account=personal-account')
    expect(explained(chain).win).toBe('Account · personal-account')
    expect(chain).toContain('Set, but it cannot run here')
  })

  it("changes the master's model and effort, and gives it back to its account", async () => {
    await start({ master: true })
    const cookie = await signIn()
    let html = await page(cookie)
    expect(html).toContain('aria-label="Master model"')
    expect(html).toContain('master-account')
    expect(html).toContain('Set at install')

    await save(cookie, { 'master:model': 'sonnet', 'master:effort': 'high' })
    expect(h.conductor.workers.masterPair()).toMatchObject({ model: 'sonnet', effort: 'high' })
    html = await page(cookie)
    expect(html).toContain('<option value="sonnet" selected>')

    const refused = await save(cookie, { 'master:model': 'giant' })
    expect(refused.status).toBe(400)
    expect(await refused.text()).toMatch(/does not offer giant/)

    await save(cookie, { clear: 'master' })
    expect(h.conductor.workers.masterPair()).toMatchObject({ model: null, effort: null })
  })

  it('gives the master back to its account when the configuration file names a model', async () => {
    await start({ master: true })
    // The configuration file's first value; an unset alone would fall back to it.
    h.conductor.config.master.model = 'sonnet'
    const cookie = await signIn()
    expect(h.conductor.workers.masterPair()).toMatchObject({ model: 'sonnet', modelFrom: 'master' })
    await save(cookie, { clear: 'master' })
    expect(h.conductor.workers.masterPair()).toMatchObject({ model: null })
    expect(await page(cookie)).not.toContain('<option value="sonnet" selected>')
  })

  it('keeps a default the policy no longer allows when another row is saved', async () => {
    await start({ models: ['fake-small'] })
    const by = { actor: 'operator', surface: 'cli' as const, operator: true }
    const scope = { kind: 'node' as const, id: node.id }
    h.conductor.settings.request({ key: 'workers.model', value: 'fake-large', scope }, by)
    const cookie = await signIn()
    const alpha = (html: string) =>
      /aria-label="Default model on alpha"[\s\S]*?<\/select>/.exec(html)?.[0] ?? ''
    const shown = alpha(await page(cookie))
    expect(shown).toContain('<option value="fake-large" selected>')
    // The browser posts every row as shown: alpha's selected value with the project's change.
    const selected = /<option value="([^"]*)" selected>/.exec(shown)?.[1] as string
    expect(
      (await save(cookie, { 'node:alpha:model': selected, 'project:site:model': 'fake-small' }))
        .status,
    ).toBe(303)
    expect(h.conductor.settings.get('workers.model', { nodeId: node.id })).toBe('fake-large')
  })

  it('writes nothing when one row of the save names something gone', async () => {
    await start()
    const cookie = await signIn()
    const refused = await save(cookie, {
      'account:personal-account:model': 'fake-small',
      'node:gone:model': 'fake-small',
    })
    expect(refused.status).toBe(400)
    expect(h.conductor.accounts.get('personal-account')?.caps.defaultModel).toBeUndefined()
  })
})

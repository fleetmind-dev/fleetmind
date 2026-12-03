import { randomToken, sha256Hex } from '@fleetmind/core'
import { afterEach, describe, expect, it } from 'vitest'
import { CARD_TTL_MS } from '../src/cards.js'
import { LANGUAGES } from '../src/ui/messages.js'
import { Harness, waitFor } from './harness.js'
import { TelegramMock } from './telegram-mock.js'

let h: Harness
let mock: TelegramMock | undefined
afterEach(async () => {
  await h?.close()
  await mock?.close()
  mock = undefined
})

const store = () => h.conductor.store
const audit = (action: string) =>
  store()
    .auditRows({ action, limit: 100 })
    .map((row) => ({ actor: row.actor, target: row.target, ...JSON.parse(row.detail_json) }))

/** The master triaging the operator's latest message calls `ui.card`. */
async function masterCard(kind: string, params: Record<string, unknown> = {}) {
  await h.surface.say(`please ${kind}`)
  const message = await waitFor(
    () =>
      store()
        .chatLog('memory', 'chat-operator')
        .filter((row) => row.direction === 'in')
        .at(-1),
    'the message',
  )
  return h.conductor.capabilities.call(
    {
      kind: 'master',
      name: 'master',
      messageId: message.id,
      surface: 'memory',
      chatRef: 'chat-operator',
    },
    'ui_card',
    { kind, params },
  )
}
const cardId = (result: { text: string }) => (JSON.parse(result.text) as { card: string }).card

function session() {
  const id = randomToken(32)
  const csrf = randomToken(24)
  const operator = store().operators()[0]?.id as string
  store().addWebSession(sha256Hex(id), operator, csrf, store().now() + 3_600_000)
  return { cookie: `fm_session=${id}`, csrf }
}

async function web(path: string, body?: unknown) {
  const auth = session()
  const response = await fetch(`${h.conductor.web.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      cookie: auth.cookie,
      ...(body === undefined
        ? {}
        : { 'content-type': 'application/json', 'x-csrf-token': auth.csrf }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

describe('action cards (acceptance 29)', () => {
  it('(a) an unknown kind or bad params are refused, and nothing is posted', async () => {
    h = await Harness.start()
    await h.pair()
    const before = h.surface.sent.length
    const unknown = await masterCard('format-disk')
    expect(unknown.isError).toBe(true)
    expect(unknown.text).toMatch(/no card of kind format-disk/)
    expect((await masterCard('constructor')).text).toMatch(/no card of kind constructor/)
    const bad = await masterCard('pause-node', { node: 'Not A Label!' })
    expect(bad.isError).toBe(true)
    const extra = await masterCard('add-node', { label: 'x', sudo: true })
    expect(extra.isError).toBe(true)
    // A setting card names a setting that exists, at a scope it may be set at.
    const noKey = await masterCard('set-setting', { key: 'disk.format' })
    expect(noKey.text).toMatch(/no setting named disk\.format/)
    expect(noKey.isError).toBe(true)
    const wrongScope = await masterCard('set-setting', { key: 'approvals.mode', node: 'x' })
    expect(wrongScope.isError).toBe(true)
    const both = await masterCard('set-setting', {
      key: 'notifications.level',
      node: 'x',
      project: 'p',
    })
    expect(both.isError).toBe(true)
    expect(store().db.prepare('SELECT COUNT(*) AS n FROM action_cards').get()).toEqual({ n: 0 })
    // Only the receipts of the requests went out, no card.
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(
      h.surface.sent.slice(before).some((message) => /Pause|Add the node/.test(message.text)),
    ).toBe(false)
  })

  it('(b) a submitted card runs the settings handler, with its validation, confirmation and audit', async () => {
    h = await Harness.start({ config: { approvals: { mode: 'chat' } } })
    await h.pair()
    const plain = cardId(await masterCard('set-setting', { key: 'artifacts.retention' }))
    // The setting by its plain-language name, as the settings screen shows it.
    await h.heard(/^How long files are kept/)
    // A bad value is refused as the settings form refuses it, before anything changed: the
    // card stays open to be corrected.
    const refused = await web(`/api/cards/${plain}`, { value: 'loud' })
    expect(refused.status).toBe(400)
    const view = await web(`/api/cards/${plain}`)
    expect(view.body).toMatchObject({ kind: 'set-setting', state: 'open' })
    expect((await web(`/api/cards/${plain}`, { value: 'ttl:7d' })).status).toBe(200)
    expect(h.conductor.settings.get('artifacts.retention')).toBe('ttl:7d')

    const again = cardId(await masterCard('set-setting', { key: 'notifications.level' }))
    const applied = await web(`/api/cards/${again}`, { value: 'blockers' })
    expect(applied.status).toBe(200)
    expect(h.conductor.settings.get('notifications.level')).toBe('blockers')
    expect(audit('setting.changed').at(0)).toMatchObject({ target: 'notifications.level' })

    // A sensitive key waits for the confirmation in the chat, as from the web form.
    const sensitive = cardId(await masterCard('set-setting', { key: 'attribution.omitAi' }))
    const pending = await web(`/api/cards/${sensitive}`, { value: 'off' })
    expect(pending.body.result).toMatch(/confirm/i)
    expect(h.conductor.settings.get('attribution.omitAi')).toBe(true)
    expect(audit('card.submitted')).toHaveLength(3)
  })

  it('an Add MCP card names who may use the server, and says so when nobody can yet', async () => {
    h = await Harness.start()
    await h.pair()
    await h.addNode('alpha')
    for (const id of ['work-account', 'personal-account'])
      h.conductor.accounts.add(
        { id, provider: 'claude-code', credentialMode: 'node-login' },
        'test',
      )
    const bare = cardId(
      await masterCard('add-mcp', { id: 'notes', url: 'https://mcp.example.com' }),
    )
    // The pickers list what exists, all ticked as on the Add custom MCP screen.
    const picks = (await web(`/api/cards/${bare}`)).body.fields as {
      name: string
      type: string
      value?: string
      options?: { value: string }[]
    }[]
    expect(picks.filter((f) => f.type === 'choices')).toMatchObject([
      { name: 'accounts', value: 'personal-account,work-account' },
      { name: 'nodes', value: 'alpha' },
    ])
    // Nothing ticked: the server reaches nobody yet, and the reply says so.
    const alone = await web(`/api/cards/${bare}`, {
      service: 'notes',
      auth: 'none',
      accounts: '',
      nodes: '',
    })
    expect(alone.body).toMatchObject({ ok: true })
    expect(alone.body.result).toMatch(/names no account and node yet, so no worker gets it/)

    const named = cardId(
      await masterCard('add-mcp', { id: 'notes2', url: 'https://mcp.example.com' }),
    )
    const reached = await web(`/api/cards/${named}`, {
      service: 'notes',
      auth: 'none',
      accounts: ' work-account , personal-account',
      nodes: 'alpha',
    })
    expect(reached.body).toMatchObject({ ok: true })
    expect(reached.body.result).not.toMatch(/no worker/)

    // Something not on the list is refused and the card stays usable.
    const stray = cardId(
      await masterCard('add-mcp', { id: 'notes4', url: 'https://mcp.example.com' }),
    )
    const unknown = await web(`/api/cards/${stray}`, {
      service: 'notes',
      auth: 'none',
      nodes: 'gamma',
    })
    expect(unknown.status).toBe(400)
    expect(store().actionCard(stray)?.state).toBe('open')

    // A mistyped answer is refused and the card stays usable, to be corrected in place.
    const typo = cardId(await masterCard('add-mcp', { id: 'notes3' }))
    const refused = await web(`/api/cards/${typo}`, {
      service: 'notes',
      auth: 'none',
      url: 'not a url',
    })
    expect(refused.status).toBe(400)
    expect(store().actionCard(typo)?.state).toBe('open')
    const fixed = await web(`/api/cards/${typo}`, {
      service: 'notes',
      auth: 'none',
      url: 'https://mcp.example.com',
    })
    expect(fixed.body).toMatchObject({ ok: true })
    expect(h.conductor.connections.get('notes2')).toMatchObject({
      accountIds: ['personal-account', 'work-account'],
      nodeIds: [h.nodes[0]?.id],
    })
  })

  it('a card whose handler refused without acting stays open; one that may have acted is spent', async () => {
    h = await Harness.start()
    await h.pair()
    await h.addNode('alpha')
    // A mistyped token, a wrong recovery key: nothing changed, so the operator tries again.
    for (const [kind, answer] of [
      ['connect-telegram', { token: 'not-a-token' }],
      ['restore-backup', { recoveryKey: 'wrong-key' }],
    ] as const) {
      const id = cardId(await masterCard(kind))
      const refused = await web(`/api/cards/${id}`, answer)
      expect(refused.status, kind).toBe(400)
      expect(store().actionCard(id)?.state, kind).toBe('open')
    }
    // Other kinds keep single use for everything that reached the handler.
    const signIn = cardId(
      await masterCard('sign-in-account', { node: 'alpha', account: 'personal-account' }),
    )
    expect((await web(`/api/cards/${signIn}`, {})).status).toBe(400)
    expect(store().actionCard(signIn)?.state).toBe('failed')
  })

  it('a Telegram press that names no offered choice applies nothing, not the proposed value', async () => {
    h = await Harness.start()
    await h.pair()
    const before = h.conductor.settings.get('notifications.level')
    const id = cardId(
      await masterCard('set-setting', { key: 'notifications.level', value: 'blockers' }),
    )
    // A button whose value left the list since the card was posted, or a made-up one.
    expect(await h.surface.press(`cd:${id}:#AAAAAAAAAAAAAAAA`)).toBe(
      'fill in every field of the card',
    )
    expect(await h.surface.press(`cd:${id}:go`)).toBe('fill in every field of the card')
    expect(h.conductor.settings.get('notifications.level')).toBe(before)
    expect((await web(`/api/cards/${id}`)).body).toMatchObject({ state: 'open' })
  })

  it('(c, d) a card is single-use, bound to its operator and chat, expires, and the master cannot submit it', async () => {
    h = await Harness.start()
    await h.pair()
    await h.addNode('alpha')
    const id = cardId(await masterCard('add-node', { label: 'beta' }))
    await h.heard(/Add the node beta/)
    const operator = store().operators()[0]?.id as string
    const submit = (by: { operatorId: string; surface: string; chatRef?: string }) =>
      h.conductor.cards.submit(id, by, {}).then(
        (text) => ({ ok: true, text }),
        (error: Error) => ({ ok: false, text: error.message }),
      )
    expect(
      await submit({ operatorId: 'master', surface: 'memory', chatRef: 'chat-operator' }),
    ).toEqual({
      ok: false,
      text: 'only the operator can use a card',
    })
    expect(
      await submit({ operatorId: operator, surface: 'memory', chatRef: 'chat-elsewhere' }),
    ).toMatchObject({
      ok: false,
      text: 'this card belongs to another chat',
    })
    // The press in its own chat works once.
    expect(await h.surface.press(`cd:${id}:go`)).toMatch(/fleetmind-node|install|enrol/i)
    expect(await h.surface.press(`cd:${id}:go`)).toBe('this card was used already')
    // A stranger's press gets silence.
    expect(await h.surface.press(`cd:${id}:go`, 'stranger')).toBeUndefined()

    const late = cardId(await masterCard('add-node', { label: 'gamma' }))
    h.advance(CARD_TTL_MS + 1000)
    expect(
      await h.conductor.cards
        .submit(late, { operatorId: operator, surface: 'web' }, {})
        .catch((e: Error) => e.message),
    ).toBe('this card has expired; ask again for a new one')
    // There is no capability that submits a card, for the master or a worker.
    for (const kind of ['master', 'worker'] as const) {
      expect(
        h.conductor.capabilities
          .list(kind)
          .map((c) => c.name)
          .filter((n) => n.startsWith('ui.')),
      ).toEqual(kind === 'master' ? ['ui.card'] : [])
    }
    expect(
      audit('card.refused')
        .map((row) => row.reason)
        .sort(),
    ).toEqual(['expired', 'notOperator', 'otherChat', 'used'])
  })

  it('(e) in Telegram a card is inline buttons, and a press is answered once', async () => {
    mock = await TelegramMock.start()
    h = await Harness.start({
      config: { chat: { telegram: { enabled: true, apiRoot: mock.url, pollSeconds: 1 } } },
      env: { FLEETMIND_TELEGRAM_BOT_TOKEN: '123456:TEST-TOKEN' },
    })
    mock.pushMessage({
      chatId: 1001,
      userId: 1001,
      text: `/pair ${h.conductor.chat.createPairingCode()}`,
    })
    await waitFor(() => store().operators().length === 1, 'pairing')
    const node = await h.addNode('alpha')
    await h.allow(node, 'personal-account', { policy: {} })
    const operator = store().operators()[0]?.id as string
    const view = h.conductor.cards.create(
      'pause-node',
      { node: 'alpha' },
      { surface: 'telegram', chatRef: '1001', operatorId: operator },
      'master',
    )
    const sent = await waitFor(
      () =>
        mock
          ?.callsOf('sendMessage')
          .find((call) => String(call.params.text).startsWith('Pause alpha')),
      'the card',
    )
    const keyboard = (
      sent.params.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }
    ).inline_keyboard.flat()
    expect(keyboard.map((button) => button.text)).toEqual([
      'Let it finish',
      'Stop now',
      'Save and move',
    ])
    mock.pushCallback({ chatId: 1001, userId: 1001, data: `cd:${view.id}:finish` })
    mock.pushCallback({ chatId: 1001, userId: 1001, data: `cd:${view.id}:now` })
    await waitFor(() => mock?.callsOf('answerCallbackQuery').length === 2, 'both answers')
    const answers = mock.callsOf('answerCallbackQuery').map((call) => String(call.params.text))
    expect(answers[1]).toBe('this card was used already')
    expect(store().nodeByLabel('alpha')?.paused_at).toBeTruthy()
    // A stranger's press: no answer at all.
    mock.pushCallback({ chatId: 2002, userId: 2002, data: `cd:${view.id}:now` })
    await new Promise((resolve) => setTimeout(resolve, 1500))
    expect(mock.callsOf('answerCallbackQuery')).toHaveLength(2)
  })

  it('shows a card in the interface language, with its own words where the catalogue has none', async () => {
    h = await Harness.start()
    await h.pair()
    expect((await web('/api/settings', { key: 'ui.language', value: 'pt-BR' })).status).toBe(200)
    const pt = LANGUAGES['pt-BR'] as Record<string, string>
    const mcp = cardId(await masterCard('add-mcp', { id: 'tracker' }))
    const pause = cardId(await masterCard('pause-node', { node: 'box' }))
    const page = async (id: string) => {
      const auth = session()
      const response = await fetch(`${h.conductor.web.url}/cards/${id}`, {
        headers: { cookie: auth.cookie },
      })
      return response.text()
    }
    const added = await page(mcp)
    expect(added).toContain(pt['card.title.add-mcp.named']?.replace('{id}', 'tracker'))
    expect(added).toContain(`>${pt['card.field.add-mcp.url']}<`)
    expect(added).toContain(`>${pt['card.option.add-mcp.auth.none']}<`)
    expect(added).not.toContain('Server URL')
    const paused = await page(pause)
    expect(paused).toContain(pt['card.title.pause-node']?.replace('{node}', 'box'))
    expect(paused).toContain(`>${pt['card.option.pause-node.how.move']}<`)
    expect(paused).not.toContain('Let it finish')
    // Telegram keeps the card's own words: only the web page follows the interface language.
    expect(h.conductor.cards.view(pause)?.title).toBe('Pause box')
  })

  it('renders in the web chat as a form, keeps its result in place, and opens on its own page', async () => {
    h = await Harness.start()
    await h.pair()
    const auth = session()
    const call = (path: string, body: unknown) =>
      fetch(`${h.conductor.web.url}${path}`, {
        method: 'POST',
        headers: {
          cookie: auth.cookie,
          'x-csrf-token': auth.csrf,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      })
    const page = async (path: string, cookie = auth.cookie) => {
      const response = await fetch(`${h.conductor.web.url}${path}`, { headers: { cookie } })
      return { status: response.status, text: await response.text() }
    }
    const chat = (await (await call('/api/chats', { target: 'master' })).json()) as { id: string }
    await call(`/api/chats/${chat.id}/messages`, { text: 'post only blockers here' })
    const message = await waitFor(
      () =>
        store()
          .chatLog('web', chat.id)
          .find((row) => row.direction === 'in'),
      'the web message',
    )
    const made = await h.conductor.capabilities.call(
      { kind: 'master', name: 'master', messageId: message.id, surface: 'web', chatRef: chat.id },
      'ui_card',
      { kind: 'set-setting', params: { key: 'notifications.level' } },
    )
    const id = cardId(made)
    await waitFor(
      () =>
        store()
          .chatLog('web', chat.id)
          .some((row) => row.dedupe_id === `card:${id}`),
      'the card',
    )

    // Pending: a form with its field, the submit and where the same setting lives.
    const open = (await page(`/chats/${chat.id}`)).text
    expect(open).toContain(`data-card="${id}"`)
    expect(open).toContain('Master · action card · <code>set-setting</code>')
    expect(open).toContain('name="value"')
    expect(open).toMatch(/>Apply<\/button>/)
    expect(open).toContain('href="/settings?q=notifications.level"')
    expect(open).toMatch(/Expires in 30 min · works once, only for you/)

    // Its own page, for the link a chat service sends: only for the operator it was made for.
    expect((await page(`/cards/${id}`)).text).toContain(`data-card="${id}"`)
    expect((await page('/cards/card_nope')).status).toBe(404)

    expect((await call(`/api/cards/${id}`, { value: 'blockers' })).status).toBe(200)
    const done = (await page(`/chats/${chat.id}`)).text
    expect(done).toContain('actcard actcard--done')
    expect(done).not.toContain(`data-card="${id}"`)
    // The result is shown in the card, not posted again beside it.
    const result = store().actionCard(id)?.result as string
    const thread = done.slice(done.indexOf('class="msgs"'), done.indexOf('class="composer"'))
    expect(thread.split(result).length - 1).toBe(1)

    // An expired card says nothing changed.
    const late = await h.conductor.capabilities.call(
      { kind: 'master', name: 'master', messageId: message.id, surface: 'web', chatRef: chat.id },
      'ui_card',
      { kind: 'pause-node', params: { node: 'alpha' } },
    )
    h.advance(CARD_TTL_MS + 1000)
    const expired = (await page(`/chats/${chat.id}`)).text
    expect(expired).toContain('actcard actcard--expired')
    // Near midnight the expiry falls on the next day, and the time carries its date.
    expect(expired).toMatch(
      /Expired at (\d{4}-\d\d-\d\d )?\d\d:\d\d without an answer\. Nothing changed\./,
    )
    expect(expired).not.toContain(`data-card="${cardId(late)}"`)
  })
})

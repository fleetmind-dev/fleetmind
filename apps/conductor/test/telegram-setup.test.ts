import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomToken, sha256Hex } from '@fleetmind/core'
import { afterEach, describe, expect, it } from 'vitest'
import { BOT_COMMANDS, tokenIn } from '../src/telegram-setup.js'
import { Harness, waitFor } from './harness.js'
import { TelegramMock } from './telegram-mock.js'

const TOKEN = `123456:${'z9Y8x7W6v5'.repeat(4)}`
const OPERATOR = 1001

let h: Harness
let mock: TelegramMock
afterEach(async () => {
  await h?.close()
  await mock?.close()
})

/** A web session for the operator, made in the store: this test is not about signing in. */
function session() {
  const id = randomToken(32)
  const csrf = randomToken(24)
  const store = h.conductor.store
  const operator = store.operators()[0]?.id as string
  store.addWebSession(sha256Hex(id), operator, csrf, store.now() + 3_600_000)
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

async function page(path: string) {
  const response = await fetch(`${h.conductor.web.url}${path}`, {
    headers: { cookie: session().cookie },
  })
  return response.text()
}

describe('Telegram set up from the Connections page (acceptance 26e)', () => {
  it('checks the token, sets the bot up, pairs the chat through /start and survives a restart', async () => {
    mock = await TelegramMock.start()
    mock.tokens.add(TOKEN)
    h = await Harness.start({
      config: { chat: { telegram: { apiRoot: mock.url, pollSeconds: 1 } } },
    })
    await h.pair()
    expect(h.conductor.chat.surface('telegram')).toBeUndefined()

    // The dialog suggests a name and username, and takes the token or BotFather's message.
    const dialog = await page('/settings/connections?dialog=telegram')
    expect(dialog).toContain('data-tg-dialog')
    expect(dialog).toMatch(/fleetmind_[0-9a-f]{6}_bot/)
    expect(dialog).toContain('href="https://t.me/BotFather"')
    expect(dialog).toContain('data-tg-token')

    const before = await web('/api/surfaces/telegram')
    expect(before.body).toMatchObject({
      connected: false,
      fromEnv: false,
      setup: { botFather: 'https://t.me/BotFather', name: 'Fleetmind' },
    })
    expect((before.body.setup as { username: string }).username).toMatch(/^fleetmind_\w+_bot$/)

    // Something that is not a token, and a token Telegram refuses, both say so plainly.
    const none = await web('/api/surfaces/telegram/connect', { token: 'hello' })
    expect(none).toMatchObject({
      status: 400,
      body: { error: expect.stringMatching(/no bot token/) },
    })
    const wrong = await web('/api/surfaces/telegram/connect', {
      token: `999999:${'z'.repeat(35)}`,
    })
    expect(wrong).toMatchObject({
      status: 400,
      body: { error: expect.stringMatching(/^Telegram does not know this token\./) },
    })
    expect(h.conductor.chat.surface('telegram')).toBeUndefined()

    // BotFather's whole message, forwarded: the token is picked out of it.
    const forwarded = `Done! Congratulations on your new bot. Use this token to access the HTTP API:\n${TOKEN}\nKeep your token secure.`
    const connected = await web('/api/surfaces/telegram/connect', { token: forwarded })
    expect(connected.status).toBe(200)
    expect(connected.body).toMatchObject({
      username: 'test_bot',
      botLink: 'https://t.me/test_bot',
      pairLink: expect.stringMatching(/^https:\/\/t\.me\/test_bot\?start=[\w-]+$/),
    })
    // The dialog waits for the one-time link to be used.
    expect((await web('/api/surfaces/telegram')).body).toMatchObject({ pairingOpen: true })
    expect(mock.callsOf('setMyCommands')[0]?.params.commands).toEqual(BOT_COMMANDS)
    expect(mock.callsOf('setMyDescription')).toHaveLength(1)
    expect(mock.callsOf('setMyShortDescription')).toHaveLength(1)
    expect(mock.callsOf('deleteWebhook')).toHaveLength(1)
    await waitFor(() => mock.callsOf('getUpdates').length > 0, 'polling to start')

    // One tap on the link sends /start <code>: the chat is paired.
    const code = new URL(connected.body.pairLink as string).searchParams.get('start')
    mock.pushMessage({ chatId: OPERATOR, userId: OPERATOR, text: `/start ${code}` })
    await waitFor(
      () =>
        mock
          .callsOf('sendMessage')
          .some(
            (call) =>
              Number(call.params.chat_id) === OPERATOR && /^Paired/.test(String(call.params.text)),
          ),
      'the pairing answer',
    )
    expect((await web('/api/surfaces/telegram')).body).toMatchObject({
      connected: true,
      bot: 'test_bot',
      pairedChats: 1,
      pairingOpen: false,
      setup: null,
    })
    const list = await page('/settings/connections')
    expect(list).toContain('@test_bot · 1 paired chat')
    expect(list).not.toContain('Connect Telegram</a>')
    const telegram = await page('/settings/connections/telegram')
    expect(telegram).toContain('@test_bot')
    expect(telegram).toMatch(/Listening since \d/)
    expect(telegram).toContain('data-tg-disconnect')
    expect(telegram).toContain('data-setting="surfaces.telegram.voiceReplies"')
    // Pair another chat: a fresh single-use link, audited.
    const another = await web('/api/surfaces/telegram/pair', {})
    expect(another.body.pairLink).toMatch(/^https:\/\/t\.me\/test_bot\?start=[\w-]+$/)
    expect(another.body.pairLink).not.toBe(connected.body.pairLink)
    expect((await web('/api/surfaces/telegram')).body).toMatchObject({ pairingOpen: true })

    // The token is in the vault only.
    const db = readFileSync(join(h.dir, 'conductor', 'fleetmind.sqlite')).toString('latin1')
    const audit = JSON.stringify(h.conductor.store.auditRows({ limit: 500 }))
    for (const text of [db, audit, ...h.logs]) expect(text).not.toContain(TOKEN)
    expect(audit).toContain('surface.telegram_connected')

    // A restart starts the bot again with no config change.
    const polls = mock.callsOf('getUpdates').length
    await h.restartConductor()
    expect(h.conductor.chat.surface('telegram')).toBeDefined()
    await waitFor(() => mock.callsOf('getUpdates').length > polls, 'polling after the restart')

    // Disconnected: it stops, and stays stopped after a restart.
    expect((await web('/api/surfaces/telegram/disconnect', {})).body).toEqual({ removed: true })
    expect(h.conductor.chat.surface('telegram')).toBeUndefined()
    expect((await web('/api/surfaces/telegram/pair', {})).status).toBe(409)
    // The Telegram page with no bot opens Connect Telegram.
    expect(await page('/settings/connections/telegram')).toContain('data-tg-dialog')
    await h.restartConductor()
    expect(h.conductor.chat.surface('telegram')).toBeUndefined()
  })

  it('picks the whole token out of pasted text, also one that ends in a dash', () => {
    const dashed = `123456:${'aB3_'.repeat(8)}xy-`
    expect(
      tokenIn(`Use this token to access the HTTP API:\n${dashed}\nKeep your token secure.`),
    ).toBe(dashed)
    expect(tokenIn(` ${dashed} `)).toBe(dashed)
    expect(tokenIn(TOKEN)).toBe(TOKEN)
    // Part of a longer run of token characters is not a token.
    expect(tokenIn(`x${TOKEN}`)).toBeUndefined()
    expect(tokenIn('no token here')).toBeUndefined()
  })

  it('leaves a token from the environment alone', async () => {
    mock = await TelegramMock.start()
    h = await Harness.start({
      config: { chat: { telegram: { enabled: true, apiRoot: mock.url, pollSeconds: 1 } } },
      env: { FLEETMIND_TELEGRAM_BOT_TOKEN: TOKEN },
    })
    await h.pair()
    expect((await web('/api/surfaces/telegram')).body).toMatchObject({
      connected: true,
      fromEnv: true,
    })
    const refused = await web('/api/surfaces/telegram/connect', { token: TOKEN })
    expect(refused.status).toBe(409)
  })
})

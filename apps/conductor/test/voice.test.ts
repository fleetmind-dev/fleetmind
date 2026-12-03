import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomToken, sha256Hex } from '@fleetmind/core'
import { afterEach, describe, expect, it } from 'vitest'
import { meaningfulUnsure, Voice } from '../src/voice.js'
import { Harness, waitFor } from './harness.js'
import { TelegramMock } from './telegram-mock.js'

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
const NODE = process.execPath
const TOKEN = '123456:TEST-TOKEN'
const OPERATOR = 1001
const STRANGER = 2002

let h: Harness
let mock: TelegramMock
afterEach(async () => {
  await h?.close()
  await mock?.close()
})

const voiceConfig = (stt = 'whisper-local') => ({
  voice: {
    stt,
    tts: 'piper-local',
    whisperCommand: [NODE, fixture('fake-stt.mjs'), '{file}'],
    piperCommand: [NODE, fixture('fake-tts.mjs'), '{file}'],
    piperFormat: 'ogg',
  },
  surfaces: { telegram: { voiceReplies: 'on-voice' } },
})

/** What the stub master hears: the operator's words inside the triage prompt. */
const said = (pattern: string) => `^New message from the operator:\\n[^\\n]*${pattern}`

async function start(
  extra: Record<string, unknown> = voiceConfig(),
  master?: { match: string; do: string[] }[],
) {
  mock = await TelegramMock.start()
  h = await Harness.start({
    ...(master ? { master } : {}),
    config: {
      chat: { telegram: { enabled: true, apiRoot: mock.url, pollSeconds: 1 } },
      ...extra,
    },
    env: { FLEETMIND_TELEGRAM_BOT_TOKEN: TOKEN },
    // The answer, not the receipt, comes first, also when transcribing is slow.
    chatTiming: { ackMs: 5000 },
  })
  mock.pushMessage({
    chatId: OPERATOR,
    userId: OPERATOR,
    text: `/pair ${h.conductor.chat.createPairingCode()}`,
  })
  await waitFor(() => sent().some((text) => text.startsWith('Paired')), 'pairing')
}

const sent = () =>
  mock
    .callsOf('sendMessage')
    .filter((call) => Number(call.params.chat_id) === OPERATOR)
    .map((call) => String(call.params.text))

/** Sends a message and waits for `count` new texts to the operator. */
async function says(message: { text?: string; voice?: string }, count: number) {
  const before = sent().length
  const messageId = mock.pushMessage({
    chatId: OPERATOR,
    userId: OPERATOR,
    ...(message.voice === undefined
      ? { text: message.text }
      : { voice: Buffer.from(message.voice) }),
  })
  await waitFor(() => sent().length >= before + count, `${count} answers`)
  return { messageId, texts: sent().slice(before) }
}

/** The operator's latest voice message as stored. */
const lastVoice = () =>
  h.conductor.store
    .chatLog('telegram', String(OPERATOR))
    .filter((row) => row.direction === 'in' && JSON.parse(row.meta_json).voice)
    .at(-1)

const voiceDir = () => join(h.dir, 'conductor', 'voice-inbox')

describe('voice messages (acceptance 27)', () => {
  it('a voice message is transcribed, shown, and handled like the same text, with a spoken answer', async () => {
    await start()
    const typed = await says({ text: '/nodes' }, 1)
    const spoken = await says({ voice: '/nodes' }, 2)
    expect(spoken.texts).toEqual(['Heard: “/nodes”', typed.texts[0]])
    // on-voice: the answer to the voice message is also spoken; the typed one was not.
    await waitFor(() => mock.callsOf('sendVoice').length === 1, 'the spoken answer')
    const voiceNote = mock.callsOf('sendVoice')[0]?.params as Record<string, string>
    expect(
      Object.values(voiceNote).some((value) => String(value).includes(`SPOKEN:${typed.texts[0]}`)),
    ).toBe(true)
    expect(Number(voiceNote.chat_id)).toBe(OPERATOR)

    // The stored message holds the transcript, and no audio is left anywhere.
    const row = lastVoice()
    expect(h.conductor.store.text(row?.body_ref ?? '')).toBe('/nodes')
    expect(JSON.parse(row?.meta_json ?? '{}').voice).toMatchObject({
      format: 'ogg',
      confirm: false,
    })
    expect(existsSync(voiceDir()) ? readdirSync(voiceDir()) : []).toEqual([])
  })

  it('free speech goes to the master like the same words typed', async () => {
    await start(voiceConfig(), [{ match: said('how are the backups'), do: ['!echo backups ok'] }])
    await says({ text: 'how are the backups' }, 1)
    await waitFor(() => sent().length > 0 && sent().at(-1) === 'backups ok', 'the typed answer')
    const spoken = await says({ voice: 'how are the backups' }, 1)
    expect(spoken.texts[0]).toBe('Heard: “how are the backups”')
    await waitFor(
      () => sent().filter((text) => text === 'backups ok').length === 2,
      'the same answer to the spoken message',
    )
    // Spoken back, since it was asked by voice.
    await waitFor(() => mock.callsOf('sendVoice').length === 1, 'the spoken answer')
  })

  it('asks before acting on an unsure word that may change the meaning', async () => {
    await start()
    const first = await says({ voice: '/node [?pause] alpha' }, 2)
    expect(first.texts).toEqual([
      'Heard: “/node pause alpha”',
      'I am not sure I heard “pause” right. Reply yes to go ahead, or say it again.',
    ])
    // Nothing was acted on yet: the node was not even looked up.
    const row = lastVoice()
    expect(row?.state).toBe('received')
    const yes = await says({ text: 'yes' }, 1)
    expect(yes.texts[0]).toMatch(/alpha/)
    expect(h.conductor.store.chatMessage(row?.id ?? '')?.state).not.toBe('received')

    // Anything but yes drops the unsure one and is handled on its own.
    await says({ voice: '[?delete] everything' }, 2)
    const other = await says({ text: '/nodes' }, 1)
    expect(other.texts[0]).not.toMatch(/delete/)
    // A yes long after the question does not run it.
    await says({ voice: '/node [?pause] alpha' }, 2)
    const stale = lastVoice()
    h.advance(11 * 60_000)
    await says({ text: 'yes' }, 1)
    expect(h.conductor.store.chatMessage(stale?.id ?? '')?.state).not.toBe('received')
    expect(
      h.conductor.store.node(h.conductor.store.nodeByLabel('alpha')?.id ?? '')?.paused_at ?? null,
    ).toBeNull()

    // A provider that scores no word asks about every number and negation, and nothing else.
    expect(meaningfulUnsure([{ word: 'pause' }, { word: 'node' }, { word: '2' }], 0.5)).toEqual([
      { word: '2', probability: 0 },
    ])
    expect(meaningfulUnsure([], 0.5, 'do not stop loop 3').map((w) => w.word)).toEqual(['not', '3'])
    // Unsure filler words do not ask.
    expect(
      meaningfulUnsure(
        [
          { word: 'the', probability: 0.1 },
          { word: 'um', probability: 0.1 },
        ],
        0.5,
      ),
    ).toEqual([])
    expect(
      meaningfulUnsure(
        [
          { word: '15', probability: 0.4 },
          { word: 'not', probability: 0.3 },
        ],
        0.5,
      ),
    ).toHaveLength(2)
  })

  it('a dictated command with a credential is stored and echoed without it', async () => {
    await start()
    const spoken = await says({ voice: '/secret set deploy-key hunter2-canary' }, 2)
    expect(spoken.texts.join('\n')).not.toContain('hunter2-canary')
    expect(h.conductor.store.text(lastVoice()?.body_ref ?? '')).not.toContain('hunter2-canary')
  })

  it('a dictated credential with an unsure word is dropped, not confirmed with its masked text', async () => {
    await start()
    const spoken = await says({ voice: '/secret set deploy-key [?hunter2]' }, 2)
    expect(spoken.texts[1]).toMatch(/could not understand/)
    expect(lastVoice()?.state).not.toBe('received')
    await says({ text: 'yes' }, 1)
    expect(await h.conductor.vault.secrets.get('deploy-key')).toBeUndefined()
  })

  it('the web composer’s recording is transcribed and handled the same way', async () => {
    await start()
    const id = randomToken(32)
    const csrf = randomToken(24)
    const operator = h.conductor.store.operators()[0]?.id as string
    h.conductor.store.addWebSession(
      sha256Hex(id),
      operator,
      csrf,
      h.conductor.store.now() + 3_600_000,
    )
    const headers = { cookie: `fm_session=${id}`, 'x-csrf-token': csrf }
    const opened = await fetch(`${h.conductor.web.url}/api/chats`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ target: 'master' }),
    })
    const chat = (await opened.json()) as { id: string }
    const post = (body: string, type = 'audio/webm', token = csrf) =>
      fetch(`${h.conductor.web.url}/api/chats/${chat.id}/voice`, {
        method: 'POST',
        headers: { ...headers, 'x-csrf-token': token, 'content-type': type },
        body,
      })
    expect((await post('/nodes', 'audio/webm', 'forged')).status).toBe(403)
    expect((await post('/nodes', 'text/plain')).status).toBe(415)
    expect((await post('/nodes')).status).toBe(202)
    await waitFor(() => {
      const log = h.conductor.store.chatLog('web', chat.id)
      return log.filter((row) => row.direction === 'out').length >= 2 && log
    }, 'the transcript and the answer')
    const texts = h.conductor.store
      .chatLog('web', chat.id)
      .map((row) => `${row.direction}:${h.conductor.store.text(row.body_ref)}`)
    expect(texts[0]).toBe('in:/nodes')
    expect(texts).toContain('out:Heard: “/nodes”')
    expect(existsSync(voiceDir()) ? readdirSync(voiceDir()) : []).toEqual([])
  })

  it('the web chat shows the mic, what was heard inside the voice message, and asks about an unsure word with yes and no', async () => {
    await start()
    const id = randomToken(32)
    const csrf = randomToken(24)
    const operator = h.conductor.store.operators()[0]?.id as string
    h.conductor.store.addWebSession(
      sha256Hex(id),
      operator,
      csrf,
      h.conductor.store.now() + 3_600_000,
    )
    const headers = { cookie: `fm_session=${id}`, 'x-csrf-token': csrf }
    const opened = await fetch(`${h.conductor.web.url}/api/chats`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ target: 'master' }),
    })
    const chat = (await opened.json()) as { id: string }
    const page = async () =>
      (await fetch(`${h.conductor.web.url}/chats/${chat.id}`, { headers })).text()
    const voice = (body: string) =>
      fetch(`${h.conductor.web.url}/api/chats/${chat.id}/voice`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'audio/webm' },
        body,
      })
    const outs = () =>
      h.conductor.store.chatLog('web', chat.id).filter((row) => row.direction === 'out').length
    expect(await page()).toContain('data-record')

    expect((await voice('/nodes')).status).toBe(202)
    await waitFor(() => outs() >= 2, 'the transcript and the answer')
    const heard = await page()
    expect(heard).toContain('bubble--voice')
    expect(heard).toContain('<span class="voice__heard">Heard:</span> “/nodes”')
    expect(heard).toContain('audio deleted after transcription')
    // The transcript echo is shown inside the voice message, not again as a reply.
    expect(heard).not.toContain('<p>Heard: “/nodes”</p>')

    const before = outs()
    expect((await voice('deploy to [?staging] now')).status).toBe(202)
    await waitFor(() => outs() >= before + 1, 'the question')
    const asking = await page()
    expect(asking).toMatch(/class="actcard"[^>]*>[\s\S]*?I am not sure I heard “staging” right/)
    expect(asking).toContain('data-say="yes"')
    expect(asking).toContain('data-say="no"')
    const yes = await fetch(`${h.conductor.web.url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'yes' }),
    })
    expect(yes.status).toBeLessThan(300)
    await waitFor(async () => !(await page()).includes('data-say="yes"'), 'the answered question')
    expect(await page()).toContain('Answered')
  })

  it('the web composer has no mic while speech-to-text is off', async () => {
    await start({})
    const id = randomToken(32)
    const operator = h.conductor.store.operators()[0]?.id as string
    h.conductor.store.addWebSession(
      sha256Hex(id),
      operator,
      'x'.repeat(24),
      h.conductor.store.now() + 3_600_000,
    )
    const page = await (
      await fetch(`${h.conductor.web.url}/`, { headers: { cookie: `fm_session=${id}` } })
    ).text()
    expect(page).toContain('data-composer')
    expect(page).not.toContain('data-record')
  })

  it('with voice off, says so; a stranger’s voice note is never downloaded', async () => {
    await start({})
    mock.pushMessage({ chatId: STRANGER, userId: STRANGER, voice: Buffer.from('/nodes') })
    const answer = await says({ voice: '/nodes' }, 1)
    expect(answer.texts[0]).toMatch(/^Voice messages are off/)
    expect(mock.callsOf('getFile')).toEqual([])
    expect(mock.callsOf('download')).toEqual([])
  })

  it('a recogniser that fails is reported and the audio is still removed', async () => {
    await start({
      voice: { stt: 'whisper-local', whisperCommand: [NODE, '-e', 'process.exit(3)', '{file}'] },
    })
    const answer = await says({ voice: '/nodes' }, 1)
    expect(answer.texts[0]).toMatch(/^I could not understand that voice message/)
    expect(existsSync(voiceDir()) ? readdirSync(voiceDir()) : []).toEqual([])
  })

  it('a voice note that cannot be downloaded is reported, and later messages still arrive', async () => {
    await start()
    const before = sent().length
    mock.pushMessage({ chatId: OPERATOR, userId: OPERATOR, voice: Buffer.from('/nodes') })
    mock.files.clear()
    await waitFor(() => sent().length > before, 'the notice', 10_000)
    expect(sent()[before]).toMatch(/^I could not understand that voice message/)
    expect(mock.callsOf('getFile')).toHaveLength(5)
    const answer = await says({ text: '/nodes' }, 1)
    expect(answer.texts[0]).toMatch(/No nodes|node/i)
  }, 15_000)

  it('a plain-text transcript that happens to be JSON, such as a number, is kept', async () => {
    const whisper = (print: string) =>
      new Voice(
        {
          whisperCommand: [NODE, '-e', `process.stdout.write(${JSON.stringify(print)})`, '{file}'],
        } as never,
        { get: async () => undefined } as never,
        () => ({ stt: 'whisper-local', tts: 'none', confirmBelow: 0.6 }),
      ).transcribe(Buffer.from('audio'), 'ogg')
    expect(await whisper(' 42\n')).toEqual({ text: '42', unsure: [{ word: '42', probability: 0 }] })
    expect((await whisper('null')).text).toBe('null')
    expect((await whisper('{"text":"yes","words":"none"}')).text).toBe('yes')
  })
})

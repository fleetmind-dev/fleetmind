import { createLogger } from '@fleetmind/core'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ButtonPress, IncomingMessage, SurfaceHandlers } from '../src/chat.js'
import { TelegramSurface } from '../src/telegram.js'
import { sleep, waitFor } from './harness.js'
import { TelegramMock } from './telegram-mock.js'

const TOKEN = '123456:TEST-TOKEN'
const CHAT = 1001
const GROUP = -1001
const USER = 42

let mock: TelegramMock
let logs: string[]
let surfaces: TelegramSurface[]

const surface = (pollSeconds = 1): TelegramSurface => {
  const created = new TelegramSurface({
    token: TOKEN,
    apiRoot: mock.url,
    pollSeconds,
    log: createLogger({ level: 'debug', write: (line) => logs.push(line) }),
  })
  surfaces.push(created)
  return created
}

/** Handlers that record what arrives; `onMessage`/`onButton` can be swapped per test. */
const recorder = () => {
  const messages: IncomingMessage[] = []
  const presses: ButtonPress[] = []
  const handlers: SurfaceHandlers = {
    onMessage: async (message) => {
      messages.push(message)
    },
    onButton: async (press) => {
      presses.push(press)
      return 'ok'
    },
  }
  return { messages, presses, handlers }
}

const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

beforeEach(async () => {
  mock = await TelegramMock.start()
  logs = []
  surfaces = []
})

afterEach(async () => {
  for (const item of surfaces) await item.stop()
  await mock.close()
})

describe('telegram surface: incoming', () => {
  it('delivers a text message with its fields', async () => {
    const { messages, handlers } = recorder()
    await surface().receive(handlers)
    mock.pushMessage({ chatId: CHAT, userId: USER, text: 'hello', messageId: 7 })
    await waitFor(() => messages.length === 1, 'the message')
    expect(messages[0]).toEqual({
      chatRef: '1001',
      userId: '42',
      messageId: '7',
      text: 'hello',
      replyTo: undefined,
      topicRef: undefined,
      shared: false,
    })
  })

  it('carries reply and topic, and ignores non-text, bot, edited and anonymous messages', async () => {
    const { messages, handlers } = recorder()
    await surface().receive(handlers)
    mock.pushMessage({ chatId: CHAT, userId: USER })
    mock.pushMessage({ chatId: CHAT, userId: 99, text: 'beep', isBot: true })
    mock.pushMessage({ chatId: CHAT, userId: USER, text: 'changed', edited: true })
    mock.pushMessage({ chatId: GROUP, userId: USER, text: 'anon', noFrom: true })
    mock.pushMessage({ chatId: GROUP, userId: USER, text: 'in topic', replyTo: 3, topicId: 77 })
    await waitFor(() => messages.length === 1 && mock.pending.length === 0, 'the topic message')
    expect(messages[0]).toMatchObject({
      chatRef: '-1001',
      text: 'in topic',
      replyTo: '3',
      topicRef: '77',
      shared: true,
    })
  })

  it('confirms an update only after onMessage resolved', async () => {
    const gate = deferred()
    const messages: IncomingMessage[] = []
    await surface().receive({
      ...recorder().handlers,
      onMessage: async (message) => {
        messages.push(message)
        await gate.promise
      },
    })
    const id = mock.pushMessage({ chatId: CHAT, userId: USER, text: 'keep me' })
    await waitFor(() => messages.length === 1, 'the message')
    await sleep(100)
    expect(mock.pending.map((update) => update.update_id)).toEqual([id])
    gate.resolve()
    await waitFor(() => mock.pending.length === 0, 'the confirmation')
    expect(messages).toHaveLength(1)
  })

  it('delivers again after a stop while the handler was pending', async () => {
    const first: IncomingMessage[] = []
    const one = surface()
    await one.receive({
      ...recorder().handlers,
      onMessage: async (message) => {
        first.push(message)
        await new Promise(() => {})
      },
    })
    mock.pushMessage({ chatId: CHAT, userId: USER, text: 'survive', messageId: 11 })
    await waitFor(() => first.length === 1, 'the first delivery')
    await one.stop()
    expect(mock.pending).toHaveLength(1)

    const { messages, handlers } = recorder()
    await surface().receive(handlers)
    await waitFor(() => messages.length === 1, 'the redelivery')
    expect(messages[0]?.messageId).toBe('11')
    await waitFor(() => mock.pending.length === 0, 'the confirmation')
  })

  it('does not lose an update whose handler throws', async () => {
    const seen: string[] = []
    await surface().receive({
      ...recorder().handlers,
      onMessage: async (message) => {
        seen.push(message.messageId)
        if (seen.length === 1) throw new Error('store unavailable')
      },
    })
    mock.pushMessage({ chatId: CHAT, userId: USER, text: 'retry me', messageId: 12 })
    await waitFor(() => seen.length === 2 && mock.pending.length === 0, 'the redelivery')
    expect(seen).toEqual(['12', '12'])
    expect(logs.join('\n')).toContain('will be redelivered')
  })

  it('skips an update that keeps failing, so later messages still arrive', async () => {
    const seen: IncomingMessage[] = []
    await surface().receive({
      ...recorder().handlers,
      onMessage: async (message) => {
        seen.push(message)
        if (message.messageId === '13') throw new Error('cannot be handled')
      },
    })
    mock.pushMessage({ chatId: CHAT, userId: USER, voice: Buffer.from('ogg'), messageId: 13 })
    mock.pushMessage({ chatId: CHAT, userId: USER, text: 'next', messageId: 14 })
    await waitFor(() => seen.some((m) => m.messageId === '14'), 'the message behind it', 8000)
    const tries = seen.filter((m) => m.messageId === '13')
    expect(tries).toHaveLength(5)
    // The handler is told which delivery is the last, so it can tell the operator.
    expect(tries.map((m) => m.lastTry)).toEqual([false, false, false, false, true])
    expect(logs.join('\n')).toContain('kept failing')
  }, 10_000)

  it('retries getUpdates after API errors, without logging the token', async () => {
    mock.failNext('getUpdates', 2)
    const { messages, handlers } = recorder()
    await surface().receive(handlers)
    mock.pushMessage({ chatId: CHAT, userId: USER, text: 'still here' })
    await waitFor(() => messages.length === 1, 'the message after the failures')
    expect(logs.filter((line) => line.includes('getUpdates failed'))).toHaveLength(2)
    expect(logs.join('\n')).not.toContain(TOKEN)
  })
})

describe('telegram surface: buttons', () => {
  it('answers a press with the returned text', async () => {
    const { presses, handlers } = recorder()
    await surface().receive(handlers)
    mock.pushCallback({ chatId: CHAT, userId: USER, data: 'ap:abc:y' })
    await waitFor(() => mock.callsOf('answerCallbackQuery').length === 1, 'the answer')
    expect(presses).toEqual([{ chatRef: '1001', userId: '42', data: 'ap:abc:y' }])
    expect(mock.callsOf('answerCallbackQuery')[0]?.params).toMatchObject({ text: 'ok' })
  })

  it('runs a press once even when its answer is refused, and cuts the answer to 200', async () => {
    const { presses, handlers } = recorder()
    await surface().receive({
      ...handlers,
      onButton: async (press) => {
        presses.push(press)
        return 'x'.repeat(300)
      },
    })
    mock.refuseNext('answerCallbackQuery', 400, 'Bad Request: query is too old')
    mock.pushCallback({ chatId: CHAT, userId: USER, data: 'cd:old:y' })
    mock.pushCallback({ chatId: CHAT, userId: USER, data: 'cd:new:y' })
    await waitFor(() => mock.callsOf('answerCallbackQuery').length === 2, 'both answers')
    await waitFor(() => mock.pending.length === 0, 'both presses confirmed')
    expect(presses.map((press) => press.data)).toEqual(['cd:old:y', 'cd:new:y'])
    expect(String(mock.callsOf('answerCallbackQuery')[1]?.params.text)).toHaveLength(200)
  })

  it('makes no call at all when onButton returns undefined', async () => {
    await surface().receive({
      ...recorder().handlers,
      onButton: async (press) => (press.userId === String(USER) ? 'ok' : undefined),
    })
    mock.pushCallback({ chatId: CHAT, userId: 666, data: 'ap:abc:y' })
    mock.pushCallback({ chatId: CHAT, userId: USER, data: 'ap:abc:n' })
    await waitFor(() => mock.pending.length === 0, 'both presses confirmed')
    const answers = mock.callsOf('answerCallbackQuery')
    expect(answers).toHaveLength(1)
    expect(answers[0]?.params.callback_query_id).toBe('cb-2')
  })
})

describe('telegram surface: outgoing', () => {
  it('maps reply, topic and buttons to API parameters', async () => {
    const sent = await surface().send({
      chatRef: '-1001',
      text: 'done',
      dedupeId: 'd1',
      replyTo: '5',
      topicRef: '77',
      buttons: [{ label: 'Open', data: 'open:1' }],
    })
    const [call] = mock.callsOf('sendMessage')
    expect(call?.params).toEqual({
      chat_id: '-1001',
      text: 'done',
      reply_parameters: { message_id: 5, allow_sending_without_reply: true },
      message_thread_id: 77,
      reply_markup: { inline_keyboard: [[{ text: 'Open', callback_data: 'open:1' }]] },
    })
    expect(sent.messageId).toBe(
      String((call?.result as { message_id?: number } | undefined)?.message_id),
    )
  })

  it('splits long text on line boundaries, buttons on the last part', async () => {
    const text = Array.from(
      { length: 90 },
      (_, i) => `${String(i).padStart(2, '0')}${'x'.repeat(97)}`,
    )
      .join('\n')
      .concat('\n')
    expect(text).toHaveLength(9000)
    const sent = await surface().send({
      chatRef: '1001',
      text,
      dedupeId: 'd2',
      buttons: [{ label: 'Open', data: 'open:1' }],
    })
    const calls = mock.callsOf('sendMessage')
    expect(calls.length).toBe(3)
    const parts = calls.map((call) => call.params.text as string)
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(4096)
      expect(part.endsWith('\n')).toBe(true)
    }
    expect(parts.join('')).toBe(text)
    expect(calls.map((call) => 'reply_markup' in call.params)).toEqual([false, false, true])
    const last = calls.at(-1)?.result as { message_id: number }
    expect(sent.messageId).toBe(String(last.message_id))
  })

  it('cuts a single line longer than the limit', async () => {
    await surface().send({ chatRef: '1001', text: 'y'.repeat(5000), dedupeId: 'd3' })
    const lengths = mock.callsOf('sendMessage').map((call) => (call.params.text as string).length)
    expect(lengths).toEqual([4096, 904])
  })

  it('a retry after a later part failed sends only the parts not sent yet', async () => {
    const telegram = surface()
    const message = { chatRef: '1001', text: 'z'.repeat(9000), dedupeId: 'd-parts' }
    mock.failNext('sendMessage', 1, 1)
    await expect(telegram.send(message)).rejects.toThrow()
    await telegram.send(message)
    const lengths = mock.callsOf('sendMessage').map((call) => (call.params.text as string).length)
    // Part 1, part 2 refused, then part 2 and 3 on the retry: part 1 went out once.
    expect(lengths).toEqual([4096, 4096, 4096, 808])
    // A later message with the same id starts from the first part again.
    await telegram.send(message)
    expect(mock.callsOf('sendMessage')).toHaveLength(7)
  })

  it('askApproval sends Approve and Deny buttons', async () => {
    await surface().askApproval({ chatRef: '1001', text: 'Allow?', dedupeId: 'd4' }, 'ap1')
    expect(mock.callsOf('sendMessage')[0]?.params.reply_markup).toEqual({
      inline_keyboard: [
        [
          { text: 'Approve', callback_data: 'ap:ap1:y' },
          { text: 'Deny', callback_data: 'ap:ap1:n' },
        ],
      ],
    })
  })

  it('rejects when sendMessage fails', async () => {
    mock.failNext('sendMessage', 1)
    await expect(surface().send({ chatRef: '1001', text: 'x', dedupeId: 'd5' })).rejects.toThrow()
  })

  it('marks a refusal for good, and the wait a rate limit asks for', async () => {
    const telegram = surface()
    mock.refuseNext('sendMessage', 403, 'Forbidden: bot was blocked by the user')
    await expect(
      telegram.send({ chatRef: String(CHAT), text: 'x', dedupeId: 'a' }),
    ).rejects.toMatchObject({ permanent: true })
    mock.refuseNext('sendMessage', 429, 'Too Many Requests', { retry_after: 7 })
    const limited = await telegram
      .send({ chatRef: String(CHAT), text: 'x', dedupeId: 'b' })
      .catch((error: unknown) => error)
    expect(limited).toMatchObject({ retryAfterMs: 7000 })
    expect(limited).not.toHaveProperty('permanent')
    mock.failNext('sendMessage', 1)
    const broken = await telegram
      .send({ chatRef: String(CHAT), text: 'x', dedupeId: 'c' })
      .catch((error: unknown) => error)
    expect(broken).not.toHaveProperty('permanent')
  })

  it('deletes a message', async () => {
    await surface().deleteMessage('1001', '9')
    expect(mock.callsOf('deleteMessage')[0]?.params).toEqual({ chat_id: '1001', message_id: 9 })
  })

  it('opens a topic only in a forum', async () => {
    mock.forums.add(GROUP)
    const telegram = surface()
    const long = 't'.repeat(200)
    expect(await telegram.openTopic('-1001', long)).toBe('70')
    expect(mock.callsOf('createForumTopic')[0]?.params.name).toBe('t'.repeat(128))
    expect(await telegram.openTopic('1001', 'plain chat')).toBeUndefined()
    mock.failNext('getChat', 1)
    expect(await telegram.openTopic('-1001', 'broken')).toBeUndefined()
    expect(mock.callsOf('createForumTopic')).toHaveLength(1)
  })
})

describe('telegram surface: stop', () => {
  it('stops well before the poll timeout and makes no calls afterwards', async () => {
    const telegram = surface(5)
    await telegram.receive(recorder().handlers)
    await waitFor(() => mock.callsOf('getUpdates').length >= 1, 'a long poll in flight')
    const started = Date.now()
    await telegram.stop()
    expect(Date.now() - started).toBeLessThan(1000)
    const count = mock.calls.length
    await sleep(300)
    expect(mock.calls.length).toBe(count)
  })
})

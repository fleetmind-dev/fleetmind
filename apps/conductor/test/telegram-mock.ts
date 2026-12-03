import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface MockCall {
  method: string
  params: Record<string, unknown>
  /** What the mock answered, when it answered with success. */
  result?: unknown
}

interface MockUpdate {
  update_id: number
  [kind: string]: unknown
}

/**
 * Just enough of the Telegram Bot API, served at `/bot<token>/<method>` over real HTTP, to test
 * the Telegram surface through grammY. `getUpdates` keeps Telegram's offset semantics: an
 * update is forgotten only when a later call asks for an offset past it.
 */
export class TelegramMock {
  readonly calls: MockCall[] = []
  /** Chat ids whose `getChat` says they are forums (chats with topics). */
  readonly forums = new Set<number>()
  /** When not empty, only these bot tokens are accepted; others get 401 Unauthorized. */
  readonly tokens = new Set<string>()
  /** Updates not yet confirmed by a `getUpdates` offset. */
  pending: MockUpdate[] = []
  url = ''
  private readonly failures = new Map<string, number>()
  /** Calls of a method that still succeed before its failures start. */
  private readonly passes = new Map<string, number>()
  private readonly refusals = new Map<
    string,
    { code: number; description: string; parameters?: object }
  >()
  private readonly waiters = new Set<() => void>()
  private nextUpdateId = 1
  private nextMessageId = 5000
  private nextTopicId = 70
  /** Files the bot may download with getFile, by file id. */
  readonly files = new Map<string, Buffer>()
  private readonly server = createServer((req, res) => void this.serve(req, res))

  static async start(): Promise<TelegramMock> {
    const mock = new TelegramMock()
    await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve))
    mock.url = `http://127.0.0.1:${(mock.server.address() as AddressInfo).port}`
    return mock
  }

  /** A message arrives. Leave out `text` for a non-text message. Returns the update id. */
  pushMessage(options: {
    chatId: number
    userId: number
    text?: string
    messageId?: number
    replyTo?: number
    topicId?: number
    isBot?: boolean
    edited?: boolean
    noFrom?: boolean
    /** A voice note whose bytes the bot can download. */
    voice?: Buffer
  }): number {
    let voice: Record<string, unknown> | undefined
    if (options.voice) {
      const fileId = `file-${this.files.size + 1}`
      this.files.set(fileId, options.voice)
      voice = {
        voice: { file_id: fileId, file_unique_id: fileId, duration: 3, mime_type: 'audio/ogg' },
      }
    }
    const message = {
      message_id: options.messageId ?? this.nextMessageId++,
      date: Math.floor(Date.now() / 1000),
      chat: { id: options.chatId, type: options.chatId < 0 ? 'supergroup' : 'private' },
      ...(options.noFrom
        ? {}
        : { from: { id: options.userId, is_bot: options.isBot ?? false, first_name: 'Test' } }),
      ...(voice ?? (options.text === undefined ? { sticker: {} } : { text: options.text })),
      ...(options.replyTo === undefined
        ? {}
        : {
            reply_to_message: {
              message_id: options.replyTo,
              date: 0,
              chat: { id: options.chatId },
            },
          }),
      ...(options.topicId === undefined
        ? {}
        : { message_thread_id: options.topicId, is_topic_message: true }),
    }
    return this.push(options.edited ? { edited_message: message } : { message })
  }

  /** A button is pressed. Returns the update id. */
  pushCallback(options: { chatId: number; userId: number; data: string }): number {
    const id = this.nextUpdateId
    return this.push({
      callback_query: {
        id: `cb-${id}`,
        from: { id: options.userId, is_bot: false, first_name: 'Test' },
        chat_instance: 'test',
        data: options.data,
        message: { message_id: 1, date: 0, chat: { id: options.chatId, type: 'private' } },
      },
    })
  }

  /** The next `count` calls of `method` answer HTTP 500, after `pass` calls that succeed. */
  failNext(method: string, count = 1, pass = 0): void {
    this.failures.set(method, (this.failures.get(method) ?? 0) + count)
    if (pass > 0) this.passes.set(method, pass)
  }

  /** The next call of `method` gets this Bot API error, for example 403 or 429. */
  refuseNext(method: string, code: number, description: string, parameters?: object): void {
    this.refusals.set(method, { code, description, parameters })
  }

  callsOf(method: string): MockCall[] {
    return this.calls.filter((call) => call.method === method)
  }

  async close(): Promise<void> {
    for (const wake of this.waiters) wake()
    this.server.closeAllConnections()
    await new Promise((resolve) => this.server.close(resolve))
  }

  private push(body: Record<string, unknown>): number {
    const update_id = this.nextUpdateId++
    this.pending.push({ update_id, ...body })
    for (const wake of this.waiters) wake()
    return update_id
  }

  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const download = /^\/file\/bot[^/]+\/voice\/(.+)\.oga$/.exec(req.url ?? '')
    if (download) {
      const file = this.files.get(download[1] as string)
      this.calls.push({ method: 'download', params: { file: download[1] } })
      res.writeHead(file ? 200 : 404)
      return void res.end(file)
    }
    const [, token = '', method = ''] = /^\/bot([^/]+)\/(\w+)$/.exec(req.url ?? '') ?? []
    const params = parseBody(await readBody(req), req.headers['content-type'])
    const call: MockCall = { method, params }
    this.calls.push(call)
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (this.tokens.size > 0 && !this.tokens.has(token)) {
      return reply(401, { ok: false, error_code: 401, description: 'Unauthorized' })
    }
    const refusal = this.refusals.get(method)
    if (refusal) {
      this.refusals.delete(method)
      return reply(refusal.code, { ok: false, error_code: refusal.code, ...refusal })
    }
    const failures = this.failures.get(method) ?? 0
    const passes = this.passes.get(method) ?? 0
    if (passes > 0) this.passes.set(method, passes - 1)
    else if (failures > 0) {
      this.failures.set(method, failures - 1)
      return reply(500, { ok: false, error_code: 500, description: 'Internal Server Error' })
    }
    const result = await this.answer(method, params, res)
    if (result === undefined) {
      return reply(404, { ok: false, error_code: 404, description: 'Not Found: method not found' })
    }
    call.result = result
    if (!res.destroyed) reply(200, { ok: true, result })
  }

  private async answer(
    method: string,
    params: Record<string, unknown>,
    res: ServerResponse,
  ): Promise<unknown> {
    const chatId = Number(params.chat_id)
    switch (method) {
      case 'getMe':
        return { id: 123456, is_bot: true, first_name: 'Test Bot', username: 'test_bot' }
      case 'getUpdates':
        return this.updates(params, res)
      case 'sendMessage':
        return {
          message_id: this.nextMessageId++,
          date: Math.floor(Date.now() / 1000),
          chat: { id: chatId, type: chatId < 0 ? 'supergroup' : 'private' },
          text: params.text,
        }
      case 'answerCallbackQuery':
      case 'deleteMessage':
      case 'deleteWebhook':
      case 'setMyCommands':
      case 'setMyDescription':
      case 'setMyShortDescription':
        return true
      case 'getFile':
        return this.files.has(String(params.file_id))
          ? { file_id: params.file_id, file_path: `voice/${params.file_id}.oga` }
          : undefined
      case 'sendVoice':
      case 'sendAudio':
        return { message_id: this.nextMessageId++, date: 0, chat: { id: chatId, type: 'private' } }
      case 'getChat':
        return this.forums.has(chatId)
          ? { id: chatId, type: 'supergroup', is_forum: true }
          : { id: chatId, type: 'private' }
      case 'createForumTopic':
        return { message_thread_id: this.nextTopicId++, name: params.name, icon_color: 0 }
      default:
        return undefined
    }
  }

  private async updates(params: Record<string, unknown>, res: ServerResponse): Promise<unknown> {
    if (params.offset !== undefined) {
      const offset = Number(params.offset)
      this.pending = this.pending.filter((update) => update.update_id >= offset)
    }
    const timeoutMs = Number(params.timeout ?? 0) * 1000
    if (this.pending.length === 0 && timeoutMs > 0) {
      // Long poll: wait for an update, the timeout, or the client going away (an abort).
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer)
          this.waiters.delete(wake)
          res.off('close', wake)
          resolve()
        }
        const timer = setTimeout(wake, timeoutMs)
        this.waiters.add(wake)
        res.on('close', wake)
      })
    }
    const limit = Number(params.limit ?? 100)
    return this.pending.slice(0, limit)
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/** JSON or form-encoded; form values that hold JSON (objects, numbers) are decoded too. */
function parseBody(body: string, type = ''): Record<string, unknown> {
  if (!body) return {}
  if (type.includes('multipart/form-data')) {
    // Enough for a file upload: each part's name and its text.
    const params: Record<string, unknown> = {}
    for (const part of body.split(/--[^\r\n]+\r\n/)) {
      const name = /name="([^"]+)"/.exec(part)?.[1]
      if (name) params[name] = part.slice(part.indexOf('\r\n\r\n') + 4).replace(/\r\n$/, '')
    }
    return params
  }
  if (type.includes('application/json')) return JSON.parse(body) as Record<string, unknown>
  const params: Record<string, unknown> = {}
  for (const [key, value] of new URLSearchParams(body)) {
    try {
      params[key] = JSON.parse(value)
    } catch {
      params[key] = value
    }
  }
  return params
}

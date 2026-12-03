import type { Logger } from '@fleetmind/core'
import { type Api, Bot, GrammyError, InputFile } from 'grammy'
import type { Message, Update } from 'grammy/types'
import {
  approvalButtons,
  type ChatSurface,
  type OutgoingMessage,
  type SendFailure,
  type SurfaceHandlers,
} from './chat.js'
import type { Speech } from './voice.js'

/** Telegram refuses longer messages. */
const MAX_TEXT = 4096
const RETRY_BASE_MS = 500
const RETRY_MAX_MS = 30_000
/** A handler that keeps failing on one update must not hold up every later message. */
const MAX_UPDATE_TRIES = 5

// grammY types its signal parameter with the `abort-controller` polyfill; Node's own signal works
// at runtime (node-fetch only reads `aborted` and listens for `abort`).
type ApiSignal = Parameters<Api['getUpdates']>[1]
const apiSignal = (signal: AbortSignal) => signal as unknown as ApiSignal

export interface TelegramOptions {
  token: string
  /** Where the Bot API lives. Tests point this at a local mock. */
  apiRoot?: string
  /** Long-poll timeout for `getUpdates`, in seconds. */
  pollSeconds?: number
  log: Logger
}

/**
 * Telegram as a chat surface (PLAN 5.1), over the Bot API's long polling.
 *
 * grammY's `bot.start()` confirms a batch of updates as soon as it fetched them, before our
 * handlers finish. PLAN 5.0 needs the opposite: Telegram may only forget a message once
 * `onMessage` resolved (the message is stored). So this runs its own poll loop and moves the
 * `getUpdates` offset past an update only after its handler resolved.
 */
export class TelegramSurface implements ChatSurface {
  readonly name = 'telegram'
  private readonly bot: Bot
  private readonly log: Logger
  private readonly pollSeconds: number
  private abort = new AbortController()
  private loop?: Promise<void>
  /** The next update id to ask for: everything below it is handled. */
  private offset = 0
  /** The offset Telegram has been told about with the last `getUpdates`. */
  private confirmed = 0
  /** The update whose handler failed last, and how many times in a row. */
  private stuck = { id: -1, tries: 0 }
  /**
   * Parts of a long message already sent, by dedupe id, so the outbox's retry after a later
   * part failed does not send the first ones twice.
   * shortcut: kept in memory, so a crash mid-message still repeats them; persist per part if that matters.
   */
  private readonly partsSent = new Map<string, number>()

  /** Where files are downloaded from; the token is part of the address. */
  private readonly fileRoot: string

  constructor(options: TelegramOptions) {
    this.bot = new Bot(options.token, { client: { apiRoot: options.apiRoot } })
    this.fileRoot = `${options.apiRoot ?? 'https://api.telegram.org'}/file/bot${options.token}`
    this.log = options.log
    this.pollSeconds = options.pollSeconds ?? 30
  }

  async receive(handlers: SurfaceHandlers): Promise<void> {
    if (this.loop) throw new Error('telegram surface is already receiving')
    this.abort = new AbortController()
    this.loop = this.poll(handlers, this.abort.signal)
  }

  async stop(): Promise<void> {
    this.abort.abort()
    await this.loop
    this.loop = undefined
    // Tell Telegram what was handled since the last poll, so it is not delivered again on the
    // next start. Bounded: a stop must not hang on an unreachable API.
    if (this.offset > this.confirmed) {
      await this.bot.api
        .getUpdates(
          { offset: this.offset, limit: 1, timeout: 0 },
          apiSignal(AbortSignal.timeout(2000)),
        )
        .catch(() => {})
    }
  }

  /** A voice or audio message's file (the Bot API lets a bot download up to 20 MB). */
  private async download(sound: { file_id: string; mime_type?: string; duration?: number }) {
    const file = await this.bot.api.getFile(sound.file_id)
    if (!file.file_path) throw new Error('telegram gave no file path')
    const response = await fetch(`${this.fileRoot}/${file.file_path}`, {
      signal: AbortSignal.timeout(60_000),
    })
    if (!response.ok) throw new Error(`telegram file download failed: HTTP ${response.status}`)
    const format = /ogg|opus/.test(sound.mime_type ?? 'audio/ogg')
      ? 'ogg'
      : (/\.(\w{2,4})$/.exec(file.file_path)?.[1] ?? 'mp3')
    return {
      data: Buffer.from(await response.arrayBuffer()),
      format,
      seconds: sound.duration,
    }
  }

  async sendSpeech(chatRef: string, speech: Speech, replyTo?: string): Promise<void> {
    const file = new InputFile(speech.audio, `reply.${speech.format}`)
    const reply = replyTo
      ? { reply_parameters: { message_id: Number(replyTo), allow_sending_without_reply: true } }
      : {}
    // Only Opus in OGG shows as a voice note; anything else goes as an audio file.
    if (speech.format === 'ogg') await this.bot.api.sendVoice(chatRef, file, reply)
    else await this.bot.api.sendAudio(chatRef, file, reply)
  }

  /** For Settings › Chat surfaces: whether polling works, and when an update last came in. */
  status: { connected: boolean; lastPollAt: number | null; lastUpdateAt: number | null } = {
    connected: false,
    lastPollAt: null,
    lastUpdateAt: null,
  }

  private async poll(handlers: SurfaceHandlers, signal: AbortSignal): Promise<void> {
    let failures = 0
    while (!signal.aborted) {
      let updates: Update[]
      try {
        const offset = this.offset
        updates = await this.bot.api.getUpdates(
          {
            offset,
            timeout: this.pollSeconds,
            allowed_updates: ['message', 'callback_query'],
          },
          apiSignal(signal),
        )
        this.confirmed = offset
        failures = 0
        this.status = {
          connected: true,
          lastPollAt: Date.now(),
          lastUpdateAt: this.status.lastUpdateAt,
        }
        if (updates.length) this.status.lastUpdateAt = Date.now()
      } catch (error) {
        if (signal.aborted) return
        failures += 1
        this.status = { ...this.status, connected: false }
        // grammY's errors name the method, never the URL, so the token stays out of the log.
        this.log.warn('telegram getUpdates failed; retrying', { err: error, failures })
        await delay(Math.min(RETRY_BASE_MS * 2 ** (failures - 1), RETRY_MAX_MS), signal)
        continue
      }
      for (const update of updates) {
        if (signal.aborted) return
        const tried = this.stuck.id === update.update_id ? this.stuck.tries : 0
        const handled = this.handle(update, handlers, tried + 1 >= MAX_UPDATE_TRIES)
        try {
          // On stop, leave a pending handler behind: its update stays unconfirmed and comes back.
          if (!(await untilAborted(handled, signal))) return
        } catch (error) {
          this.stuck = { id: update.update_id, tries: tried + 1 }
          if (tried + 1 < MAX_UPDATE_TRIES) {
            // Not confirmed: the next poll starts at this update again.
            this.log.warn('handling a telegram update failed; it will be redelivered', {
              err: error,
              updateId: update.update_id,
            })
            await delay(RETRY_BASE_MS, signal)
            break
          }
          this.log.error('a telegram update kept failing; it is skipped', {
            err: error,
            updateId: update.update_id,
          })
        }
        this.offset = update.update_id + 1
      }
    }
  }

  private async handle(update: Update, handlers: SurfaceHandlers, lastTry: boolean): Promise<void> {
    const message = update.message
    if (message) {
      const sound = message.voice ?? message.audio
      if ((message.text === undefined && !sound) || !message.from || message.from.is_bot) return
      await handlers.onMessage({
        chatRef: String(message.chat.id),
        userId: String(message.from.id),
        messageId: String(message.message_id),
        text: message.text ?? '',
        ...(sound ? { audio: () => this.download(sound), lastTry } : {}),
        replyTo: message.reply_to_message && String(message.reply_to_message.message_id),
        topicRef: message.is_topic_message ? String(message.message_thread_id) : undefined,
        shared: message.chat.type !== 'private',
      })
      return
    }
    const query = update.callback_query
    if (query?.data === undefined) return
    const answer = await handlers.onButton({
      chatRef: String(query.message?.chat.id ?? query.from.id),
      userId: String(query.from.id),
      data: query.data,
    })
    // No answer at all for a stranger: not even the call that stops the button's spinner.
    if (answer === undefined) return
    // The press is handled: a failed answer (too old after a restart) must not run it again.
    // Telegram shows at most 200 characters there.
    await this.bot.api
      .answerCallbackQuery(query.id, { text: answer.slice(0, 200) })
      .catch((error: unknown) => this.log.warn('answering a button press failed', { err: error }))
  }

  async send(message: OutgoingMessage): Promise<{ messageId: string }> {
    try {
      return await this.sendParts(message)
    } catch (error) {
      throw refusal(error)
    }
  }

  private async sendParts(message: OutgoingMessage): Promise<{ messageId: string }> {
    const parts = splitText(message.text)
    let sent: Message.TextMessage | undefined
    for (const [index, text] of parts.entries()) {
      if (index < (this.partsSent.get(message.dedupeId) ?? 0)) continue
      const first = index === 0
      const last = index === parts.length - 1
      sent = await this.bot.api.sendMessage(message.chatRef, text, {
        ...(first && message.replyTo
          ? {
              reply_parameters: {
                message_id: Number(message.replyTo),
                allow_sending_without_reply: true,
              },
            }
          : {}),
        ...(message.topicRef ? { message_thread_id: Number(message.topicRef) } : {}),
        ...(last && message.buttons
          ? {
              reply_markup: {
                // Four to a row, so a choice of eleven still fits a phone.
                inline_keyboard: Array.from(
                  { length: Math.ceil(message.buttons.length / 4) },
                  (_, row) =>
                    message.buttons
                      ?.slice(row * 4, row * 4 + 4)
                      .map((button) => ({ text: button.label, callback_data: button.data })) ?? [],
                ),
              },
            }
          : {}),
      })
      if (!last) this.partsSent.set(message.dedupeId, index + 1)
    }
    this.partsSent.delete(message.dedupeId)
    return { messageId: String(sent?.message_id) }
  }

  askApproval(message: OutgoingMessage, approvalId: string): Promise<{ messageId: string }> {
    return this.send({ ...message, buttons: approvalButtons(approvalId) })
  }

  async deleteMessage(chatRef: string, messageId: string): Promise<void> {
    await this.bot.api.deleteMessage(chatRef, Number(messageId))
  }

  async openTopic(chatRef: string, title: string): Promise<string | undefined> {
    try {
      const chat = await this.bot.api.getChat(chatRef)
      if (!chat.is_forum) return undefined
      // Telegram caps topic names at 128 characters.
      const topic = await this.bot.api.createForumTopic(chatRef, title.slice(0, 128))
      return String(topic.message_thread_id)
    } catch (error) {
      this.log.warn('opening a telegram topic failed; the thread goes without one', { err: error })
      return undefined
    }
  }
}

/**
 * Tells the outbox how to treat a Bot API error: a 429 says how long to wait; any other 4xx
 * (a blocked bot, a chat that is gone, a bad request) will not get better by retrying.
 */
function refusal(error: unknown): unknown {
  if (!(error instanceof GrammyError)) return error
  const failure = error as GrammyError & SendFailure
  if (error.error_code === 429) failure.retryAfterMs = (error.parameters.retry_after ?? 1) * 1000
  else if (error.error_code >= 400 && error.error_code < 500) failure.permanent = true
  return failure
}

/** Cuts text into Telegram-sized parts, at a line break where there is one. */
export function splitText(text: string, max = MAX_TEXT): string[] {
  const parts: string[] = []
  let rest = text
  while (rest.length > max) {
    const newline = rest.lastIndexOf('\n', max - 1)
    let cut = newline > 0 ? newline + 1 : max
    // Never split a surrogate pair (an emoji) in two.
    const code = rest.charCodeAt(cut - 1)
    if (newline <= 0 && code >= 0xd800 && code <= 0xdbff) cut -= 1
    parts.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  parts.push(rest)
  return parts
}

/** Resolves true when `work` settles first, false when `signal` aborts first. */
function untilAborted(work: Promise<void>, signal: AbortSignal): Promise<boolean> {
  // A handler left behind by a stop may still fail later; that must not become unhandled.
  work.catch(() => {})
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(false)
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      () => resolve(true),
      (error: unknown) => reject(error),
    )
    work.finally(() => signal.removeEventListener('abort', onAbort)).catch(() => {})
    if (signal.aborted) resolve(false)
  })
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })
}

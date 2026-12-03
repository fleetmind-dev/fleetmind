import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Logger, newId, randomToken, safeEqual, sha256Hex } from '@fleetmind/core'
import { r } from './replies.js'
import type { ChatRow, OperatorRow, Store } from './store.js'
import type { Speech, Voice } from './voice.js'

/** What a stored voice message records about itself. */
interface VoiceMeta {
  format: string
  /** Not transcribed yet: its audio waits in the voice directory. */
  pending?: boolean
  /** Transcribed, and waiting for the operator to confirm unsure words. */
  confirm?: boolean
  unsure?: string[]
  error?: string
}

/** How long the question about an unsure voice message waits for its yes. */
const VOICE_CONFIRM_MS = 10 * 60_000
const YES =
  /^\s*(yes|y|yeah|yep|ok|okay|sure|go|go ahead|sim|s|isso|pode|confirmo|si|sí|claro)\s*[.!]*\s*$/i

export interface IncomingMessage {
  chatRef: string
  userId: string
  /** The surface's own id of the message: a redelivery carries the same one. */
  messageId: string
  text: string
  /** The message this one answers, when the surface says so. */
  replyTo?: string
  /** The topic (reply thread) the message was written in. */
  topicRef?: string
  /** Written by the master on the operator's behalf (PLAN 5.18), not typed by the operator. */
  via?: Via
  /**
   * A voice or audio message (PLAN 5.23): `text` is then empty until it is transcribed. Fetched
   * only for an operator's message, so a stranger's audio is never downloaded.
   */
  audio?: () => Promise<{ data: Buffer; format: string; seconds?: number }>
  /** The surface will not deliver this message again if handling it fails now. */
  lastTry?: boolean
  /** Written in a chat other people can read (a group): nobody is paired there. */
  shared?: boolean
}

/** Who acted in a chat on the operator's behalf, and the operator's message that asked. */
export interface Via {
  by: 'master'
  request?: string
}

export interface ButtonPress {
  chatRef: string
  userId: string
  data: string
}

export interface Button {
  label: string
  data: string
}

export interface OutgoingMessage {
  chatRef: string
  text: string
  /** The same id on a retry: a surface that can de-duplicate sends does so with it. */
  dedupeId: string
  replyTo?: string
  topicRef?: string
  buttons?: Button[]
  /** Spoken version of `text`, sent after it where the surface can (PLAN 5.23). */
  speech?: Speech
}

export interface SurfaceHandlers {
  /** Resolves once the message is stored. Only then may the surface confirm it upstream. */
  onMessage(message: IncomingMessage): Promise<void>
  /** Returns a short text for whoever pressed, or undefined to stay silent. */
  onButton(press: ButtonPress): Promise<string | undefined>
}

/** A chat the operator reaches the conductor through (PLAN 5.1). Telegram is the first. */
export interface ChatSurface {
  readonly name: string
  /**
   * The surface signs operators in itself (the web page's session): a message's `userId` is
   * then an operator id, not an account on the chat service.
   */
  readonly signsIn?: boolean
  receive(handlers: SurfaceHandlers): Promise<void>
  send(message: OutgoingMessage): Promise<{ messageId: string }>
  /** A question with Approve and Deny buttons that carry the one-time approval id. */
  askApproval(message: OutgoingMessage, approvalId: string): Promise<{ messageId: string }>
  /** Removes a message the operator sent, where the surface can (a pasted token). */
  deleteMessage?(chatRef: string, messageId: string): Promise<void>
  /** Sends audio after a text message, where the surface can (a voice note). */
  sendSpeech?(chatRef: string, speech: Speech, replyTo?: string): Promise<void>
  /** Opens a topic for a thread, where the chat has topics. */
  openTopic?(chatRef: string, title: string): Promise<string | undefined>
  stop(): Promise<void>
}

export const approvalButtons = (approvalId: string): Button[] => [
  { label: r('chat.approve'), data: `ap:${approvalId}:y` },
  { label: r('chat.deny'), data: `ap:${approvalId}:n` },
]

export interface ChatTiming {
  /** PLAN 5.0: the operator hears back within this many milliseconds, whatever else happens. */
  ackMs: number
  retryMs: number
}

export interface Destination {
  surface: string
  chatRef: string
  threadId?: string
  replyTo?: string
  topicRef?: string
  via?: Via
}

const PAIRING_TTL_MS = 5 * 60_000
const PAIRING_ATTEMPTS = 5
const RECEIPT = r('chat.receipt')
/** With the backoff below, about an hour of a chat service that keeps failing. */
const MAX_SEND_ATTEMPTS = 20
const MAX_RETRY_MS = 5 * 60_000

/**
 * What a surface may attach to an error from `send`: the service refused this message for good
 * (a blocked bot, a chat that is gone), or asked to wait before the next call (a rate limit).
 */
export interface SendFailure {
  permanent?: boolean
  retryAfterMs?: number
}

/**
 * Durable chat (PLAN 5.0): every incoming message is stored before the surface confirms it,
 * the operator gets a receipt within `ackMs` with or without the master, and every reply goes
 * through an outbox that survives a restart. Messages from anyone but an operator are dropped
 * without a trace.
 */
export class Chat {
  private readonly surfaces = new Map<string, ChatSurface>()
  private readonly ackTimers = new Map<string, NodeJS.Timeout>()
  private pumping = false
  private draining: Promise<void> | undefined
  /** Per surface: one chat service that is down must not hold up the others (the web chat). */
  private readonly retries = new Map<string, NodeJS.Timeout>()
  private readonly backoffUntil = new Map<string, number>()
  /** Failed sends per message. One that keeps failing must not hold up the ones behind it. */
  private readonly attempts = new Map<string, number>()
  private stopped = false
  private started = false

  /** Called for each stored incoming message, in arrival order. Must not block. */
  dispatch: (message: ChatRow, text: string, operator: OperatorRow) => void = () => {}
  /** Called for each button press by an operator or a stranger. */
  press: (
    operator: OperatorRow | undefined,
    data: string,
    surface: string,
    chatRef: string,
  ) => string | undefined | Promise<string | undefined> = () => undefined
  /**
   * For a message that must not be stored as written (a pasted credential): returns the text
   * to store instead. The message is then removed from the chat where the surface can, and
   * handled from memory only.
   */
  sensitive: (text: string) => string | undefined = () => undefined

  /**
   * Voice messages (PLAN 5.23): the speech service, the directory where audio waits until it is
   * transcribed (and nowhere else, and no longer), and the spoken-replies setting.
   */
  voice?: { service: Voice; dir: string; replies: () => 'off' | 'on-voice' | 'always' }

  constructor(
    private readonly store: Store,
    private readonly log: Logger,
    private readonly timing: ChatTiming,
  ) {}

  addSurface(surface: ChatSurface): void {
    this.surfaces.set(surface.name, surface)
  }

  surface(name: string): ChatSurface | undefined {
    return this.surfaces.get(name)
  }

  /** Starts the surfaces and picks up what a previous run left: unanswered and unsent messages. */
  async start(): Promise<void> {
    this.stopped = false
    // Audio of a message that was never stored (a crash in between) or is done goes now.
    if (this.voice && existsSync(this.voice.dir)) {
      for (const name of readdirSync(this.voice.dir)) {
        const row = this.store.chatMessage(name.split('.')[0] ?? '')
        const voice = row && (JSON.parse(row.meta_json) as { voice?: VoiceMeta }).voice
        if (!voice?.pending) rmSync(join(this.voice.dir, name), { force: true })
      }
    }
    for (const row of this.store.chatQueue('in', ['received'])) {
      const operator = this.store.operators().find((item) => item.id === row.operator_id)
      if (!operator) continue
      if (row.acked_at === null) this.armAck(row.id, row.received_at)
      const voice = (JSON.parse(row.meta_json) as { voice?: VoiceMeta }).voice
      if (voice?.confirm) continue
      if (voice?.pending) {
        // Stopped before it was transcribed: the audio is still here, unless it was lost.
        if (this.voice && existsSync(this.voiceFile(row.id, voice.format))) {
          void this.hear(row.id, operator)
        } else this.reply(row, r('chat.voiceFailed', { reason: 'the audio was lost' }), 'triaged')
        continue
      }
      this.dispatch(row, this.store.text(row.body_ref) ?? '', operator)
    }
    for (const surface of this.surfaces.values()) await this.listen(surface)
    this.started = true
    void this.pump()
  }

  private listen(surface: ChatSurface): Promise<void> {
    return surface.receive({
      onMessage: (message) => this.onMessage(surface, message),
      onButton: async (press) =>
        this.press(
          this.pairedOperator(surface.name, press.userId, press.chatRef),
          press.data,
          surface.name,
          press.chatRef,
        ),
    })
  }

  /** A surface connected while running (Settings › Connections): replaces one of its name. */
  async replaceSurface(surface: ChatSurface): Promise<void> {
    const current = this.surfaces.get(surface.name)
    // The new one first: a send while the old one stops must find a surface, or it fails.
    this.addSurface(surface)
    await current?.stop().catch(() => {})
    if (this.started && !this.stopped) await this.listen(surface)
  }

  async removeSurface(name: string): Promise<void> {
    const current = this.surfaces.get(name)
    this.surfaces.delete(name)
    await current?.stop().catch(() => {})
  }

  async stop(): Promise<void> {
    this.stopped = true
    for (const timer of this.retries.values()) clearTimeout(timer)
    for (const timer of this.ackTimers.values()) clearTimeout(timer)
    for (const surface of this.surfaces.values()) await surface.stop().catch(() => {})
    // A send in flight finishes and records its state before the store closes.
    await this.draining?.catch(() => {})
  }

  /** The operator only in the chat they paired (PLAN 5.16): elsewhere, such as a group, nobody. */
  private pairedOperator(surface: string, userId: string, chatRef: string) {
    const operator = this.store.operator(surface, userId)
    return operator?.chat_ref === chatRef ? operator : undefined
  }

  // --- intake -----------------------------------------------------------------------------------

  private async onMessage(surface: ChatSurface, message: IncomingMessage): Promise<void> {
    const operator = surface.signsIn
      ? this.store.operators().find((row) => row.id === message.userId)
      : this.pairedOperator(surface.name, message.userId, message.chatRef)
    if (!operator) {
      // Not on the allowlist: no reply, no row, no effect. Only a pairing code is looked at,
      // and only on a chat service: a surface with its own sign-in pairs nobody.
      if (!surface.signsIn) this.tryPairing(surface, message)
      return
    }
    if (message.audio) return this.onVoice(surface, message, operator)
    const stored = this.sensitive(message.text)
    if (stored !== undefined) {
      await surface.deleteMessage?.(message.chatRef, message.messageId).catch(() => {})
    }
    const id = newId('msg')
    const fresh = this.store.addChatMessage({
      id,
      surface: surface.name,
      chatRef: message.chatRef,
      surfaceMsgId: message.messageId,
      direction: 'in',
      operatorId: operator.id,
      body: stored ?? message.text,
      dedupeId: `in:${surface.name}:${message.chatRef}:${message.messageId}`,
      meta: { replyTo: message.replyTo, topicRef: message.topicRef, via: message.via },
    })
    // The surface delivered it before (a crash between storing and confirming): once is enough.
    if (!fresh) return
    const row = this.store.chatMessage(id) as ChatRow
    this.armAck(id, row.received_at)
    if (this.confirmed(row, message.text, operator)) return
    this.dispatch(row, message.text, operator)
  }

  // --- voice (PLAN 5.23) ------------------------------------------------------------------------

  private voiceFile(id: string, format: string): string {
    return join(this.voice?.dir ?? '', `${id}.${format.replace(/[^a-z0-9]/gi, '')}`)
  }

  /** Stores a voice message (its audio kept until it is transcribed), then transcribes it. */
  private async onVoice(
    surface: ChatSurface,
    message: IncomingMessage,
    operator: OperatorRow,
  ): Promise<void> {
    const id = newId('msg')
    const voice = this.voice
    const hearable = voice?.service.canTranscribe === true
    const meta = { replyTo: message.replyTo, topicRef: message.topicRef }
    // A failed download throws: the surface does not confirm, and the message comes again.
    // On its last delivery the message is stored anyway and the operator told why.
    let audio: { data?: Buffer; format: string } = { format: 'none' }
    let lost: string | undefined
    if (hearable) {
      try {
        audio = await (message.audio as NonNullable<IncomingMessage['audio']>)()
      } catch (error) {
        if (!message.lastTry) throw error
        lost = (error as Error).message
      }
    }
    const kept = hearable && lost === undefined
    if (kept) {
      mkdirSync(voice.dir, { recursive: true, mode: 0o700 })
      writeFileSync(this.voiceFile(id, audio.format), (audio as { data: Buffer }).data, {
        mode: 0o600,
      })
    }
    const fresh = this.store.addChatMessage({
      id,
      surface: surface.name,
      chatRef: message.chatRef,
      surfaceMsgId: message.messageId,
      direction: 'in',
      operatorId: operator.id,
      body: '',
      dedupeId: `in:${surface.name}:${message.chatRef}:${message.messageId}`,
      meta: { ...meta, voice: { format: audio.format, pending: kept } satisfies VoiceMeta },
    })
    if (!fresh) {
      if (kept) rmSync(this.voiceFile(id, audio.format), { force: true })
      return
    }
    const row = this.store.chatMessage(id) as ChatRow
    if (lost !== undefined) {
      this.reply(row, r('chat.voiceFailed', { reason: lost }), 'triaged')
      return
    }
    if (!hearable) {
      this.reply(row, r('chat.voiceOff'), 'triaged')
      return
    }
    this.armAck(id, row.received_at)
    void this.hear(id, operator)
  }

  /**
   * Transcribes a stored voice message and handles it as text. The audio is deleted whatever
   * happens. With unsure words that may change the meaning, it asks first.
   */
  private async hear(id: string, operator: OperatorRow): Promise<void> {
    const row = this.store.chatMessage(id)
    const service = this.voice?.service
    if (!row || !service) return
    const meta = JSON.parse(row.meta_json) as { voice: VoiceMeta }
    const file = this.voiceFile(id, meta.voice.format)
    let heard: Awaited<ReturnType<Voice['transcribe']>>
    try {
      heard = await service.transcribe(readFileSync(file), meta.voice.format)
      if (!heard.text) throw new Error('nothing was heard')
    } catch (error) {
      const reason = (error as Error).message.slice(0, 200)
      this.log.warn('a voice message could not be transcribed', { message: id, reason })
      this.store.setChatBody(id, '', {
        ...meta,
        voice: { ...meta.voice, pending: false, error: reason },
      })
      this.reply(row, r('chat.voiceFailed', { reason }), 'triaged')
      return
    } finally {
      rmSync(file, { force: true })
    }
    const unsure = heard.unsure.map((item) => item.word)
    const voice: VoiceMeta = { format: meta.voice.format, unsure, confirm: unsure.length > 0 }
    // A dictated command that carries a credential is stored and echoed without it, as typed.
    const shown = this.sensitive(heard.text) ?? heard.text
    this.store.setChatBody(id, shown, { ...meta, voice })
    const updated = this.store.chatMessage(id) as ChatRow
    const to = this.destination(updated)
    this.say(to, r('chat.heard', { text: shown }), `heard:${id}`)
    // Only the masked text is kept, so a yes would run the command with "[removed]" as the
    // credential: an unsure dictated credential is dropped instead of asked about.
    if (unsure.length > 0 && shown !== heard.text) {
      this.store.setChatBody(id, shown, { ...meta, voice: { ...voice, confirm: false } })
      this.reply(
        updated,
        r('chat.voiceFailed', { reason: 'unsure words in a credential' }),
        'triaged',
      )
      return
    }
    if (unsure.length > 0) {
      const key = `voice.confirm:${row.surface}:${row.chat_ref}`
      // A newer question replaces an unanswered one, which is dropped rather than left waiting.
      const earlier = this.store.kvGet(key)
      const stale = earlier ? this.store.chatMessage(earlier) : undefined
      if (stale?.state === 'received') this.reply(stale, '', 'triaged')
      this.store.kvSet(key, id)
      const words = unsure.map((word) => `“${word}”`).join(', ')
      this.say(to, r('chat.voiceConfirm', { words }), `vconfirm:${id}`)
      return
    }
    this.dispatch(updated, heard.text, operator)
  }

  /**
   * A message that answers the question about an unsure transcript: a yes sends the voice
   * message on and is itself done; anything else drops the voice message and goes on as usual.
   */
  private confirmed(row: ChatRow, text: string, operator: OperatorRow): boolean {
    const key = `voice.confirm:${row.surface}:${row.chat_ref}`
    const waiting = this.store.kvGet(key)
    if (!waiting) return false
    this.store.kvDelete(key)
    const voice = this.store.chatMessage(waiting)
    if (voice?.state !== 'received') return false
    // A yes long after the question is not an answer to it: the voice message is dropped.
    if (voice.received_at + VOICE_CONFIRM_MS <= this.store.now()) {
      this.reply(voice, '', 'triaged')
      return false
    }
    const meta = JSON.parse(voice.meta_json) as { voice: VoiceMeta }
    this.store.setChatBody(voice.id, this.store.text(voice.body_ref) ?? '', {
      ...meta,
      voice: { ...meta.voice, confirm: false },
    })
    if (!YES.test(text)) {
      this.reply(voice, '', 'triaged')
      return false
    }
    this.reply(row, '', 'triaged')
    this.dispatch(voice, this.store.text(voice.body_ref) ?? '', operator)
    return true
  }

  private armAck(id: string, receivedAt: number): void {
    const wait = Math.max(0, receivedAt + this.timing.ackMs - this.store.now())
    const timer = setTimeout(() => {
      this.ackTimers.delete(id)
      const row = this.store.chatMessage(id)
      // Nothing answered in time: say so. This needs no master, node or provider.
      if (!row || row.acked_at !== null) return
      this.store.setChat(id, { acked_at: this.store.now() })
      this.say(this.destination(row), RECEIPT, `ack:${id}`)
    }, wait)
    timer.unref()
    this.ackTimers.set(id, timer)
  }

  /**
   * Whether a reply is also spoken (`surfaces.telegram.voiceReplies`): every reply with
   * `always`; with `on-voice`, the answer to a voice message. Receipts and notices stay text.
   */
  private spoken(row: ChatRow): boolean {
    const mode = this.voice?.service.canSpeak ? this.voice.replies() : 'off'
    if (mode === 'off' || row.dedupe_id.startsWith('ack:')) return false
    if (mode === 'always') return true
    const answered = /^reply:(.+)$/.exec(row.dedupe_id)?.[1]
    const incoming = answered && this.store.chatMessage(answered)
    return Boolean(incoming && (JSON.parse(incoming.meta_json) as { voice?: object }).voice)
  }

  /** Where an answer to this message goes. */
  destination(row: ChatRow): Destination {
    const meta = JSON.parse(row.meta_json) as { topicRef?: string }
    return {
      surface: row.surface,
      chatRef: row.chat_ref,
      replyTo: row.surface_msg_id ?? undefined,
      topicRef: meta.topicRef,
    }
  }

  /**
   * Answers an incoming message and moves it to its final state, in one transaction: after a
   * crash the message is either still to be handled or handled with its one reply queued.
   */
  reply(message: ChatRow, text: string, state: 'triaged' | 'routed', threadId?: string): void {
    this.store.tx(() => {
      this.store.setChat(message.id, {
        state,
        acked_at: message.acked_at ?? this.store.now(),
        ...(threadId ? { thread_id: threadId } : {}),
      })
      if (text) this.say({ ...this.destination(message), threadId }, text, `reply:${message.id}`)
    })
    clearTimeout(this.ackTimers.get(message.id))
    this.ackTimers.delete(message.id)
  }

  // --- outbox -----------------------------------------------------------------------------------

  /**
   * Queues a message. A second call with the same `dedupeId` queues nothing. With `holdUntil`
   * it stays in the outbox until that time (quiet hours).
   */
  say(
    to: Destination,
    text: string,
    dedupeId: string,
    approvalId?: string,
    holdUntil?: number,
    extra: { card?: string; buttons?: Button[] } = {},
  ): void {
    this.store.addChatMessage({
      id: newId('msg'),
      surface: to.surface,
      chatRef: to.chatRef,
      direction: 'out',
      threadId: to.threadId,
      body: text,
      dedupeId,
      meta: { replyTo: to.replyTo, topicRef: to.topicRef, approvalId, via: to.via, ...extra },
      holdUntil,
    })
    // After the caller's transaction, not inside it.
    setImmediate(() => void this.pump())
  }

  /** Queues a message for every operator. Returns how many there are. */
  notify(text: string, dedupeId: string, approvalId?: string, holdUntil?: number): number {
    const operators = this.store.operators()
    for (const operator of operators) {
      const to = { surface: operator.chat_surface, chatRef: operator.chat_ref }
      this.say(to, text, `${dedupeId}:${operator.id}`, approvalId, holdUntil)
    }
    return operators.length
  }

  /** Sends what is queued and due, oldest first. A failure is retried; nothing is skipped. */
  async pump(): Promise<void> {
    if (this.pumping || this.stopped) return
    this.pumping = true
    this.draining = this.drain().finally(() => {
      this.pumping = false
    })
    return this.draining
  }

  private async drain(): Promise<void> {
    for (;;) {
      // While a surface backs off, a new message or the sweep must not retry it early.
      const now = Date.now()
      const waiting = [...this.backoffUntil]
        .filter(([, until]) => until > now)
        .map(([name]) => name)
      const row = this.store.chatDue(waiting)
      if (!row || this.stopped) return
      const surface = this.surfaces.get(row.surface)
      if (!surface) {
        this.store.setChat(row.id, { state: 'failed' })
        continue
      }
      const meta = JSON.parse(row.meta_json) as {
        replyTo?: string
        topicRef?: string
        approvalId?: string
        buttons?: Button[]
      }
      const message: OutgoingMessage = {
        chatRef: row.chat_ref,
        text: this.store.text(row.body_ref) ?? '',
        dedupeId: row.dedupe_id,
        replyTo: meta.replyTo,
        topicRef: meta.topicRef,
        ...(meta.buttons?.length ? { buttons: meta.buttons } : {}),
      }
      if (row.state === 'pending_send' && surface.sendSpeech && this.spoken(row)) {
        message.speech = await this.voice?.service.speak(message.text).catch((error: Error) => {
          this.log.warn('a spoken reply could not be made; it goes as text', {
            reason: error.message,
          })
          return undefined
        })
      }
      // Marked before the call: a crash in the middle is seen as "may have been sent".
      this.store.setChat(row.id, { state: 'sending' })
      try {
        const sent = meta.approvalId
          ? await surface.askApproval(message, meta.approvalId)
          : await surface.send(message)
        if (message.speech) {
          // The text went out: a voice note that fails to follow is not worth a resend.
          await surface
            .sendSpeech?.(message.chatRef, message.speech, sent.messageId)
            .catch((error: Error) =>
              this.log.warn('a spoken reply was not delivered', { reason: error.message }),
            )
        }
        this.attempts.delete(row.id)
        this.store.setChat(row.id, {
          state: 'sent',
          sent_at: this.store.now(),
          surface_msg_id: sent.messageId,
        })
      } catch (error) {
        const failure = error as SendFailure
        const tries = (this.attempts.get(row.id) ?? 0) + 1
        this.attempts.set(row.id, tries)
        if (failure.permanent || tries >= MAX_SEND_ATTEMPTS) {
          // The chat service refuses this one for good, or kept failing for about an hour:
          // give up on it and go on with the rest.
          this.log.error('giving up on a chat message', { err: error, message: row.id })
          this.store.setChat(row.id, { state: 'failed' })
          this.attempts.delete(row.id)
          continue
        }
        this.log.warn('sending a chat message failed; it will be retried', { err: error })
        this.store.setChat(row.id, { state: 'pending_send' })
        // Backs off, so an outage of a few minutes does not use up the attempts.
        const wait = Math.max(
          Math.min(this.timing.retryMs * 2 ** (tries - 1), MAX_RETRY_MS),
          failure.retryAfterMs ?? 0,
        )
        this.backoffUntil.set(row.surface, Date.now() + wait)
        clearTimeout(this.retries.get(row.surface))
        const retry = setTimeout(() => {
          this.backoffUntil.delete(row.surface)
          this.retries.delete(row.surface)
          void this.pump()
        }, wait)
        retry.unref()
        this.retries.set(row.surface, retry)
      }
    }
  }

  // --- operators --------------------------------------------------------------------------------

  /** A one-time code the operator sends to the bot as `/pair <code>` within five minutes. */
  /**
   * The operator a sign-in link made on the conductor host is for. There is one operator: the
   * one paired from a chat service, or, on an install with no chat service paired yet, one
   * created here whose replies and notices go to the web chat `webChatRef()` names.
   */
  hostOperator(webChatRef: () => string): string {
    const existing = this.store.operators()[0]
    if (existing) return existing.id
    const id = newId('op')
    this.store.addOperator({ id, surface: 'web', userId: id, chatRef: webChatRef() })
    this.store.audit('cli', 'operator.added', 'web', { operator: id })
    return id
  }

  createPairingCode(): string {
    const code = randomToken(6)
    const record = { hash: sha256Hex(code), expiresAt: this.store.now() + PAIRING_TTL_MS, tries: 0 }
    this.store.kvSet('pairing', JSON.stringify(record))
    return code
  }

  private tryPairing(surface: ChatSurface, message: IncomingMessage): void {
    const [, code] = /^\/(?:pair|start)(?:@\S+)?\s+(\S+)\s*$/.exec(message.text) ?? []
    const stored = this.store.kvGet('pairing')
    // In a group every member would read the replies; the code stays good for a private chat.
    if (!code || !stored || message.shared) return
    const record = JSON.parse(stored) as { hash: string; expiresAt: number; tries: number }
    if (record.expiresAt <= this.store.now() || record.tries >= PAIRING_ATTEMPTS) return
    if (!safeEqual(sha256Hex(code), record.hash)) {
      // A wrong code gets no reply either. A few of them burn the code.
      this.store.kvSet('pairing', JSON.stringify({ ...record, tries: record.tries + 1 }))
      this.store.audit('stranger', 'operator.pair_failed', surface.name)
      return
    }
    this.store.kvSet('pairing', JSON.stringify({ ...record, expiresAt: 0 }))
    // Pairing again from another chat moves the operator there; one user is one operator.
    const known = this.store.operator(surface.name, message.userId)
    const id = known?.id ?? newId('op')
    if (known) this.store.setOperatorChat(id, message.chatRef)
    else {
      this.store.addOperator({
        id,
        surface: surface.name,
        userId: message.userId,
        chatRef: message.chatRef,
      })
    }
    this.store.audit(id, 'operator.paired', surface.name)
    this.say({ surface: surface.name, chatRef: message.chatRef }, r('chat.paired'), `paired:${id}`)
  }
}

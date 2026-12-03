import { randomBytes } from 'node:crypto'
import type { Logger, Redactor } from '@fleetmind/core'
import type { Chat } from './chat.js'
import { HttpError } from './http.js'
import type { Store } from './store.js'
import { TelegramSurface } from './telegram.js'
import type { FileVault } from './vault.js'

export const TELEGRAM_TOKEN = '_internal/telegram-token'
const CONNECTED = 'telegram.connected'
const TIMEOUT_MS = 15_000

/**
 * A bot token, alone or inside the message BotFather sends when it creates a bot. Bounded by
 * lookarounds, not `\b`: a token may end in `-`, where `\b` would cut its last character off.
 */
export const tokenIn = (text: string): string | undefined =>
  /(?<![\w-])(\d{5,16}:[\w-]{30,64})(?![\w-])/.exec(text)?.[1]

/** The bot's menu: the commands an operator reaches for most. */
export const BOT_COMMANDS = [
  { command: 'threads', description: 'What is running and what waits' },
  { command: 'tasks', description: 'Scheduled tasks and their attempts' },
  { command: 'nodes', description: 'The fleet: state, memory, load' },
  { command: 'web', description: 'A sign-in link for the web page' },
  { command: 'settings', description: 'Settings and where each value comes from' },
  { command: 'model', description: "The master's model and effort" },
  { command: 'connections', description: 'Tools and connectors' },
  { command: 'stop', description: 'Stop a thread, worker or loop' },
  { command: 'help', description: 'Every command' },
]
const DESCRIPTION =
  'Your Fleetmind conductor. Only the operator who paired this bot gets answers; everyone else is ignored.'
const SHORT_DESCRIPTION = 'Talk to the master of your Fleetmind fleet.'

export interface TelegramSetupOptions {
  store: Store
  files: FileVault
  chat: Chat
  redactor: Redactor
  log: Logger
  apiRoot: string
  pollSeconds: number
  /** True when the token comes from the environment: it cannot be changed from here. */
  fromEnv: boolean
  fetchFn?: typeof fetch
}

/**
 * Settings › Connections › Telegram (PLAN 5.22). Telegram lets a bot create managed bots only
 * when it already is a manager bot, which a new install does not have; so the operator creates
 * the bot once in BotFather (a one-tap link) and pastes the token, or forwards BotFather's
 * message. Everything after that is done here: the token is checked with `getMe`, the bot's
 * commands and description are set, polling starts, and a `/start <code>` link pairs the
 * operator's chat in one tap.
 */
export class TelegramSetup {
  constructor(private readonly o: TelegramSetupOptions) {}

  get fromEnv(): boolean {
    return this.o.fromEnv
  }

  /** Whether a bot connected from here should be started with the conductor. */
  get connected(): boolean {
    return this.o.store.kvGet(CONNECTED) !== undefined
  }

  /** What the Connect Telegram card shows before a token exists. */
  start(): { botFather: string; name: string; username: string; steps: string[] } {
    const suffix = randomBytes(3).toString('hex')
    return {
      botFather: 'https://t.me/BotFather',
      name: 'Fleetmind',
      username: `fleetmind_${suffix}_bot`,
      steps: [
        'Open BotFather and send /newbot.',
        'Give it the name and username shown here (or your own).',
        'Paste the token BotFather sends back, or forward its whole message, here.',
      ],
    }
  }

  private async call(token: string, method: string, params: Record<string, unknown> = {}) {
    // The token is in the address: the address is never logged or shown, only the method.
    const fetchFn = this.o.fetchFn ?? fetch
    let response: Response
    try {
      response = await fetchFn(`${this.o.apiRoot}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
    } catch {
      throw new HttpError(502, `Telegram did not answer ${method}; try again`)
    }
    const body = (await response.json().catch(() => ({}))) as {
      ok?: boolean
      result?: unknown
      description?: string
    }
    // A revoked or mistyped token: say how to get a good one, as the setup screen does.
    if (
      !body.ok &&
      method === 'getMe' &&
      (response.status === 401 || /unauthorized/i.test(body.description ?? ''))
    ) {
      throw new HttpError(
        400,
        'Telegram does not know this token. Copy it again from BotFather, or send /token there for a new one.',
      )
    }
    if (!body.ok) {
      const why = (body.description ?? `HTTP ${response.status}`).slice(0, 200)
      throw new HttpError(400, `Telegram refused ${method}: ${why}`)
    }
    return body.result
  }

  /**
   * Connects the bot whose token is in `text`. Returns the bot's name and the link that pairs
   * the operator's chat; the code in it works once, for five minutes.
   */
  async connect(
    text: string,
    actor: string,
    pairingCode: () => string,
  ): Promise<{ username: string; botLink: string; pairLink: string }> {
    if (this.o.fromEnv) {
      throw new HttpError(409, 'the bot token is set in the environment; change it there')
    }
    const token = tokenIn(text)
    if (!token) {
      throw new HttpError(400, 'no bot token found: paste the token BotFather sent, or its message')
    }
    this.o.redactor.add(token)
    const me = (await this.call(token, 'getMe')) as { username?: string; is_bot?: boolean }
    if (!me?.is_bot || !me.username) throw new HttpError(400, 'that token is not a bot token')
    // Polling and a webhook do not mix: a webhook left by an earlier owner of the bot goes.
    await this.call(token, 'deleteWebhook', { drop_pending_updates: false })
    await this.call(token, 'setMyCommands', { commands: BOT_COMMANDS })
    await this.call(token, 'setMyDescription', { description: DESCRIPTION })
    await this.call(token, 'setMyShortDescription', { short_description: SHORT_DESCRIPTION })

    this.o.files.set(TELEGRAM_TOKEN, token)
    this.o.store.kvSet(CONNECTED, me.username)
    this.o.store.kvSet(`${CONNECTED}At`, String(this.o.store.now()))
    await this.o.chat.replaceSurface(this.surface(token))
    this.o.store.audit(actor, 'surface.telegram_connected', 'telegram', { bot: me.username })
    const code = pairingCode()
    return {
      username: me.username,
      botLink: `https://t.me/${me.username}`,
      pairLink: `https://t.me/${me.username}?start=${code}`,
    }
  }

  /** Stops the bot and forgets its token; paired chats stay paired for a later bot. */
  async disconnect(actor: string): Promise<boolean> {
    if (this.o.fromEnv) {
      throw new HttpError(409, 'the bot token is set in the environment; change it there')
    }
    const had = this.o.files.delete(TELEGRAM_TOKEN)
    this.o.store.kvDelete(CONNECTED)
    this.o.store.kvDelete(`${CONNECTED}At`)
    await this.o.chat.removeSurface('telegram')
    if (had) this.o.store.audit(actor, 'surface.telegram_disconnected', 'telegram')
    return had
  }

  surface(token: string): TelegramSurface {
    return new TelegramSurface({
      token,
      apiRoot: this.o.apiRoot,
      pollSeconds: this.o.pollSeconds,
      log: this.o.log,
    })
  }
}

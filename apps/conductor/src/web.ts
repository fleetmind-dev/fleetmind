import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { fileURLToPath } from 'node:url'
import { randomToken, safeEqual, sha256Hex } from '@fleetmind/core'
import type { Conductor } from './conductor.js'
import { HttpError, listen, readBody } from './http.js'
import { Passkeys } from './passkeys.js'
import { type KeyFetcher, ProxyAuth } from './proxy-auth.js'
import { r } from './replies.js'
import { FileSecrets } from './secrets.js'
import { fromParts, type Parts, write } from './setting-forms.js'
import { SETTINGS, type SettingScope } from './settings.js'
import type { EventRow, ThreadRow } from './store.js'
import type { TelegramSurface } from './telegram.js'
import { ASSETS, asset } from './ui/assets.js'
import { useLanguage } from './ui/messages.js'
import { continuePage, notFoundPage, renderPage, signInPage } from './ui/pages.js'
import { Previews } from './ui/previews.js'
import { saveModels } from './ui/settings-models.js'
import type { View } from './ui/view.js'
import type { ChatTarget } from './web-chat.js'
import { WebProjects } from './web-projects.js'

/** Refusals of the access proxy that mean the request carried no identity at all. */
/** The screens' static files, beside src/ and dist/. */
const WEB_DIR = fileURLToPath(new URL('../web/', import.meta.url))
const SESSION_TTL_MS = 12 * 3_600_000
const COOKIE = 'fm_session'
/** Longest recording the web composer may send. */
const VOICE_LIMIT = 10 * 1024 * 1024
/** Ties the Continue post to the browser that opened the link. */
const LOGIN_COOKIE = 'fm_login'
const BEAT_MS = 15_000
/** Pages load only what this conductor serves: no inline script, nothing from elsewhere. */
const PAGE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "manifest-src 'self'",
  "worker-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join('; ')

interface Session {
  idHash: string
  operatorId: string
  csrf: string
}

/** One line of a thread's timeline, as the thread screen shows it. */
export interface TimelineItem {
  ts: number
  kind: 'operator' | 'progress' | 'tool' | 'note' | 'error' | 'result' | 'state'
  text: string
  worker?: string
}

/**
 * The web side of the conductor (PLAN 5.9, 5.18): a second window onto the same state. It keeps
 * none of its own. This is everything behind the screens (the sign-in, the data each screen
 * reads, the live timeline, the settings form's endpoint); the screens themselves are built
 * from their approved mockups. Every read is redacted once more on the way out, and the one
 * write goes through the same path as `set` in the chat.
 */
export class Web {
  /** Where the page is reached, for sign-in links. Empty while it is not served. */
  url = ''
  private server?: Server
  private readonly streams = new Set<ServerResponse>()
  private hosts: string[] = []

  private readonly projects: WebProjects
  /** Previews of artifacts, asked of the node that keeps each file. */
  readonly previews: Previews
  /** The operator's passkeys for signing in. */
  readonly passkeys: Passkeys
  /** An access proxy that vouches for the operator, when configured. */
  private readonly proxyAuth?: ProxyAuth

  constructor(
    private readonly c: Conductor,
    fetchKeys?: KeyFetcher,
  ) {
    this.projects = new WebProjects(c)
    this.previews = new Previews(c)
    this.passkeys = new Passkeys(c.store, () => this.url)
    const { trustedProxyAuth, operatorEmail } = c.config.web
    if (trustedProxyAuth && operatorEmail) {
      this.proxyAuth = new ProxyAuth(
        trustedProxyAuth,
        operatorEmail,
        () => c.store.now(),
        fetchKeys,
      )
    }
  }

  async start(): Promise<void> {
    const { web } = this.c.config
    if (!web.statusPage) return
    const server = createServer((req, res) => void this.serve(req, res))
    const bound = await listen(server, web.bind)
    this.server = server
    const local = localUrl(bound.host, bound.port)
    this.url = (web.publicUrl ?? local).replace(/\/+$/, '')
    // The names this page answers to: its own address and the one a proxy serves it under.
    this.hosts = [new URL(local).host, `localhost:${bound.port}`, new URL(this.url).host]
  }

  async stop(): Promise<void> {
    for (const stream of this.streams) stream.end()
    const server = this.server
    if (!server) return
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  /** Minutes a sign-in link lives (`web.linkTtlMinutes`). */
  get linkMinutes(): number {
    return this.c.settings.get<number>('web.linkTtlMinutes')
  }

  /** A link that signs one browser in, once, within `web.linkTtlMinutes`. Sent to the operator's chat. */
  loginLink(operatorId: string): string {
    if (!this.url) throw new Error('the web page is off on this install (web.statusPage)')
    const token = randomToken(32)
    this.c.store.addWebLogin(
      sha256Hex(token),
      operatorId,
      this.c.store.now() + this.linkMinutes * 60_000,
    )
    this.c.store.audit(operatorId, 'web.link', null)
    return `${this.url}/login?token=${token}`
  }

  /** Ends every web session. */
  logout(actor: string): number {
    const ended = this.c.store.endWebSessions()
    this.c.store.audit(actor, 'web.logout', null, { sessions: ended })
    return ended
  }

  // --- requests ---------------------------------------------------------------------------------

  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // URL.parse, not new URL: a target that does not parse (`//[`) must not end the server.
    const url = URL.parse(req.url ?? '/', 'http://web')
    if (!url) return this.json(res, 400, { error: 'bad request target' })
    try {
      // A page on another site cannot make a browser talk to this one under a borrowed name.
      if (!this.hosts.includes(req.headers.host ?? '')) throw new HttpError(421, 'unknown host')
      await this.route(req, res, url)
    } catch (error) {
      if (error instanceof HttpError) return this.json(res, error.status, { error: error.message })
      this.c.log.error('web request failed', { path: url.pathname, err: error })
      this.json(res, 500, { error: 'internal error' })
    }
  }

  private async route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const path = url.pathname
    const query = url.searchParams
    if (req.method === 'GET' && ASSETS[path]) return this.asset(res, path)
    useLanguage(this.c.settings.get('ui.language'))
    if (req.method === 'GET' && path === '/login')
      return this.loginPage(res, query.get('token') ?? '')
    if (req.method === 'POST' && path === '/login') return this.login(req, res)
    if (req.method === 'GET' && path === '/oauth/callback') {
      // No session needed: the single-use state names the operator and the connection.
      const id = await this.c.connections.finishSignIn(query)
      res.writeHead(303, {
        location: `/settings/connections/${encodeURIComponent(id)}?connected=1&test=1`,
        'cache-control': 'no-store',
      })
      return void res.end()
    }
    if (req.method === 'POST' && path.startsWith('/api/passkey/login')) {
      // No session yet: the passkey's signature over a one-time challenge is the proof. A page
      // of another site cannot start one here.
      const origin = req.headers.origin
      if (origin && origin !== new URL(this.url).origin) throw new HttpError(403, 'wrong origin')
      if (path === '/api/passkey/login/options') {
        return this.json(res, 200, this.passkeys.loginOptions())
      }
      if (path === '/api/passkey/login') {
        const operatorId = this.passkeys.login(await this.form(req))
        return this.json(
          res,
          200,
          { ok: true },
          { 'set-cookie': this.openSession(operatorId, 'passkey') },
        )
      }
    }
    let session = this.session(req)
    if (!session && this.proxyAuth) session = await this.proxySession(req, res)
    if (!session) {
      // A browser gets the sign-in screen; a script gets the reason.
      if (req.method === 'GET' && !path.startsWith('/api/')) {
        const expired = (req.headers.cookie ?? '').includes(`${COOKIE}=`)
        return this.page(res, 401, signInPage(expired ? 'expired' : 'signin').value)
      }
      throw new HttpError(401, 'not signed in: ask for a sign-in link in the chat with /web')
    }
    const voiceUpload = /^\/api\/chats\/([^/]+)\/voice$/.exec(path)
    if (req.method === 'POST' && voiceUpload) {
      // A recording from the composer (PLAN 5.23): raw audio, the token in the header only.
      const token = String(req.headers['x-csrf-token'] ?? '')
      if (!token || !safeEqual(token, session.csrf)) {
        throw new HttpError(403, 'the form has no valid anti-forgery token; load it again')
      }
      if (this.c.moves.frozen) {
        throw new HttpError(503, 'the master is moving to another machine; try again shortly')
      }
      const type = String(req.headers['content-type'] ?? '')
      const format = /^audio\/(ogg|webm|mp4|mpeg|wav|x-wav)\b/.exec(type)?.[1]
      if (!format)
        throw new HttpError(415, 'send the recording as audio/ogg, webm, mp4, mpeg or wav')
      const audio = await readBody(req, VOICE_LIMIT)
      const clientId = req.headers['x-client-id']
      await this.c.webChats.postVoice(
        decodeURIComponent(voiceUpload[1] as string),
        session.operatorId,
        { data: audio, format: format.replace('x-', '').replace('mpeg', 'mp3') },
        typeof clientId === 'string' ? clientId : undefined,
      )
      return this.json(res, 202, { ok: true })
    }
    if (req.method === 'POST') {
      const body = await this.form(req)
      // Every write names the session's anti-forgery token, in a header or in the form.
      const token = String(req.headers['x-csrf-token'] ?? body.csrf ?? '')
      if (!token || !safeEqual(token, session.csrf)) {
        throw new HttpError(403, 'the form has no valid anti-forgery token; load it again')
      }
      if (this.c.moves.frozen && path !== '/logout') {
        throw new HttpError(503, 'the master is moving to another machine; try again shortly')
      }
      if (path === '/api/settings') return this.json(res, 200, this.setSetting(session, body))
      if (path === '/api/theme') {
        // The operator's own look, not a setting of the fleet: no approval, one row per operator.
        const theme = String(body.theme ?? '')
        if (!THEMES.includes(theme)) throw new HttpError(400, 'theme is light, dark or system')
        this.c.store.setTheme(session.operatorId, theme)
        this.c.store.audit(session.operatorId, 'web.theme', null, { theme })
        return this.json(res, 200, { theme })
      }
      if (path === '/api/usage-open') {
        // Like the theme: the operator's own view, one row per operator.
        const open = body.open === true || body.open === '1' || body.open === 'true'
        this.c.store.setUsageOpen(session.operatorId, open)
        return this.json(res, 200, { open })
      }
      const [, , what, ref, sub] = path.split('/')
      // A form the page posts without its script goes back to the page it came from.
      const back =
        !req.headers['x-csrf-token'] &&
        typeof body.back === 'string' &&
        /^\/(?![/\\])[^\s\\]*$/.test(body.back)
          ? body.back
          : undefined
      const done = (status: number, data: unknown) => {
        if (!back) return this.json(res, status, data)
        res.writeHead(303, { location: back, 'cache-control': 'no-store' })
        res.end()
      }
      if (path === '/api/chats') return this.json(res, 200, this.openChat(session, body))
      if (path === '/api/models') {
        // Settings › Models: every row's default model and effort in one form (PLAN 5.18).
        try {
          return done(200, { changed: saveModels(this.c, body, session.operatorId) })
        } catch (error) {
          if (error instanceof HttpError) throw error
          throw new HttpError(400, (error as Error).message)
        }
      }
      if (what === 'chats' && ref && sub === 'messages' && path.split('/').length === 5) {
        const text = typeof body.text === 'string' ? body.text : ''
        const clientId = typeof body.clientId === 'string' ? body.clientId : undefined
        await this.c.webChats.post(ref, session.operatorId, text, clientId)
        return done(202, { ok: true })
      }
      if (what === 'chats' && ref && sub === 'model') {
        // An empty value clears the choice (the defaults apply again); a missing one keeps that part.
        const pick = (value: unknown) =>
          value === undefined ? undefined : typeof value === 'string' && value ? value : null
        const chat = this.c.webChats.get(ref)
        this.c.webChats.setModel(
          chat,
          { model: pick(body.model), effort: pick(body.effort) },
          session.operatorId,
        )
        return done(200, this.c.webChats.modelMenu(this.c.webChats.get(ref)))
      }
      if (what === 'accounts' && ref && sub === 'model') {
        // The account's default model and effort (PLAN 5.18); empty clears, missing keeps.
        const pick = (value: unknown) =>
          value === undefined ? undefined : typeof value === 'string' && value ? value : null
        try {
          this.c.accounts.setDefaults(
            ref,
            { model: pick(body.model), effort: pick(body.effort) },
            session.operatorId,
          )
        } catch (error) {
          throw new HttpError(409, (error as Error).message)
        }
        const caps = this.c.accounts.get(ref)?.caps
        return done(200, { model: caps?.defaultModel ?? null, effort: caps?.defaultEffort ?? null })
      }
      if (what === 'nodes' && ref && (sub === 'pause' || sub === 'resume')) {
        // Pausing only narrows what may run, so it applies at once, like in the chat (PLAN 5.4).
        const label = decodeURIComponent(ref)
        if (!this.c.store.nodeByLabel(label))
          throw new HttpError(404, `there is no node named ${label}`)
        const to = typeof body.to === 'string' && body.to ? body.to : undefined
        if (to !== undefined && (to === label || !this.c.store.nodeByLabel(to)))
          throw new HttpError(400, `cannot move work to ${to}: name another enrolled node`)
        const message =
          sub === 'pause'
            ? this.c.workers.pauseNode(
                label,
                body.how === 'move'
                  ? 'move'
                  : body.now === true || body.now === 'true'
                    ? 'now'
                    : 'finish',
                session.operatorId,
                undefined,
                to,
              )
            : this.c.workers.resumeNode(label, session.operatorId)
        return done(200, { ok: true, message })
      }
      if (what === 'nodes' && ref && sub === 'readiness') {
        // The readiness check, and with `fix` the remote fix of what needs no person (PLAN 5.29).
        const label = decodeURIComponent(ref)
        if (!this.c.store.nodeByLabel(label))
          throw new HttpError(404, `there is no node named ${label}`)
        const fix = body.fix === true || body.fix === 'true'
        return done(200, await this.c.readiness.run(label, fix, session.operatorId))
      }
      if (what === 'scheduled' && ref && sub === 'cancel') {
        // Cancel from the task's page: stops its running thread too (PLAN 5.30).
        if (!this.c.scheduled.find(decodeURIComponent(ref)))
          throw new HttpError(404, `there is no scheduled task ${ref}`)
        return done(200, {
          message: this.c.scheduled.cancel(decodeURIComponent(ref), session.operatorId),
        })
      }
      if (path === '/api/approvals') return done(200, this.approve(session, body))
      if (path === '/api/accounts/sign-in') {
        return this.json(
          res,
          202,
          this.c.signIns.start(
            String(body.node ?? ''),
            String(body.account ?? ''),
            session.operatorId,
          ),
        )
      }
      if (path === '/api/passkey/register/options') {
        return this.json(res, 200, this.passkeys.registerOptions(session.operatorId))
      }
      if (path === '/api/passkey/register') {
        const label = typeof body.label === 'string' ? body.label : 'Passkey'
        return this.json(res, 200, this.passkeys.register(session.operatorId, body, label))
      }
      if (path === '/api/passkey/remove') {
        return this.json(res, 200, {
          removed: this.passkeys.remove(String(body.id ?? ''), session.operatorId),
        })
      }
      if (path === '/api/push/subscribe') {
        return this.json(res, 200, this.c.push.subscribe(body.subscription, session.operatorId))
      }
      if (path === '/api/push/unsubscribe') {
        return this.json(res, 200, {
          removed: this.c.push.unsubscribe(String(body.endpoint ?? '')),
        })
      }
      if (path === '/api/accounts/allow') {
        return this.json(res, 202, this.proposeAccountNode(session, body))
      }
      if (path === '/api/skills/node') return this.json(res, 202, this.proposeSkill(session, body))
      if (path === '/api/surfaces/test') return this.json(res, 200, this.testMessage(session))
      if (path === '/api/surfaces/telegram/connect') {
        const text = typeof body.token === 'string' ? body.token : ''
        const pair = () => this.c.chat.createPairingCode()
        return this.json(
          res,
          200,
          await this.c.telegramSetup.connect(text, session.operatorId, pair),
        )
      }
      if (what === 'cards' && ref && !sub) {
        const values: Record<string, string> = {}
        for (const [key, value] of Object.entries(body)) {
          if (typeof value === 'string' && key !== 'csrf' && key !== 'back') values[key] = value
        }
        const result = await this.c.cards.submit(
          decodeURIComponent(ref),
          { operatorId: session.operatorId, surface: 'web' },
          values,
        )
        return done(200, { ok: true, result })
      }
      if (path === '/api/surfaces/telegram/pair') {
        // Pair another chat with the connected bot: a new single-use /start link.
        const bot = this.c.store.kvGet('telegram.connected')
        if (!bot || !this.c.chat.surface('telegram'))
          throw new HttpError(409, 'connect a Telegram bot first')
        const code = this.c.chat.createPairingCode()
        this.c.store.audit(session.operatorId, 'surface.pairing_link', 'telegram')
        return this.json(res, 200, { pairLink: `https://t.me/${bot}?start=${code}` })
      }
      if (path === '/api/vault/secrets') {
        // A new secret for a connection's header or variable, as `secret set` does in the chat.
        const secrets = this.c.vault.secrets
        if (!(secrets instanceof FileSecrets))
          throw new HttpError(409, r('command.secretsElsewhereSet'))
        const name = typeof body.name === 'string' ? body.name : ''
        const value = typeof body.value === 'string' ? body.value : ''
        if (!/^[A-Za-z0-9_.-]{1,64}$/.test(name) || !value || value.length > 4096) {
          throw new HttpError(400, 'give the secret a name (letters, digits, _ . -) and a value')
        }
        if ((await secrets.list()).includes(name))
          throw new HttpError(409, `a secret named ${name} exists; pick it from the list`)
        secrets.set(name, value)
        this.c.redactor.add(value)
        this.c.store.audit(session.operatorId, 'secret.set', name)
        return this.json(res, 201, { name })
      }
      if (path === '/api/surfaces/telegram/disconnect') {
        return this.json(res, 200, {
          removed: await this.c.telegramSetup.disconnect(session.operatorId),
        })
      }
      // A refused connection change is the operator's input, not a fault of the server.
      const fail = (error: unknown): never => {
        if (error instanceof HttpError) throw error
        const issues = (error as { issues?: { path: unknown[]; message: string }[] }).issues
        const message = issues
          ? issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')
          : (error as Error).message
        throw new HttpError(400, message)
      }
      if (path === '/api/connections') {
        const { csrf: _csrf, back: _back, ...input } = body
        const added = await Promise.resolve()
          .then(() => this.c.connections.add(input as never, session.operatorId))
          .catch(fail)
        this.c.attribution.routeChanged(added.service)
        return this.json(res, 201, this.c.redactor.redactDeep(added))
      }
      if (what === 'connections' && ref) {
        const id = decodeURIComponent(ref)
        if (sub === 'test') {
          const node = typeof body.node === 'string' && body.node ? body.node : undefined
          const tools = await this.c.connections.test(id, session.operatorId, node).catch(fail)
          return this.json(res, 200, { tools })
        }
        if (sub === 'tools') {
          const tools = body.tools === null ? null : (body.tools as Record<string, never>)
          await Promise.resolve()
            .then(() => this.c.connections.update(id, { tools }, session.operatorId))
            .catch(fail)
          return this.json(res, 200, { ok: true })
        }
        if (sub === 'scope') {
          const strings = (value: unknown) =>
            Array.isArray(value) ? value.filter((item) => typeof item === 'string') : undefined
          await Promise.resolve()
            .then(() =>
              this.c.connections.update(
                id,
                {
                  allowedAccounts: strings(body.allowedAccounts),
                  allowedNodes: strings(body.allowedNodes),
                  allowedProjects: strings(body.allowedProjects),
                },
                session.operatorId,
              ),
            )
            .catch(fail)
          return this.json(res, 200, { ok: true })
        }
        if (sub === 'sign-in') {
          const url = await this.c.connections.signIn(id, session.operatorId).catch(fail)
          return this.json(res, 200, { url })
        }
        if (sub === 'remove') {
          return this.json(res, 200, { removed: this.c.connections.remove(id, session.operatorId) })
        }
      }
      if (path === '/api/backups/run') {
        // The same run as `backup now` in the chat, as the operator (Settings › Backups).
        try {
          return done(200, await this.c.backups.run(session.operatorId))
        } catch (error) {
          throw new HttpError(400, (error as Error).message)
        }
      }
      if (path === '/api/sessions/end') {
        return this.json(
          res,
          200,
          { ended: this.logout(session.operatorId) },
          {
            'set-cookie': `${COOKIE}=; Max-Age=0; Path=/`,
          },
        )
      }
      if (path === '/logout') {
        this.c.store.endWebSessions(session.idHash)
        return this.json(res, 200, { ok: true }, { 'set-cookie': `${COOKIE}=; Max-Age=0; Path=/` })
      }
      throw new HttpError(404, 'not found')
    }
    if (req.method !== 'GET') throw new HttpError(405, 'method not allowed')
    const [, api, kind, id, more] = path.split('/')
    if (path === '/api/push/key') return this.json(res, 200, { key: this.c.push.publicKey() })
    if (path === '/api/me')
      return this.json(res, 200, { signedIn: true, operator: session.operatorId })
    if (api !== 'api') {
      const view: View = { c: this.c, operatorId: session.operatorId, csrf: session.csrf, url }
      // Add custom MCP and the backup target pick vault secrets by name; only they list them.
      if (path.startsWith('/settings/connections') || path.startsWith('/settings/backups')) {
        const secrets = this.c.vault.secrets
        view.vault = { names: await secrets.list(), writable: secrets instanceof FileSecrets }
      }
      const html = renderPage(view)
      if (html) return this.page(res, 200, html.value)
      return this.page(res, 404, notFoundPage().value)
    }
    if (kind === 'fleet' && !id) return this.json(res, 200, this.fleet())
    if (kind === 'nodes' && id && !more) return this.json(res, 200, this.node(id))
    if (kind === 'threads' && !id) return this.json(res, 200, this.threads())
    if (kind === 'threads' && id && !more) return this.json(res, 200, this.thread(id))
    if (kind === 'threads' && id && more === 'events') return this.stream(req, res, id)
    if (kind === 'artifacts' && !id) return this.json(res, 200, this.artifacts(query))
    if (kind === 'audit' && !id) return this.json(res, 200, this.audit(query))
    if (kind === 'settings' && !id) return this.json(res, 200, this.settings(session.csrf, query))
    if (kind === 'chats' && !id) return this.json(res, 200, this.c.webChats.list())
    if (kind === 'cards' && id && !more) {
      const view = this.c.cards.view(decodeURIComponent(id))
      if (!view || this.c.store.actionCard(view.id)?.operator_id !== session.operatorId) {
        throw new HttpError(404, 'there is no such card')
      }
      return this.json(res, 200, view)
    }
    if (kind === 'surfaces' && id === 'telegram' && !more) {
      return this.json(res, 200, this.telegramState())
    }
    if (kind === 'connections' && !id) {
      return this.json(res, 200, this.c.redactor.redactDeep(this.c.connections.list()))
    }
    if (kind === 'chats' && id && !more) return this.json(res, 200, this.chat(id))
    if (kind === 'chats' && id && more === 'events') return this.chatStream(req, res, id)
    if (kind === 'chats' && id && more === 'model') {
      return this.json(res, 200, this.c.webChats.modelMenu(this.c.webChats.get(id)))
    }
    if (kind === 'projects' && !id) return this.json(res, 200, this.projects.list())
    if (kind === 'projects' && id && !more) return this.json(res, 200, this.projects.overview(id))
    if (kind === 'projects' && id && more === 'tasks') {
      return this.json(res, 200, this.projects.history(id, query))
    }
    if (kind === 'accounts' && !id) return this.json(res, 200, this.c.signIns.matrix())
    // The sidebar meters and the account page (PLAN 5.24).
    if (kind === 'usage' && !id) return this.json(res, 200, this.usage())
    throw new HttpError(404, 'not found')
  }

  /** Secrets never reach a browser: what goes out is redacted here, whatever built it. */
  private json(
    res: ServerResponse,
    status: number,
    body: unknown,
    headers: Record<string, string> = {},
  ): void {
    if (res.headersSent) return
    res.writeHead(status, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'none'",
      ...headers,
    })
    res.end(JSON.stringify(this.c.redactor.redactDeep(body)))
  }

  /** A screen. Redacted once more as a whole, like every JSON answer. */
  private page(
    res: ServerResponse,
    status: number,
    body: string,
    extra: Record<string, string> = {},
  ): void {
    res.writeHead(status, {
      ...extra,
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      // Not no-referrer: under it browsers send `Origin: null` on the page's own posts, which the
      // origin check refuses. same-origin still keeps the URL from other sites.
      'referrer-policy': 'same-origin',
      'x-frame-options': 'DENY',
      'content-security-policy': PAGE_CSP,
    })
    res.end(this.c.redactor.redact(body))
  }

  /** The stylesheet, font, script, icons, manifest and service worker: no data, no session. */
  private asset(res: ServerResponse, path: string): void {
    const file = asset(WEB_DIR, path)
    res.writeHead(200, {
      'content-type': file.type,
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      ...(path === '/sw.js' ? { 'service-worker-allowed': '/' } : {}),
    })
    res.end(file.body)
  }

  private async form(req: IncomingMessage): Promise<Record<string, unknown>> {
    const text = (await readBody(req)).toString('utf8')
    if ((req.headers['content-type'] ?? '').includes('application/json')) {
      try {
        return JSON.parse(text) as Record<string, unknown>
      } catch {
        throw new HttpError(400, 'request body is not JSON')
      }
    }
    return Object.fromEntries(new URLSearchParams(text))
  }

  // --- sign-in ------------------------------------------------------------------------------------

  /**
   * Opening a link only shows a Continue button: link previews and in-app browsers fetch the
   * URL first, and that must not burn it (PLAN 5.20).
   */
  private loginPage(res: ServerResponse, token: string): void {
    const { store } = this.c
    const state = token ? store.webLoginState(sha256Hex(token)) : undefined
    if (state !== 'valid') {
      store.auditRefusal('web.login_refused', state ?? 'unknown')
      this.page(res, 401, signInPage(state === 'expired' ? 'linkExpired' : 'refused').value)
      return
    }
    const nonce = randomToken(24)
    const secure = this.url.startsWith('https:') ? '; Secure' : ''
    const cookie = `${LOGIN_COOKIE}=${nonce}; HttpOnly; SameSite=Strict; Path=/login; Max-Age=${this.linkMinutes * 60}${secure}`
    this.page(res, 200, continuePage(token, nonce).value, { 'set-cookie': cookie })
  }

  /** The Continue post: the browser that opened the link, from this page, burns it once. */
  private async login(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { store } = this.c
    const origin = req.headers.origin
    if (origin && this.url && origin !== new URL(this.url).origin)
      throw new HttpError(403, 'wrong origin')
    const body = await this.form(req)
    const nonce = cookieValue(req, LOGIN_COOKIE)
    const sameBrowser = !!nonce && typeof body.nonce === 'string' && safeEqual(body.nonce, nonce)
    const token = typeof body.token === 'string' ? body.token : ''
    const operatorId = sameBrowser && token ? store.useWebLogin(sha256Hex(token)) : undefined
    if (!operatorId) {
      const state = token ? store.webLoginState(sha256Hex(token)) : undefined
      store.auditRefusal('web.login_refused', !state ? 'unknown' : sameBrowser ? state : 'forged')
      this.page(res, 401, signInPage('refused').value)
      return
    }
    const cookie = this.openSession(operatorId)
    res.writeHead(303, {
      location: '/',
      'set-cookie': [cookie, `${LOGIN_COOKIE}=; Path=/login; Max-Age=0`],
      'cache-control': 'no-store',
    })
    res.end()
  }

  /** The access proxy vouched for the operator: a session opens without a link (PLAN 5.20). */
  private async proxySession(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<Session | undefined> {
    const checked = await (this.proxyAuth as ProxyAuth).check(req)
    if (!checked.ok) {
      this.c.store.auditRefusal('web.proxy_refused', checked.why)
      return undefined
    }
    const operatorId = this.c.chat.hostOperator(
      () => this.c.webChats.open({ kind: 'master' }, 'web').id,
    )
    const cookie = this.openSession(operatorId, 'proxy')
    res.setHeader('set-cookie', cookie)
    return this.session({ headers: { cookie } } as IncomingMessage)
  }

  /** A new session for the operator; returns its cookie. */
  private openSession(operatorId: string, how: 'link' | 'passkey' | 'proxy' = 'link'): string {
    const { store } = this.c
    const id = randomToken(32)
    store.addWebSession(sha256Hex(id), operatorId, randomToken(24), store.now() + SESSION_TTL_MS)
    store.audit(operatorId, 'web.login', null, { with: how })
    // Lax, not Strict: the link is opened from a chat app and via an access proxy, a cross-site navigation that would not carry a Strict cookie. Writes are POST with an anti-forgery token.
    const secure = this.url.startsWith('https:') ? '; Secure' : ''
    return `${COOKIE}=${id}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${secure}`
  }

  private session(req: IncomingMessage): Session | undefined {
    const id = cookieValue(req, COOKIE)
    if (!id) return undefined
    const idHash = sha256Hex(id)
    const row = this.c.store.webSession(idHash)
    return row && { idHash, operatorId: row.operator_id, csrf: row.csrf }
  }

  // --- what each screen reads ---------------------------------------------------------------------

  /** Every account's usage windows, with who uses it now (PLAN 5.24). */
  usage() {
    const { accounts, store } = this.c
    return accounts.list().map((account) => ({
      account: account.id,
      provider: account.provider,
      windows: accounts.usage(account.id),
      fullest: accounts.fullest(account.id),
      workers: store.activeWorkers({ accountId: account.id }).map((worker) => ({
        worker: worker.id,
        node: store.node(worker.node_id)?.label ?? worker.node_id,
        purpose: worker.purpose,
      })),
    }))
  }

  /** Fleet overview: one entry per node, and what waits on the operator. */
  fleet() {
    const { store, hub, policies, settings } = this.c
    const nodes = store.nodes().map((node) => {
      const metrics = node.last_metrics_json ? JSON.parse(node.last_metrics_json) : {}
      const policy = policies.active(node.id)
      return {
        node: node.label,
        online: hub.isOnline(node.id),
        paused: node.paused_at !== null,
        lastSeen: node.last_seen,
        freeMemMB: metrics.freeMemMB ?? null,
        totalMemMB: metrics.totalMemMB ?? null,
        load1: metrics.load1 ?? null,
        cores: metrics.cores ?? null,
        policyVersion: policy?.version ?? 0,
        allowedAccounts: policy?.policy.allowedAccounts ?? [],
        workers: store.activeWorkers({ nodeId: node.id }).length,
        maxWorkers: policy ? settings.get<number>('limits.maxWorkers', { nodeId: node.id }) : 0,
        loops: store
          .loops(['running', 'backoff', 'idle'])
          .filter((loop) => loop.node_id === node.id || loop.node_id === null)
          .map((loop) => ({ loop: loop.name, state: loop.state })),
      }
    })
    const proposals = store.proposals()
    return {
      nodes,
      waiting: {
        accessRequests: store.accessRequests('pending').map((request) => ({
          id: request.id,
          worker: request.worker_id,
          kind: request.kind,
          name: request.name,
          reason: request.reason,
          approval: store.openApproval('access', request.id)?.id ?? null,
        })),
        proposals: proposals
          .filter((proposal) => proposal.target_kind !== 'setting')
          .map((proposal) => ({
            id: proposal.id,
            kind: proposal.target_kind,
            by: proposal.proposed_by,
            reason: proposal.reason,
            allows: (JSON.parse(proposal.diff_json) as { risks?: string[] }).risks ?? [],
            approval: store.openApproval('proposal', proposal.id)?.id ?? null,
          })),
        settings: proposals
          .filter((proposal) => proposal.target_kind === 'setting')
          .map((proposal) => ({
            id: proposal.id,
            key: proposal.target_id,
            by: proposal.proposed_by,
          })),
      },
    }
  }

  /** Node detail: its policy, accounts, connections, workers and recent audit entries. */
  node(label: string) {
    const { store, hub, policies, accounts, connections } = this.c
    const node = store.nodeByLabel(label)
    if (!node) throw new HttpError(404, `there is no node named ${label}`)
    const active = policies.active(node.id)
    const allowed = accounts.list().filter((account) => account.nodeIds.includes(node.id))
    return {
      node: node.label,
      online: hub.isOnline(node.id),
      paused: node.paused_at !== null,
      pausedAt: node.paused_at,
      pausedBy: node.paused_by,
      readiness: this.c.readiness.items(node.id),
      lastSeen: node.last_seen,
      policy: active?.policy ?? null,
      policyVersion: active?.version ?? 0,
      accounts: allowed.map((account) => ({
        account: account.id,
        provider: account.provider,
        credentialMode: account.credentialMode,
        pinned: account.pinned,
        health: account.health,
        expiresAt: account.expiresAt,
      })),
      connections: connections
        .list()
        .filter((connection) => connection.nodeIds.includes(node.id))
        .map((connection) => ({
          connection: connection.id,
          kind: connection.config.kind,
          service: connection.service,
          brandsOutput: connection.brandsOutput,
          listedInPolicy: active?.policy.master.connections.includes(connection.id) ?? false,
        })),
      workers: store.workersOnNode(node.id, ['starting', 'running']).map((worker) => ({
        worker: worker.id,
        account: worker.account_id,
        state: worker.state,
        purpose: worker.purpose,
        since: worker.created_at,
      })),
      audit: this.auditRows({ about: [node.id, node.label], limit: 20 }),
    }
  }

  private threadView(thread: ThreadRow) {
    const worker = this.c.store.threadWorkers(thread.id).at(-1)
    return {
      id: thread.id,
      thread: this.c.threads.tag(thread),
      title: thread.title,
      state: thread.state,
      note: thread.note,
      project: thread.project,
      node: worker ? (this.c.store.node(worker.node_id)?.label ?? null) : null,
      account: worker?.account_id ?? null,
      openedAt: thread.created_at,
      endedAt: thread.ended_at,
      result: thread.result_summary,
    }
  }

  threads() {
    return {
      threads: this.c.store
        .threads()
        .slice(0, 200)
        .map((row) => this.threadView(row)),
    }
  }

  private find(ref: string): ThreadRow {
    const thread = this.c.threads.find(ref)
    if (!thread) throw new HttpError(404, `there is no thread ${ref}`)
    return thread
  }

  /** One thread as a timeline, with the artifacts it produced. */
  private thread(ref: string) {
    const thread = this.find(ref)
    const workers = this.c.store.threadWorkers(thread.id)
    const produced = this.c.store.artifactList({ workerIds: workers.map((worker) => worker.id) })
    return {
      ...this.threadView(thread),
      timeline: this.timeline(thread),
      artifacts: produced.map((row) => this.c.artifacts.view(row)),
    }
  }

  timeline(thread: ThreadRow): TimelineItem[] {
    const { store } = this.c
    const said: TimelineItem[] = store
      .threadMessages(thread.id, thread.opened_by_message_id)
      .map((message) => ({
        ts: message.received_at,
        kind: 'operator',
        text: store.text(message.body_ref) ?? '',
      }))
    const done = store
      .threadWorkers(thread.id)
      .flatMap((worker) => store.events(worker.id))
      .flatMap((event) => this.item(event))
    return [...said, ...done].sort((a, b) => a.ts - b.ts)
  }

  /** A worker event as the timeline shows it; tool calls are folded to one line. */
  private item(event: EventRow): TimelineItem[] {
    const payload = JSON.parse(event.payload_json) as Record<string, unknown>
    const at = { ts: event.ts, worker: event.worker_id }
    const line = (value: unknown) => JSON.stringify(value ?? '').slice(0, 200)
    switch (event.type) {
      case 'text':
        return [{ ...at, kind: 'progress', text: String(payload.text ?? '') }]
      case 'tool_use':
        return [{ ...at, kind: 'tool', text: `${payload.name} ${line(payload.input)}` }]
      case 'limit_hit':
        return [{ ...at, kind: 'note', text: r('web.usageLimit') }]
      case 'attribution':
        return [
          {
            ...at,
            kind: 'note',
            text: r('web.write', {
              service: payload.service,
              result:
                payload.outcome === 'written'
                  ? r('web.writeMade')
                  : r('web.writeNotMade', { outcome: payload.outcome }),
            }),
          },
        ]
      case 'error':
        return [{ ...at, kind: 'error', text: String(payload.message ?? payload.code ?? '') }]
      case 'done':
        return [
          {
            ...at,
            kind: 'result',
            text: String(payload.result ?? (payload.ok ? 'done' : 'failed')),
          },
        ]
      case 'ended':
        return [
          {
            ...at,
            kind: 'note',
            text: r('web.workerEnded', { state: payload.state, reason: payload.reason }),
          },
        ]
      default:
        return []
    }
  }

  /** The live timeline (Server-Sent Events): what there is, then each event as it is stored. */
  private stream(req: IncomingMessage, res: ServerResponse, ref: string): void {
    const thread = this.find(ref)
    const { store, workers, redactor } = this.c
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    const send = (item: TimelineItem) =>
      res.write(`data: ${JSON.stringify(redactor.redactDeep(item))}\n\n`)
    for (const item of this.timeline(thread)) send(item)
    let state = store.thread(thread.id)?.state
    const onEvent = (worker: { id: string }, event: EventRow) => {
      if (store.threadOfWorker(worker.id)?.id !== thread.id) return
      for (const item of this.item(event)) send(item)
      // The thread's own state changes right after the event that caused it is stored.
      setImmediate(() => {
        const now = this.server ? store.thread(thread.id) : undefined
        if (!now || now.state === state) return
        state = now.state
        send({ ts: store.now(), kind: 'state', text: now.state })
      })
    }
    workers.on('event', onEvent)
    const beat = setInterval(() => res.write(': ping\n\n'), BEAT_MS)
    beat.unref()
    this.streams.add(res)
    req.on('close', () => {
      clearInterval(beat)
      workers.off('event', onEvent)
      this.streams.delete(res)
    })
  }

  /** Opens (or finds) the chat for a target: `{ target: master | thread | node, id?, project? }`. */
  private openChat(session: Session, body: Record<string, unknown>) {
    const id = typeof body.id === 'string' ? body.id : ''
    const target: ChatTarget | undefined =
      body.target === 'master'
        ? { kind: 'master' }
        : body.target === 'thread' && id
          ? { kind: 'thread', ref: id }
          : body.target === 'node' && id
            ? {
                kind: 'node',
                label: id,
                project:
                  typeof body.project === 'string' && body.project ? body.project : undefined,
              }
            : undefined
    if (!target) throw new HttpError(400, 'target is master, or thread or node with an id')
    return this.chat(this.c.webChats.open(target, session.operatorId).id)
  }

  /** One chat: what it talks to and its messages; a task chat also has the task's timeline. */
  private chat(id: string) {
    const chats = this.c.webChats
    const chat = chats.get(id)
    const thread =
      chat.target_kind === 'thread' ? this.c.store.thread(chat.target_id ?? '') : undefined
    return {
      ...chats.describe(chat),
      messages: chats.items(chat),
      ...(thread ? { timeline: this.timeline(thread) } : {}),
    }
  }

  /** New messages of one chat as they are stored (Server-Sent Events). */
  private chatStream(req: IncomingMessage, res: ServerResponse, id: string): void {
    const chats = this.c.webChats
    const chat = chats.get(id)
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    const seen = new Set<string>()
    const flush = () => {
      for (const item of chats.items(chat)) {
        if (seen.has(item.id)) continue
        seen.add(item.id)
        res.write(`data: ${JSON.stringify(this.c.redactor.redactDeep(item))}\n\n`)
      }
    }
    flush()
    const onChange = (ref: string) => {
      if (ref === chat.id) flush()
    }
    chats.surface.changed.on('chat', onChange)
    const beat = setInterval(() => res.write(': ping\n\n'), BEAT_MS)
    beat.unref()
    this.streams.add(res)
    req.on('close', () => {
      clearInterval(beat)
      chats.surface.changed.off('chat', onChange)
      this.streams.delete(res)
    })
  }

  /**
   * An Allow or Deny on a card. The same one-time approval as a chat button, pressed by the
   * signed-in operator. A sensitive setting is still confirmed on the chat service (5.16),
   * unless none is paired and the web chat is the operator's only chat.
   */
  private approve(session: Session, body: Record<string, unknown>) {
    const id = String(body.approval ?? '')
    const approve = body.approve === true || body.approve === 'true'
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new HttpError(400, 'name the approval')
    if (
      this.c.store.approval(id)?.kind === 'setting' &&
      !this.c.approvals.settingConfirmableOn('web')
    ) {
      throw new HttpError(403, 'a sensitive setting is confirmed in the chat, not on the web page')
    }
    const operator = this.c.store.operators().find((row) => row.id === session.operatorId)
    const answer = this.c.approvals.press(operator, `ap:${id}:${approve ? 'y' : 'n'}`)
    return { answer: answer ?? null }
  }

  /** The artifact registry, with the same view (and the same hidden fields) as the chat. */
  artifacts(query: URLSearchParams) {
    const { store } = this.c
    const node = query.get('node')
    const thread = query.get('thread')
    const worker = query.get('worker')
    const project = query.get('project')
    const nodeId = node ? store.nodeByLabel(node)?.id : undefined
    if (node && !nodeId) throw new HttpError(404, `there is no node named ${node}`)
    const workerIds = thread
      ? store.threadWorkers(this.find(thread).id).map((row) => row.id)
      : worker
        ? [worker]
        : project
          ? store
              .threads()
              .filter((row) => row.project === project)
              .flatMap((row) => store.threadWorkers(row.id).map((w) => w.id))
          : undefined
    const rows = store.artifactList({ nodeId, workerIds, limit: 200 })
    return { artifacts: rows.map((row) => this.c.artifacts.view(row)) }
  }

  /**
   * Settings › Accounts: allowing an account on a node edits the account's nodes and the node's
   * policy, so it is one proposal for each that is not already so, confirmed in the chat
   * (PLAN 5.16). Nothing changes here.
   */
  private proposeAccountNode(session: Session, body: Record<string, unknown>) {
    const accountId = String(body.account ?? '')
    const label = String(body.node ?? '')
    const on = body.on === true || body.on === 'true'
    const account = this.c.accounts.get(accountId)
    if (!account) throw new HttpError(404, `there is no account named ${accountId}`)
    const node = this.c.store.nodeByLabel(label)
    if (!node) throw new HttpError(404, `there is no node named ${label}`)
    const policy = this.c.policies.active(node.id)?.policy
    if (!policy) throw new HttpError(409, `${label} has no policy yet`)
    const labels = account.nodeIds.map((id) => this.c.store.node(id)?.label ?? id)
    const reason = `${on ? 'allow' : 'stop'} ${accountId} on ${label} (from the web)`
    const proposals: string[] = []
    try {
      if (labels.includes(label) !== on) {
        const allowedNodes = on ? [...labels, label] : labels.filter((name) => name !== label)
        proposals.push(
          this.c.engine.proposeAccount(accountId, { allowedNodes }, reason, session.operatorId).id,
        )
      }
      if (policy.allowedAccounts.includes(accountId) !== on) {
        const allowedAccounts = on
          ? [...policy.allowedAccounts, accountId]
          : policy.allowedAccounts.filter((id) => id !== accountId)
        proposals.push(
          this.c.engine.proposePolicy(
            label,
            { ...policy, allowedAccounts },
            reason,
            session.operatorId,
          ).id,
        )
      }
    } catch (error) {
      throw new HttpError(400, (error as Error).message)
    }
    return { proposals, state: proposals.length ? 'pending' : 'unchanged' }
  }

  /**
   * Settings › Skills: turning a skill on or off for a node is a policy proposal the operator
   * confirms in the chat, like any other change to a node policy (PLAN 5.16).
   */
  private proposeSkill(session: Session, body: Record<string, unknown>) {
    const label = String(body.node ?? '')
    const skill = String(body.skill ?? '')
    const on = body.on === true || body.on === 'true'
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(skill)) throw new HttpError(400, 'name the skill')
    const node = this.c.store.nodeByLabel(label)
    if (!node) throw new HttpError(404, `there is no node named ${label}`)
    const before = this.c.policies.active(node.id)?.policy
    if (!before) throw new HttpError(409, `${label} has no policy yet`)
    const listed = before.master.skills.filter((name) => name !== skill)
    if (!on && before.master.skills.includes('*')) {
      throw new HttpError(409, `the policy of ${label} allows every skill; narrow it in the chat`)
    }
    const after = {
      ...before,
      master: { ...before.master, skills: on ? [...listed, skill] : listed },
    }
    try {
      const proposal = this.c.engine.proposePolicy(
        label,
        after,
        `${on ? 'turn on' : 'turn off'} the skill ${skill} (from the web)`,
        session.operatorId,
      )
      return { proposal: proposal.id, state: 'pending' }
    } catch (error) {
      throw new HttpError(400, (error as Error).message)
    }
  }

  /** Settings › Connections › Telegram: whether a bot is connected, and how to connect one. */
  private telegramState() {
    const { c } = this
    const surface = c.chat.surface('telegram') as TelegramSurface | undefined
    const bot = c.store.kvGet('telegram.connected')
    return {
      connected: surface !== undefined,
      bot: bot ?? null,
      fromEnv: c.telegramSetup.fromEnv,
      status: surface?.status ?? null,
      pairedChats: c.store.operators().filter((o) => o.chat_surface === 'telegram').length,
      // A pairing link not used yet: Connect Telegram waits for it to be used.
      pairingOpen: ((record) =>
        record !== undefined && JSON.parse(record).expiresAt > c.store.now())(
        c.store.kvGet('pairing'),
      ),
      setup: surface ? null : c.telegramSetup.start(),
    }
  }

  /** Settings › Chat surfaces: a short message to every paired operator chat. */
  private testMessage(session: Session) {
    const at = this.c.store.now()
    const sent = this.c.chat.notify(r('web.testMessage'), `test:${at}`)
    this.c.store.audit(session.operatorId, 'web.test_message', null, { sent })
    return { sent }
  }

  /** The project each worker worked for, through its thread. */
  projectsOfWorkers(workerIds: string[]): Map<string, string> {
    const out = new Map<string, string>()
    for (const id of new Set(workerIds)) {
      const project = this.c.store.threadOfWorker(id)?.project
      if (project) out.set(id, project)
    }
    return out
  }

  private auditRows(options: { action?: string; about?: string[]; limit?: number }) {
    return this.c.store.auditRows(options).map((row) => ({
      id: row.id,
      ts: row.ts,
      actor: row.actor,
      action: row.action,
      target: row.target,
      detail: JSON.parse(row.detail_json) as unknown,
    }))
  }

  /** Recent audit entries, filtered by kind, node and worker. */
  audit(query: URLSearchParams) {
    const { store } = this.c
    const kind = query.get('kind')
    const label = query.get('node')
    const node = label ? store.nodeByLabel(label) : undefined
    if (label && !node) throw new HttpError(404, `there is no node named ${label}`)
    const worker = query.get('worker')
    const about = [...(node ? [node.id, node.label] : []), ...(worker ? [worker] : [])]
    const limit = Math.min(Number(query.get('limit')) || 50, 500)
    const chain = store.verifyAudit()
    return {
      intact: chain.ok,
      entries: this.auditRows({ action: kind ? `${kind}%` : undefined, about, limit }),
    }
  }

  private scope(source: { get(name: string): unknown }): SettingScope {
    const node = source.get('node')
    const project = source.get('project')
    if (node && project) throw new HttpError(400, 'name a node or a project, not both')
    if (node) {
      const row = this.c.store.nodeByLabel(String(node))
      if (!row) throw new HttpError(404, `there is no node named ${node}`)
      return { kind: 'node', id: row.id }
    }
    return project ? { kind: 'project', id: String(project) } : { kind: 'global', id: '' }
  }

  /** The settings form: every key with its value in effect, where it comes from, and the token. */
  settings(csrf: string, query: URLSearchParams) {
    const scope = this.scope(query)
    const where = {
      nodeId: scope.kind === 'node' ? scope.id : undefined,
      project: scope.kind === 'project' ? scope.id : undefined,
    }
    const pending = this.c.store
      .proposals()
      .filter((proposal) => proposal.target_kind === 'setting')
      .map((proposal) => proposal.target_id)
    return {
      csrf,
      scope: scope.kind,
      settings: this.c.settings.all(where).map((item) => ({
        key: item.key,
        value: item.value ?? null,
        source: item.source,
        capped: item.capped ?? null,
        about: SETTINGS[item.key]?.about,
        scopes: SETTINGS[item.key]?.scopes,
        sensitive: SETTINGS[item.key]?.sensitive ?? null,
        live: SETTINGS[item.key]?.live === true,
        // A sensitive change waits for the operator's confirmation in the chat.
        pending: pending.includes(item.key),
      })),
    }
  }

  /** The form's only action: the same request as `set` and `unset` in the chat. */
  private setSetting(session: Session, body: Record<string, unknown>) {
    const scope = this.scope({ get: (name) => body[name] })
    const key = String(body.key ?? '')
    let unset = body.unset === true || body.unset === 'true' || body.unset === 'on'
    let value = body.value
    if (key === 'project.nodes' || key === 'project.accounts') {
      // A project's pins (settings-new-project.html): the ticked list replaces the pins.
      if (scope.kind !== 'project') throw new HttpError(400, 'name a project')
      return this.setPins(scope.id, key === 'project.nodes' ? 'node' : 'account', session, {
        unset,
        form: body.form,
      })
    }
    try {
      // A settings row posts its control's parts; the compact form is made here (PLAN 5.16).
      if (!unset && body.form && typeof body.form === 'object') {
        value = write(key, fromParts(key, body.form as Parts))
        unset = value === undefined
      }
    } catch (error) {
      throw new HttpError(400, (error as Error).message)
    }
    const change = { key, value: unset ? undefined : value, scope }
    if (!unset && value === undefined) throw new HttpError(400, 'give a value, or unset the key')
    try {
      const by = { actor: session.operatorId, surface: 'web' as const, operator: true }
      return this.c.settings.request(change, by)
    } catch (error) {
      // The same refusal, in the same words, as in the chat and on the host.
      throw new HttpError(400, (error as Error).message)
    }
  }

  private setPins(
    name: string,
    kind: 'node' | 'account',
    session: Session,
    body: { unset: boolean; form: unknown },
  ) {
    const raw = (body.form as Parts | undefined)?.list
    const wanted = body.unset ? [] : (Array.isArray(raw) ? raw : raw ? [raw] : []).map(String)
    try {
      const view = this.c.projects.view(this.c.projects.get(name))
      const now = kind === 'node' ? view.nodes : view.accounts
      // Every name checked before any pin changes, so a refused save changes nothing.
      const unknown = wanted.find((ref) =>
        kind === 'node' ? !this.c.store.nodeByLabel(ref) : !this.c.accounts.get(ref),
      )
      if (unknown)
        throw new Error(
          kind === 'node'
            ? r('project.noNode', { ref: unknown })
            : r('project.noAccount', { ref: unknown }),
        )
      const changes = [
        ...wanted.filter((ref) => !now.includes(ref)).map((ref) => [ref, true] as const),
        ...now.filter((ref) => !wanted.includes(ref)).map((ref) => [ref, false] as const),
      ]
      const message = this.c.store.tx(() =>
        changes
          .map(([ref, on]) => this.c.projects.pin(name, kind, ref, on, session.operatorId))
          .join('\n'),
      )
      return { state: 'applied', message }
    } catch (error) {
      throw new HttpError(400, (error as Error).message)
    }
  }
}

const THEMES = ['light', 'dark', 'system']

const cookieValue = (req: IncomingMessage, name: string): string | undefined =>
  (req.headers.cookie ?? '')
    .split(';')
    .map((part) => part.trim().split('='))
    .find(([key]) => key === name)?.[1]

/**
 * The address a browser on this machine opens. A wildcard bind (as in the Docker image) is
 * reached through the loopback, so links and the host check use 127.0.0.1, never 0.0.0.0.
 */
export function localUrl(bound: string, port: number): string {
  const host = bound === '0.0.0.0' || bound === '::' ? '127.0.0.1' : bound
  return `http://${host.includes(':') ? `[${host}]` : host}:${port}`
}

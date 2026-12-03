import { mkdirSync } from 'node:fs'
import type { Server } from 'node:http'
import type { Server as SocketServer } from 'node:net'
import { join } from 'node:path'
import { ClaudeCodeAdapter } from '@fleetmind/adapter-claude-code'
import type { ProviderAdapter } from '@fleetmind/adapter-sdk'
import {
  createLogger,
  generateKeyPair,
  type KeyPair,
  type Logger,
  Redactor,
  randomToken,
  recordConductorDir,
  safeEqual,
  sha256Hex,
  verifyDetached,
} from '@fleetmind/core'
import { Key, type NodeFrameOf, rotateMessage, Sig } from '@fleetmind/protocol'
import { Accounts } from './accounts.js'
import { refuseLiveAdmin, serveAdmin } from './admin.js'
import { Approvals } from './approvals.js'
import { Artifacts } from './artifacts.js'
import { Attribution } from './attribution.js'
import { Backups } from './backups.js'
import { Capabilities } from './capabilities.js'
import { Cards } from './cards.js'
import { Chat, type ChatSurface, type ChatTiming } from './chat.js'
import { Commands } from './commands.js'
import { type Config, dailyWindow } from './config.js'
import { Connections } from './connections.js'
import { Context, FileContextProvider } from './context.js'
import { PolicyEngine } from './engine.js'
import { Enrolment } from './enrolment.js'
import { FullControl } from './full-control.js'
import { createHttpServer, listen, readJson, sendJson } from './http.js'
import { defaultHubTiming, Hub, type HubTiming } from './hub.js'
import { installRoutes } from './install.js'
import { defaultLoopTiming, Loops, type LoopTiming } from './loops.js'
import { defaultMasterTiming, Master, type MasterTiming } from './master.js'
import { defaultMoveTiming, Moves, type MoveTiming } from './moves.js'
import { OAuthFlows } from './oauth.js'
import { Policies } from './policies.js'
import { Projects } from './projects.js'
import { WebPush } from './push.js'
import { Readiness } from './readiness.js'
import { r } from './replies.js'
import { ScheduledTasks } from './scheduled.js'
import { secretProvider, Vault } from './secrets.js'
import { Settings } from './settings.js'
import { SignIns } from './sign-ins.js'
import { type ChatRow, type OperatorRow, Store, type ThreadRow } from './store.js'
import { TELEGRAM_TOKEN, TelegramSetup } from './telegram-setup.js'
import { Threads } from './threads.js'
import { FileVault, resolveMasterKey } from './vault.js'
import { Voice } from './voice.js'
import { Web } from './web.js'
import { STOP_THAT, WebChats, WebSurface } from './web-chat.js'
import { Workers } from './workers.js'

export interface ConductorOptions {
  config: Config
  /** How often the backup schedule is checked; 0 turns the timer off (tests tick by hand). */
  backupTickMs?: number
  env?: Record<string, string | undefined>
  log?: Logger
  now?: () => number
  timing?: Partial<HubTiming>
  /** Put the bound address in enrolment codes instead of `conductor.publicUrl` (tests). */
  localPublicUrl?: boolean
  /** Provider adapters the conductor knows. Defaults to Claude Code. */
  adapters?: ProviderAdapter[]
  /** How often the watchdogs run: worker time to live, waiting threads, token expiry. */
  sweepMs?: number
  /** Chat surfaces besides the ones the configuration turns on. */
  surfaces?: ChatSurface[]
  chatTiming?: Partial<ChatTiming>
  masterTiming?: Partial<MasterTiming>
  loopTiming?: Partial<LoopTiming>
  /** How this program is started again as a child: `[node, bundle]`. Defaults to itself. */
  selfCommand?: string[]
  moveTiming?: Partial<MoveTiming>
  /** Called when this conductor has moved elsewhere and retired. Defaults to stopping it. */
  onRetired?: () => void
}

const DAY_MS = 24 * 3_600_000
/** A short request to stop, as a whole message: "stop", "stop that", "cancel it", "please abort". */

/** The conductor (PLAN 5.1): it holds all authority; the master and the workers hold none. */
export class Conductor {
  readonly config: Config
  readonly log: Logger
  readonly redactor = new Redactor()
  readonly store: Store
  readonly identity: KeyPair
  readonly policies: Policies
  readonly hub: Hub
  readonly adapters = new Map<string, ProviderAdapter>()
  readonly accounts: Accounts
  readonly projects: Projects
  readonly settings: Settings
  readonly connections: Connections
  readonly workers: Workers
  readonly vault: Vault
  readonly engine: PolicyEngine
  readonly approvals: Approvals
  readonly chat: Chat
  readonly threads: Threads
  readonly attribution: Attribution
  readonly loops: Loops
  readonly scheduled: ScheduledTasks
  readonly artifacts: Artifacts
  readonly context: Context
  readonly capabilities: Capabilities
  readonly master: Master
  readonly commands: Commands
  readonly web: Web
  readonly moves: Moves
  readonly backups: Backups
  readonly fullControl: FullControl
  readonly readiness: Readiness
  /** Notifications to the installed web app. */
  readonly push: WebPush
  readonly webChats: WebChats
  readonly telegramSetup: TelegramSetup
  readonly cards: Cards
  readonly signIns: SignIns
  enrolment!: Enrolment
  /** Address nodes reach this conductor at. */
  url = ''
  private readonly files: FileVault
  private readonly chatTiming: ChatTiming
  private server?: Server
  private admin?: SocketServer
  private stopped = false
  private sweeper?: NodeJS.Timeout

  constructor(private readonly options: ConductorOptions) {
    const { config, env = process.env } = options
    this.config = config
    this.log = options.log ?? createLogger({ level: config.log.level, redactor: this.redactor })
    const dataDir = config.conductor.dataDir
    mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    try {
      // A node agent of the same OS user hides this directory from its sandboxed workers.
      recordConductorDir(dataDir, env)
    } catch (error) {
      this.log.warn('could not record the data directory for node sandboxes', {
        error: (error as Error).message,
      })
    }

    const store = new Store(join(dataDir, 'fleetmind.sqlite'), {
      redactor: this.redactor,
      now: options.now,
    })
    this.store = store
    const masterKey = resolveMasterKey(config, env, this.log)
    this.files = new FileVault(join(dataDir, 'vault.json'), masterKey)
    this.identity = this.loadIdentity()
    this.policies = new Policies(store, this.identity)
    this.approvals = new Approvals(store, config)
    this.settings = new Settings(store, config, this.policies, this.approvals)
    const settings = this.settings
    this.hub = new Hub(store, this.identity, this.log, { ...defaultHubTiming, ...options.timing })

    const command = config.adapters.claudeCode.command
    for (const adapter of options.adapters ?? [new ClaudeCodeAdapter({ command })]) {
      this.adapters.set(adapter.id, adapter)
    }
    this.accounts = new Accounts(store, config, this.adapters)
    this.projects = new Projects(store, this.accounts)
    this.vault = new Vault(
      store,
      masterKey,
      secretProvider(config, env, this.files),
      this.redactor,
      this.policies,
      this.accounts,
    )
    const oauth = new OAuthFlows(
      store,
      this.files,
      () => {
        // The authorization server sends the operator's browser back to the web page.
        if (!this.web?.url) throw new Error('OAuth sign-in needs the web page (web.statusPage)')
        return `${this.web.url}/oauth/callback`
      },
      this.log,
    )
    this.connections = new Connections(
      store,
      this.policies,
      this.accounts,
      this.vault,
      this.log,
      oauth,
      this.hub,
    )
    this.workers = new Workers(
      store,
      this.hub,
      this.policies,
      this.accounts,
      this.adapters,
      config,
      settings,
      this.log,
      this.projects,
    )
    this.engine = new PolicyEngine(
      store,
      this.policies,
      this.accounts,
      this.hub,
      this.adapters,
      settings,
    )
    this.chatTiming = {
      ackMs: settings.get<number>('chat.ackSeconds') * 1000,
      retryMs: 2000,
      ...options.chatTiming,
    }
    this.chat = new Chat(store, this.log, this.chatTiming)
    for (const surface of options.surfaces ?? []) this.chat.addSurface(surface)
    this.webChats = new WebChats(this, new WebSurface())
    this.signIns = new SignIns(store, this.hub, this.policies, this.accounts)
    this.signIns.tell = (text, dedupeId) => this.chat.notify(text, dedupeId)
    this.chat.addSurface(this.webChats.surface)
    const telegram = config.chat.telegram
    this.cards = new Cards(this)
    this.telegramSetup = new TelegramSetup({
      store,
      files: this.files,
      chat: this.chat,
      redactor: this.redactor,
      log: this.log,
      apiRoot: telegram.apiRoot,
      pollSeconds: telegram.pollSeconds,
      fromEnv: Boolean(env[telegram.botTokenEnv]),
    })
    // Enabled in the config, or connected from Settings › Connections.
    if (telegram.enabled || this.telegramSetup.connected) {
      // The bot token comes from the environment or the vault, never from the config file.
      const token = env[telegram.botTokenEnv] ?? this.files.get(TELEGRAM_TOKEN)
      if (!token) {
        throw new Error(
          `Telegram is enabled but there is no bot token: set ${telegram.botTokenEnv} or run fleetmind setup`,
        )
      }
      this.redactor.add(token)
      this.chat.addSurface(this.telegramSetup.surface(token))
    }
    this.threads = new Threads(
      store,
      this.workers,
      this.chat,
      {
        // A thread keeps the level its worker was started with; one that still waits for a
        // worker follows the setting.
        level: (thread) => {
          const worker = store.threadWorkers(thread.id).at(-1)
          const recorded = worker && JSON.parse(worker.effective_settings_json)
          const project = thread.project ?? undefined
          return (
            recorded?.['notifications.level'] ?? settings.get('notifications.level', { project })
          )
        },
        progressMs: config.chat.progressSeconds * 1000,
        // Telegram is the only surface with topics: the key is named after it.
        topics: () => settings.get<boolean>('surfaces.telegram.topics'),
        holdUntil: () => {
          const hours = settings.get<string | undefined>('notifications.quietHours')
          if (!hours) return undefined
          const [from, to] = hours.split('-') as [string, string]
          const quiet = dailyWindow(store.now(), from, to)
          return quiet.inside ? quiet.closes : undefined
        },
      },
      this.log,
    )
    this.scheduled = new ScheduledTasks(store, this.workers, this.threads, (text, key) =>
      this.chat.notify(text, key),
    )
    this.attribution = new Attribution({
      store,
      workers: this.workers,
      threads: this.threads,
      connections: this.connections,
      settings,
      log: this.log,
    })
    this.loops = new Loops({
      store,
      hub: this.hub,
      workers: this.workers,
      projects: this.projects,
      accounts: this.accounts,
      policies: this.policies,
      vault: this.vault,
      approvals: this.approvals,
      chat: this.chat,
      settings,
      log: this.log,
      timing: { ...defaultLoopTiming, ...options.loopTiming },
    })
    this.artifacts = new Artifacts({
      store,
      hub: this.hub,
      policies: this.policies,
      accounts: this.accounts,
      notify: (text, key) => this.chat.notify(text, key),
      defaults: (workerId) => {
        const recorded = JSON.parse(store.worker(workerId)?.effective_settings_json ?? '{}')
        const placed = recorded['artifacts.default']
        return placed ? { default: placed, retention: recorded['artifacts.retention'] } : undefined
      },
    })
    this.context = new Context({
      provider: new FileContextProvider(join(dataDir, 'context'), store, this.log),
      store,
      policies: this.policies,
      accounts: this.accounts,
      config,
      redactor: this.redactor,
      log: this.log,
      notify: (text, key) => this.chat.notify(text, key),
    })
    this.readiness = new Readiness({
      store,
      hub: this.hub,
      notify: (text, key) => this.chat.notify(text, key),
      // Built further down; a report cannot arrive before the conductor starts.
      push: (message) => void this.push.send(message),
      tag: (threadId) => {
        const thread = store.thread(threadId)
        return thread ? this.threads.tag(thread) : undefined
      },
    })
    this.capabilities = new Capabilities({
      artifacts: this.artifacts,
      context: this.context,
      store,
      hub: this.hub,
      policies: this.policies,
      accounts: this.accounts,
      workers: this.workers,
      threads: this.threads,
      loops: this.loops,
      engine: this.engine,
      settings,
      projects: this.projects,
      connections: this.connections,
      webChats: this.webChats,
      cards: this.cards,
      readiness: this.readiness,
      scheduled: this.scheduled,
    })
    const self = options.selfCommand ?? [process.execPath, process.argv[1] ?? '']
    this.master = new Master({
      store,
      config,
      chat: this.chat,
      threads: this.threads,
      capabilities: this.capabilities,
      log: this.log,
      timing: {
        ...defaultMasterTiming,
        triageTimeoutMs: settings.get<number>('chat.triageTimeoutSeconds') * 1000,
        heartbeatTimeoutMs: config.chat.masterHeartbeatSeconds * 1000,
        concurrency: config.chat.triageConcurrency,
        ...options.masterTiming,
      },
      childCommand: [...self, 'master-child'],
      bridgeCommand: self,
      credential: (accountId) => this.vault.masterCredential(accountId),
      limitAccount: (accountId, until) => this.accounts.limit(accountId, until),
      pair: () => this.workers.masterPair(),
      languages: () => [
        settings.get<string>('chat.language'),
        settings.get<string>('output.language'),
      ],
    })
    this.moves = new Moves({
      store,
      hub: this.hub,
      log: this.log,
      config,
      masterKey,
      signPub: this.identity.pub,
      timing: {
        ...defaultMoveTiming,
        graceMs: config.transfer.graceDays * DAY_MS,
        ...options.moveTiming,
      },
      freeze: () => this.freeze(),
      unfreeze: () => this.unfreeze(),
      retired: () => {
        if (options.onRetired) options.onRetired()
        else void this.stop()
      },
    })
    this.fullControl = new FullControl(store, this.hub, this.engine, this.policies)
    this.backups = new Backups({
      store,
      files: this.files,
      config,
      settings,
      chat: this.chat,
      log: this.log,
      masterKey,
      conductorPub: this.identity.pub,
      secret: (name) => this.vault.secrets.get(name),
      tickMs: options.backupTickMs,
      frozen: () => this.moves.frozen,
    })
    this.commands = new Commands(this)
    this.web = new Web(this)
    this.push = new WebPush(this.store, this.files, () => this.web.url, this.log)
    this.wire()
  }

  /** Connects the services. Each hook is the only path between the two sides it joins. */
  private wire(): void {
    const { store, workers, engine, approvals, chat, threads, vault } = this

    // What a worker gets is decided here, at the moment an instruction is written.
    workers.hooks = {
      ...workers.hooks,
      scopeOf: (worker) => engine.scopeOf(worker),
      credential: (worker) => vault.credentialFor(worker),
      secrets: (worker, scope) => vault.sealSecrets(worker, scope),
      connections: (worker) => this.connections.forWorker(worker),
      mcp: (worker) => {
        const token = randomToken(24)
        store.setWorkerToken(worker.id, sha256Hex(token))
        const tools = this.capabilities
          .tools('worker')
          .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
        return { token, tools }
      },
      contextPack: (worker, prompt) => this.context.pack(worker, prompt),
    }
    // Every job leaves a handoff: the worker's own, or one written from its event log.
    workers.on('ended', (worker) => this.context.ended(worker))
    // A freed slot or a node coming back may be what a waiting thread needs.
    workers.on('ended', () => threads.tick())
    this.hub.on('online', () => {
      const timer = setTimeout(() => {
        if (!this.stopped) threads.tick()
      }, 500)
      timer.unref()
    })
    workers.on('softCap', (accountId, used) => {
      const day = Math.floor(store.now() / DAY_MS)
      chat.notify(
        r('conductor.softCap', { account: accountId, used }),
        `softcap:${accountId}:${day}`,
      )
    })

    engine.approvals = approvals
    // The mode is a setting; a change to a sensitive setting is confirmed in the chat whatever
    // the mode says, since nothing else could turn chat approvals on.
    approvals.mode = () => this.settings.get('approvals.mode')
    this.settings.check = (key, value) => this.workers.checkSetting(key, value)
    this.settings.confirm = (text, proposalId) => {
      if (store.operators().length === 0) return false
      approvals.request('setting', proposalId, text)
      return true
    }
    this.settings.on('changed', (key) => {
      // The two bounds of the never-blocking chat apply from the next message on.
      if (key === 'chat.ackSeconds') {
        this.chatTiming.ackMs = this.settings.get<number>(key) * 1000
      } else if (key === 'chat.triageTimeoutSeconds') {
        this.master.timing.triageTimeoutMs = this.settings.get<number>(key) * 1000
      }
    })
    engine.stopWorker = (workerId, reason) =>
      void workers.stop(workerId, 'kill', 'conductor', reason)
    engine.onGrant = (worker, kind, name) => {
      threads.waiting(worker.id, false)
      // The grant applies from the worker's next task, so it gets one that says so.
      const text = `The operator granted access: ${kind} ${name}. Continue with the task.`
      workers.send(worker.id, text, { followUp: true, actor: 'conductor' })
    }
    approvals.on('proposal', (id, approve, by) => engine.decideProposal(id, approve, by))
    approvals.on('access', (id, approve, by) => {
      const request = store.accessRequest(id)
      if (request && !approve) threads.waiting(request.worker_id, false)
      const answer = engine.decideAccess(id, approve, by)
      if (request && !approve && store.accessRequest(id)?.state === 'denied') {
        // A worker that waited for the answer finishes without the access.
        const text = `The operator denied access: ${request.kind} ${request.name}. Finish the task without it and say what could not be done.`
        workers.send(request.worker_id, text, { followUp: true, actor: 'conductor' })
      }
      return answer
    })
    approvals.ask = (text, approvalId, kind, refId) => {
      if (kind === 'access') {
        const request = store.accessRequest(refId)
        if (request) threads.waiting(request.worker_id, true)
      }
      chat.notify(text, `approval:${approvalId}`, approvalId)
      void this.push.send({
        title: 'Fleetmind',
        body: r('push.waiting'),
        url: '/waiting',
      })
    }
    threads.ended = (thread, state) =>
      void this.push.send({
        title: 'Fleetmind',
        body: r('push.task', {
          tag: threads.tag(thread),
          outcome: state === 'done' ? r('push.taskIs') : r('push.taskFailed'),
        }),
        url: '/',
      })

    chat.press = (operator, data, surface, chatRef) =>
      data.startsWith('cd:')
        ? this.cards.press(operator, surface, chatRef, data)
        : approvals.press(operator, data)
    chat.sensitive = (text) =>
      this.commands.isSensitive(text) ? this.commands.redacted(text) : undefined
    chat.dispatch = (message, text, operator) => this.dispatch(message, text, operator)
    const settings = this.settings
    chat.voice = {
      service: new Voice(this.config.voice, this.vault.secrets, () => ({
        stt: settings.get<string>('voice.stt'),
        tts: settings.get<string>('voice.tts'),
        confirmBelow: settings.get<number>('voice.confirmBelow'),
      })),
      // Audio waits here only until it is transcribed.
      dir: join(this.config.conductor.dataDir, 'voice-inbox'),
      replies: () => settings.get('surfaces.telegram.voiceReplies'),
    }

    this.hub.on('frame', (nodeId, frame) => {
      if (frame.t === 'state') this.onNodeState(nodeId, frame)
      else if (frame.t === 'metrics') store.nodeSeen(nodeId, JSON.stringify(frame))
      else if (frame.t === 'mcp.call') this.onMcpCall(nodeId, frame)
      else if (frame.t === 'profile.health') {
        store.setProfileHealth(nodeId, frame.accountId, frame.loggedIn)
      }
    })
  }

  private loadIdentity(): KeyPair {
    const stored = this.files.get('_internal/identity')
    if (stored) return JSON.parse(stored) as KeyPair
    const identity = generateKeyPair('ed25519')
    this.files.set('_internal/identity', JSON.stringify(identity))
    return identity
  }

  async start(): Promise<this> {
    const adminSocket = join(this.config.conductor.dataDir, 'admin.sock')
    // Before anything binds: a second start must not take the running conductor's socket.
    await refuseLiveAdmin(adminSocket)
    const server = createHttpServer(
      {
        'GET /healthz': (_req, res) => sendJson(res, 200, { ok: true }),
        'GET /v1/identity': (_req, res) => sendJson(res, 200, this.enrolment.identityResponse()),
        'POST /v1/enrol': async (req, res) =>
          sendJson(res, 200, this.enrolment.enrol(await readJson(req))),
        ...installRoutes(() => this.url),
      },
      this.log,
    )
    server.on('upgrade', (req, socket, head) => {
      if (URL.parse(req.url ?? '/', 'http://conductor')?.pathname === '/v1/ws') {
        this.hub.handleUpgrade(req, socket, head)
      } else {
        socket.destroy()
      }
    })
    const bound = await listen(server, this.config.conductor.listen)
    this.server = server
    const host = bound.host.includes(':') ? `[${bound.host}]` : bound.host
    this.url = this.options.localPublicUrl
      ? `http://${host}:${bound.port}`
      : this.config.conductor.publicUrl
    this.enrolment = new Enrolment(this.store, this.identity, this.policies, this.url)

    this.admin = serveAdmin(adminSocket, (line) =>
      this.commands.run(line, { via: 'cli', actor: 'cli' }),
    )
    await this.web.start()
    if (this.moves.recover()) {
      // Restarted after the master moved on: only redirect nodes, never run beside the new one.
      this.workers.frozen = true
      this.hub.frozen = true
      this.sweeper = setInterval(() => this.moves.tick(), this.options.sweepMs ?? 10_000)
    } else {
      this.master.start()
      await this.chat.start()
      this.backups.start()
      this.sweeper = setInterval(() => this.sweep(), this.options.sweepMs ?? 10_000)
    }
    this.sweeper.unref()
    this.log.info('conductor listening', { listen: `${bound.host}:${bound.port}` })
    return this
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.backups.stop()
    this.artifacts.close()
    this.context.close()
    this.loops.close()
    this.workers.close()
    clearInterval(this.sweeper)
    this.admin?.close()
    await this.web.stop()
    await this.chat.stop()
    await this.master.stop()
    this.hub.close()
    const server = this.server
    if (server) {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    this.store.close()
  }

  /**
   * Where an incoming message goes (PLAN 5.0): a command to the command layer, a reply to a
   * thread's message or a message in its topic straight to that thread, anything else to the
   * master. Only the last needs the master to be alive.
   */
  private dispatch(message: ChatRow, text: string, operator: OperatorRow): void {
    // What the master writes into a chat for the operator is never an operator command: else
    // `/approve` would let it decide its own proposals (acceptance 5e, 8).
    const byMaster = (JSON.parse(message.meta_json) as { via?: unknown }).via !== undefined
    if (!byMaster && text.trim().startsWith('/')) {
      const context = {
        via: 'chat' as const,
        actor: operator.id,
        surface: message.surface,
        chatRef: message.chat_ref,
        messageId: message.id,
      }
      void this.commands.run(text, context).then((answer) => {
        const thread = this.store.threadByMessage(message.id)
        this.chat.reply(message, answer, 'triaged', thread?.id)
      })
      return
    }
    // A web chat with a task or a node as its target never goes to the master.
    if (message.surface === 'web' && this.webChats.route(message, text, operator.id)) return
    const thread = this.threadOf(message)
    // "Stop that" written in a thread's place stops that thread, master or no master (5.0.4).
    if (thread && STOP_THAT.test(text)) {
      const stopped = this.threads.stop(thread, 'graceful', operator.id)
      const tag = this.threads.tag(thread)
      this.chat.reply(
        message,
        stopped
          ? r('webchat.stopped', { tag })
          : r('webchat.alreadyState', { tag, state: thread.state }),
        'routed',
        thread.id,
      )
      return
    }
    if (thread) {
      const routed = this.threads.route(thread, text, operator.id)
      if (routed.ok) {
        this.chat.reply(
          message,
          r('webchat.sent', { tag: this.threads.tag(thread) }),
          'routed',
          thread.id,
        )
        return
      }
      // An answer to a thread that waits on the operator continues it, master or no master.
      if (this.threads.resume(thread, text)) {
        const tag = this.threads.tag(thread)
        this.chat.reply(message, r('webchat.continues', { tag }), 'routed', thread.id)
        return
      }
    }
    this.master.enqueue(message)
  }

  /** The running thread a message belongs to by where it was written, if any. */
  private threadOf(message: ChatRow): ThreadRow | undefined {
    const meta = JSON.parse(message.meta_json) as { replyTo?: string; topicRef?: string }
    const parent = meta.replyTo
      ? this.store.chatBySurfaceId(message.surface, message.chat_ref, meta.replyTo)
      : undefined
    const thread = parent?.thread_id
      ? this.store.thread(parent.thread_id)
      : meta.topicRef
        ? this.store.threadByTopic(message.surface, meta.topicRef)
        : undefined
    return thread && ['open', 'running', 'waiting_owner'].includes(thread.state)
      ? thread
      : undefined
  }

  /** PLAN 5.19, step 2: no new work, no chat, no master; running workers keep running. */
  private async freeze(): Promise<void> {
    this.workers.frozen = true
    this.hub.frozen = true
    clearInterval(this.sweeper)
    // Only the move's own clock keeps running: it retires this conductor once nodes have moved.
    this.sweeper = setInterval(() => this.moves.tick(), this.options.sweepMs ?? 10_000)
    this.sweeper.unref()
    await this.chat.stop()
    await this.master.stop()
  }

  /** A move rolled back: everything starts again, and nodes resend what they held back. */
  private async unfreeze(): Promise<void> {
    this.hub.frozen = false
    this.workers.frozen = false
    clearInterval(this.sweeper)
    this.master.start()
    await this.chat.start()
    this.sweeper = setInterval(() => this.sweep(), this.options.sweepMs ?? 10_000)
    this.sweeper.unref()
    for (const nodeId of this.hub.online()) this.hub.disconnect(nodeId, 1012, 'reconnect')
  }

  private sweep(): void {
    this.moves.tick()
    this.workers.sweep()
    this.threads.tick()
    this.scheduled.tick()
    this.loops.tick()
    // A policy change may have opened a route for a write that waits.
    this.attribution.routeChanged()
    // Messages held for quiet hours go out when their time has come.
    void this.chat.pump()
    this.artifacts.tick()
    // Worker output is kept for a week.
    this.store.pruneEvents(this.store.now() - 7 * DAY_MS)
    this.store.pruneWebSignIns(this.store.now() - DAY_MS)
    // A stored token expires after a year: warn 30 days before, once.
    for (const account of this.accounts.list()) {
      const left = (account.expiresAt ?? Number.POSITIVE_INFINITY) - this.store.now()
      if (left > 30 * DAY_MS || account.health === 'revoked') continue
      const days = Math.max(0, Math.floor(left / DAY_MS))
      this.chat.notify(
        r('conductor.tokenExpires', { account: account.id, days }),
        `expiry:${account.id}:${account.expiresAt}`,
      )
    }
  }

  // --- operator actions: only the chat surfaces and the CLI of the operator reach these ---------

  /** Revocation (PLAN 5.3): workers stop, grants die, the key is deleted, the socket closes. */
  removeNode(nodeId: string, actor: string): void {
    for (const worker of this.store.activeWorkers({ nodeId })) {
      this.workers.stop(worker.id, 'kill', actor, 'node removed')
    }
    this.store.revokeGrantsOfNode(nodeId)
    void this.hub.instruct(nodeId, { op: 'node.remove' })
    this.store.removeNode(nodeId)
    this.store.audit(actor, 'node.removed', nodeId)
    setTimeout(() => this.hub.disconnect(nodeId, 4410, 'node removed'), 200).unref()
  }

  /** `node rotate`: the node makes new keys and proves it holds them; workers keep running. */
  async rotateNodeKey(nodeId: string, actor: string): Promise<void> {
    const result = await this.hub.instruct(nodeId, { op: 'node.rotateKey' })
    if (!result.ok) throw new Error(r('conductor.rotationFailed', { reason: result.message }))
    const data = result.data as { signPub?: unknown; boxPub?: unknown; sig?: unknown }
    const signPub = Key.parse(data.signPub)
    const boxPub = Key.parse(data.boxPub)
    if (!verifyDetached(signPub, rotateMessage(nodeId, signPub, boxPub), Sig.parse(data.sig))) {
      throw new Error(r('conductor.rotationNoProof'))
    }
    this.store.setNodeKeys(nodeId, signPub, boxPub)
    this.store.audit(actor, 'node.key_rotated', nodeId)
  }

  /**
   * `account rotate` (PLAN 5.11): stores the new token and pushes it, sealed, to the nodes that
   * run a worker bound to the account. They use it from their next task on.
   */
  async rotateCredential(accountId: string, token: string, actor: string): Promise<void> {
    this.vault.setCredential(accountId, token, actor)
    const byNode = new Map(
      this.store.activeWorkers({ accountId }).map((worker) => [worker.node_id, worker]),
    )
    // One node that cannot take it (refused, offline) does not keep the others from it; audited.
    for (const [nodeId, worker] of byNode) {
      let failed: string | undefined
      try {
        const credential = this.vault.credentialFor(worker, accountId)
        const result = credential
          ? await this.hub.instruct(nodeId, { op: 'credential.push', accountId, credential })
          : undefined
        if (result && !result.ok) failed = result.code
      } catch (error) {
        failed = (error as Error).message
      }
      if (failed)
        this.store.audit(actor, 'credential.push_failed', accountId, { node: nodeId, failed })
    }
  }

  /** `account revoke`: deletes the ciphertext, stops bound workers, tells every node to wipe. */
  async revokeCredential(accountId: string, actor: string): Promise<void> {
    const account = this.accounts.get(accountId)
    if (!account) throw new Error(r('account.unknownAccount', { id: accountId }))
    const nodes = new Set(account.nodeIds)
    for (const worker of this.store.activeWorkers({ accountId })) {
      nodes.add(worker.node_id)
      this.workers.stop(worker.id, 'kill', actor, 'credential revoked')
    }
    // A worker on a node that is away: given up now, so its node stops it when it is back.
    for (const node of this.store.nodes()) {
      for (const worker of this.store.workersOnNode(node.id, ['lost'])) {
        if (worker.account_id === accountId) this.workers.abandon(worker.id, 'credential revoked')
      }
    }
    this.vault.revokeCredential(accountId, actor)
    await Promise.all(
      [...nodes].map((nodeId) => this.hub.instruct(nodeId, { op: 'credential.wipe', accountId })),
    )
  }

  // --- what nodes send --------------------------------------------------------------------------

  /** A worker used a tool of the bridge. The token proves which worker; the node cannot lie. */
  private onMcpCall(nodeId: string, frame: NodeFrameOf<'mcp.call'>): void {
    const worker = this.store.worker(frame.workerId)
    const expected = this.store.workerTokenHash(frame.workerId)
    const active = worker && (worker.state === 'starting' || worker.state === 'running')
    const valid =
      active &&
      worker.node_id === nodeId &&
      expected !== undefined &&
      safeEqual(sha256Hex(frame.token), expected)
    if (!valid) {
      this.store.audit('node', 'capability.denied', frame.workerId, { reason: 'bad_worker_token' })
      this.hub.sendFrame(nodeId, { t: 'reply', id: frame.id, ok: false, error: 'not authorized' })
      return
    }
    const actor = { kind: 'worker' as const, name: `worker:${worker.id}`, workerId: worker.id }
    const result = this.capabilities.call(actor, frame.tool, frame.args)
    this.hub.sendFrame(nodeId, {
      t: 'reply',
      id: frame.id,
      ok: !result.isError,
      ...(result.isError ? { error: result.text } : { result: result.text }),
    })
  }

  private onNodeState(nodeId: string, state: NodeFrameOf<'state'>): void {
    this.store.setNodeAgent(nodeId, state.agentVersion, state.platform)
    const last = state.lastInstruction
    if (state.movedFrom && last) {
      // Its last instructions came from the conductor it moved from (PLAN 5.19). Only that
      // conductor's key counts, once per node: else a node could reset its own counter.
      const synced = `move.synced:${state.movedFrom}:${nodeId}`
      if (state.movedFrom === this.store.kvGet('move.oldSignPub') && !this.store.kvGet(synced)) {
        this.store.syncInstruction(nodeId, last.counter, last.hash)
        this.store.kvSet(synced, '1')
        this.store.audit('conductor', 'node.moved', nodeId, { from: state.movedFrom })
      } else {
        this.store.audit('conductor', 'node.moveRefused', nodeId, { from: state.movedFrom })
      }
    }
    const node = this.store.node(nodeId)
    // The node keeps its own record of what it executed. A node that is ahead of this store,
    // or disagrees on the last instruction, means this store was rolled back or altered.
    if (
      node &&
      last &&
      (last.counter > node.instr_counter ||
        (last.counter === node.instr_counter && last.hash !== node.instr_hash))
    ) {
      this.store.audit('conductor', 'audit.mismatch', nodeId, {
        nodeCounter: last.counter,
        storeCounter: node.instr_counter,
      })
      this.log.error('node and conductor disagree on the last instruction', { node: nodeId })
    }
    const active = this.policies.active(nodeId)
    if (active && active.version !== state.policyVersion) {
      void this.hub.instruct(nodeId, {
        op: 'policy.set',
        version: active.version,
        policy: active.policy,
      })
    }
  }
}

export async function startConductor(options: ConductorOptions): Promise<Conductor> {
  return new Conductor(options).start()
}

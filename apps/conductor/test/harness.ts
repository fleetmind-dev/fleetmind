import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { platform, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ClaudeCodeAdapter } from '@fleetmind/adapter-claude-code'
import { FakeAdapter, type ProviderAdapter } from '@fleetmind/adapter-sdk'
import { createLogger, type Logger } from '@fleetmind/core'
import {
  accountProfileDir,
  createNode,
  enrol,
  type NodeAgent,
  type NodeArtifacts,
  type NodeOptions,
  type Probe,
  type Supervisor,
  setBrowserToken,
} from '@fleetmind/node'
import { NodePolicy } from '@fleetmind/protocol'
import { type RawData, WebSocket, WebSocketServer } from 'ws'
import {
  approvalButtons,
  type Button,
  type ChatSurface,
  type OutgoingMessage,
  type SendFailure,
  type SurfaceHandlers,
} from '../src/chat.js'
import { type Conductor, type ConductorOptions, startConductor } from '../src/conductor.js'
import { Config } from '../src/config.js'

export const NODE_BUNDLE = fileURLToPath(
  new URL('../../node/dist/fleetmind-node.mjs', import.meta.url),
)
export const CONDUCTOR_BUNDLE = fileURLToPath(new URL('../dist/fleetmind.mjs', import.meta.url))
/** The stub of the Claude Code CLI, run with the Node binary of the test. */
export const STUB_CLAUDE = [
  process.execPath,
  fileURLToPath(
    new URL('../../../packages/adapter-claude-code/test/fixtures/stub-claude.mjs', import.meta.url),
  ),
]

/** The adapters every test node and the test conductor know: the fake one and the CLI stub. */
export const testAdapters = (): ProviderAdapter[] => [
  new FakeAdapter(),
  new ClaudeCodeAdapter({ command: STUB_CLAUDE }),
]

/** Polls until `check` returns something truthy. Fails with `what` on timeout. */
export async function waitFor<T>(
  check: () => T | undefined | null | false | Promise<T | undefined | null | false>,
  what = 'condition',
  // Generous: CI machines can be several times slower than a laptop.
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(10)
  }
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

export interface TestNode {
  id: string
  label: string
  dir: string
  agent: NodeAgent
  supervisor: Supervisor
  artifacts: NodeArtifacts
}

export interface HarnessOptions {
  config?: Record<string, unknown>
  timing?: ConductorOptions['timing']
  /**
   * Gives the conductor a master backed by the CLI stub. The scenario maps what the operator
   * writes (a regular expression) to the directives the stub then follows.
   */
  master?: { match: string; do: string[] }[]
  masterTiming?: ConductorOptions['masterTiming']
  chatTiming?: ConductorOptions['chatTiming']
  loopTiming?: ConductorOptions['loopTiming']
  /** Extra environment for the conductor, for example a bot token. */
  env?: Record<string, string>
  /** Any other conductor option, for example how a move of the master is timed. */
  conductor?: Partial<ConductorOptions>
}

export interface SentMessage extends OutgoingMessage {
  messageId: string
  approvalId?: string
  buttons?: Button[]
}

/** A chat surface that lives in the test: what the conductor sends is kept, input is injected. */
export class MemorySurface implements ChatSurface {
  readonly name = 'memory'
  readonly sent: SentMessage[] = []
  readonly deleted: string[] = []
  /** Makes the next N sends fail, as an unreachable chat service would. */
  failures = 0
  /** Fields the failing sends' errors carry (a refusal for good, a wait). */
  failure: SendFailure = {}
  /** When true the chat has topics, and each thread gets one. */
  topics = false
  readonly opened: string[] = []
  private handlers?: SurfaceHandlers
  private counter = 0

  async receive(handlers: SurfaceHandlers): Promise<void> {
    this.handlers = handlers
  }

  private deliver(message: OutgoingMessage, extra: Partial<SentMessage> = {}) {
    if (this.failures > 0) {
      this.failures -= 1
      throw Object.assign(new Error('chat service unreachable'), this.failure)
    }
    const messageId = `out-${++this.counter}`
    this.sent.push({ ...message, ...extra, messageId })
    return { messageId }
  }

  async send(message: OutgoingMessage) {
    return this.deliver(message)
  }

  async askApproval(message: OutgoingMessage, approvalId: string) {
    return this.deliver(message, { approvalId, buttons: approvalButtons(approvalId) })
  }

  async deleteMessage(_chatRef: string, messageId: string): Promise<void> {
    this.deleted.push(messageId)
  }

  async openTopic(_chatRef: string, title: string): Promise<string | undefined> {
    if (!this.topics) return undefined
    this.opened.push(title)
    return `topic-${this.opened.length}`
  }

  async stop(): Promise<void> {
    this.handlers = undefined
  }

  /** A message arrives from `userId`. Returns the surface's id of that message. */
  async say(
    text: string,
    options: { userId?: string; replyTo?: string; id?: string; topicRef?: string } = {},
  ) {
    const messageId = options.id ?? `in-${++this.counter}`
    const userId = options.userId ?? 'operator'
    await this.handlers?.onMessage({
      chatRef: `chat-${userId}`,
      userId,
      messageId,
      text,
      replyTo: options.replyTo,
      topicRef: options.topicRef,
    })
    return messageId
  }

  /** A button is pressed by `userId`. Returns what the surface would show them. */
  press(data: string, userId = 'operator'): Promise<string | undefined> {
    return (
      this.handlers?.onButton({ chatRef: `chat-${userId}`, userId, data }) ??
      Promise.resolve(undefined)
    )
  }

  texts(): string[] {
    return this.sent.map((message) => message.text)
  }
}

/** A conductor and any number of in-process nodes talking over real WebSockets. */
const BROWSER_MCP = fileURLToPath(new URL('./fixtures/browser-mcp.mjs', import.meta.url))

/**
 * A fake Linux machine for the readiness check (PLAN 5.29): `state` says what each command
 * answers. The default is a machine that is set up; `dir` holds its browser token.
 */
export function readyProbe(
  dir: string,
  state: { linger?: boolean; masked?: boolean; sudo?: boolean; token?: boolean } = {},
): Probe & { ran: string[][] } {
  const { linger = true, sudo = true, token = true } = state
  let { masked = true } = state
  mkdirSync(dir, { recursive: true })
  if (token) setBrowserToken(dir, 'test-browser-token')
  else setBrowserToken(dir, undefined)
  const ran: string[][] = []
  return {
    system: 'linux',
    root: false,
    user: 'operator',
    home: dir,
    dir,
    ran,
    exists: () => true,
    async run(argv) {
      ran.push(argv)
      const line = argv.join(' ')
      if (line.startsWith('loginctl show-user'))
        return { status: 0, stdout: linger ? 'yes\n' : 'no\n' }
      if (line.startsWith('systemctl is-enabled')) {
        return {
          status: masked ? 1 : 0,
          stdout: `${(masked ? 'masked\n' : 'enabled\n').repeat(4)}`,
        }
      }
      if (line === 'sudo -n true') return { status: sudo ? 0 : 1, stdout: '' }
      // Like a real machine, the fix sticks (with or without sudo in front).
      if (/(^|\s)systemctl mask /.test(line) && (sudo || argv[0] !== 'sudo')) masked = true
      return { status: 0, stdout: '' }
    },
  }
}

/**
 * Where a test keeps its nodes. On Linux, bubblewrap gives every worker a private /tmp, so a
 * test under /tmp would hide its files from the worker by accident and prove nothing about the
 * sandbox's own rules; /var/tmp is seen as it is, like a real node's directory.
 */
const TEST_ROOT = platform() === 'linux' ? '/var/tmp' : tmpdir()

// A node hides every recorded conductor directory from its workers. Test files run side by side
// and delete theirs when done, so each file keeps its own list.
process.env.FLEETMIND_CONDUCTOR_DIRS_FILE = join(
  process.env.FLEETMIND_TEST_TMP ?? tmpdir(),
  `conductor-dirs-${process.pid}`,
)

export class Harness {
  readonly dir = mkdtempSync(join(TEST_ROOT, 'fleetmind-test-'))
  /** Every log line of the conductor and the nodes, for the secret canary tests. */
  readonly logs: string[] = []
  readonly nodes: TestNode[] = []
  surface = new MemorySurface()
  conductor!: Conductor
  /** Test clock for the conductor store; move it with `advance`. */
  private offset = 0
  private readonly env = {
    FLEETMIND_VAULT_KEY: randomBytes(32).toString('base64'),
    FLEETMIND_CONDUCTOR_DIRS_FILE: process.env.FLEETMIND_CONDUCTOR_DIRS_FILE ?? '',
  }
  private nodeCount = 0
  private readonly sessionCounts = new Map<string, number>()

  constructor(private readonly options: HarnessOptions = {}) {}

  static async start(options: HarnessOptions = {}): Promise<Harness> {
    const harness = new Harness(options)
    await harness.startConductor()
    return harness
  }

  logger(name: string): Logger {
    return createLogger({
      level: 'debug',
      fields: { src: name },
      write: (line) => this.logs.push(line),
    })
  }

  advance(ms: number): void {
    this.offset += ms
  }

  async startConductor(listen = '127.0.0.1:0'): Promise<Conductor> {
    // Tests set the limits they are about in node policies and accounts; the operator's own
    // limits stay out of the way unless a test sets them.
    const limits = { maxWorkers: 64, maxConcurrentPerAccount: 64 }
    // Any free port: test files run side by side.
    const web = { bind: '127.0.0.1:0' }
    const input: Record<string, unknown> = { limits, web, ...this.options.config }
    if (this.options.master) {
      // The master is the stub CLI, told what each plain-language request stands for.
      const scenario = join(this.dir, 'master-scenario.json')
      writeFileSync(scenario, JSON.stringify(this.options.master))
      input.master = { account: 'master-account' }
      input.adapters = { claudeCode: { command: [...STUB_CLAUDE, '--scenario', scenario] } }
      input.accounts = { allowVaultToken: true }
    }
    const config = Config.parse({
      ...input,
      conductor: { dataDir: join(this.dir, 'conductor'), listen },
    })
    // A restart keeps the chat: the surface object is the "chat service" outside the process.
    this.surface = Object.assign(new MemorySurface(), {
      sent: this.surface.sent,
      deleted: this.surface.deleted,
      opened: this.surface.opened,
      topics: this.surface.topics,
    })
    this.conductor = await startConductor({
      config,
      surfaces: [this.surface],
      selfCommand: [process.execPath, CONDUCTOR_BUNDLE],
      chatTiming: { ackMs: 300, retryMs: 50, ...this.options.chatTiming },
      masterTiming: {
        // Generous: a triage step starts two processes, and test machines can be busy.
        triageTimeoutMs: 10_000,
        heartbeatMs: 100,
        heartbeatTimeoutMs: 1500,
        restartBaseMs: 50,
        ...this.options.masterTiming,
      },
      loopTiming: this.options.loopTiming,
      env: { ...this.env, ...this.options.env },
      log: this.logger('conductor'),
      now: () => Date.now() + this.offset,
      localPublicUrl: true,
      adapters: testAdapters(),
      sweepMs: 50,
      timing: { instructionTimeoutMs: 3000, ...this.options.timing },
      ...this.options.conductor,
    })
    this.conductor.hub.on('online', (id) => this.sessionCounts.set(id, this.sessions(id) + 1))
    this.conductor.workers.settleMs = 150
    if (this.options.master && !this.conductor.accounts.get('master-account')) {
      this.conductor.accounts.add(
        { id: 'master-account', provider: 'claude-code', credentialMode: 'vault-token' },
        'test',
      )
      this.conductor.vault.setCredential('master-account', 'master-token-canary', 'test')
    }
    return this.conductor
  }

  /** Stops the conductor and starts a new one on the same data and the same port. */
  async restartConductor(): Promise<Conductor> {
    const address = new URL(this.conductor.url).host
    await this.conductor.stop()
    return this.startConductor(address)
  }

  /** Enrols a node with a fresh code and starts its agent. */
  async addNode(label: string, options: Partial<NodeOptions> = {}): Promise<TestNode> {
    const dir = join(this.dir, `node-${++this.nodeCount}-${label}`)
    const config = await enrol(this.conductor.enrolment.createCode(label, 'test'), dir)
    const node = { id: config.nodeId, label, dir, ...this.node(dir, label, options) }
    this.nodes.push(node)
    node.agent.start()
    await waitFor(() => this.conductor.hub.isOnline(node.id), `${label} online`)
    return node
  }

  node(dir: string, label: string, options: Partial<NodeOptions> = {}) {
    return createNode({
      dir,
      // A machine that is set up (PLAN 5.29), so no readiness message lands in the chat.
      probe: readyProbe(join(this.dir, 'ready-machine')),
      browserCommand: [process.execPath, BROWSER_MCP],
      log: this.logger(label),
      timing: { reconnectBaseMs: 20, reconnectMaxMs: 100, metricsMs: 50 },
      // Fixed numbers: on a busy machine the real free memory falls under an adapter's minimum.
      metrics: () => ({ freeMemMB: 8192, totalMemMB: 16384, load1: 0, cores: 4 }),
      adapters: testAdapters(),
      bridgeCommand: [process.execPath, NODE_BUNDLE],
      ...options,
    })
  }

  agent(dir: string, label: string, options: Partial<NodeOptions> = {}): NodeAgent {
    return this.node(dir, label, options).agent
  }

  /**
   * Gives a node a policy that allows `account` (created on first use, bound to that node) and
   * waits until the node holds it. `policy` and `account` override the permissive defaults.
   */
  async allow(
    node: TestNode,
    accountId: string,
    options: { policy?: Record<string, unknown>; account?: Record<string, unknown> } = {},
  ): Promise<void> {
    const { conductor } = this
    const existing = conductor.accounts.get(accountId)
    if (!existing) {
      conductor.accounts.add(
        { id: accountId, provider: 'fake', allowedNodes: [node.label], ...options.account },
        'test',
      )
    } else if (!existing.nodeIds.includes(node.id)) {
      const labels = [...existing.nodeIds.map((id) => conductor.store.node(id)?.label), node.label]
      conductor.accounts.setAllowedNodes(accountId, labels as string[], 'test')
    }
    // Builds on the policy the node already has, so a second account keeps what the first set.
    const current = conductor.policies.active(node.id)?.policy
    const fresh = !current?.master.spawnWorkers
    const base = {
      ...current,
      node: node.label,
      allowedAccounts: [...new Set([...(current?.allowedAccounts ?? []), accountId])],
      master: fresh
        ? { spawnWorkers: true, maxWorkers: 4, adapters: ['fake', 'claude-code'] }
        : current.master,
    }
    const policy = NodePolicy.parse({ ...base, ...options.policy })
    const { version } = conductor.policies.set(node.id, policy, 'test')
    await conductor.hub.instruct(node.id, { op: 'policy.set', version, policy })
    await waitFor(() => node.agent.state.policyVersion === version, 'the policy on the node')
    const provider = conductor.accounts.get(accountId)?.provider as string
    if (conductor.accounts.get(accountId)?.credentialMode === 'node-login') {
      this.login(node, accountId, provider)
    }
  }

  /** Signs an account in on a node, the way `fleetmind-node login` does. */
  login(node: TestNode, accountId: string, adapterId: string): void {
    const profileDir = accountProfileDir(node.dir, accountId, adapterId)
    mkdirSync(profileDir, { recursive: true, mode: 0o700 })
    const { argv, env } = node.supervisor.adapter(adapterId).loginCommand(profileDir)
    execFileSync(argv[0] as string, argv.slice(1), {
      env: { PATH: process.env.PATH, FAKE_LOGIN_AS: accountId, STUB_LOGIN_AS: accountId, ...env },
    })
  }

  /** Pairs the test operator with the conductor, the way `/pair <code>` does in a real chat. */
  async pair(userId = 'operator'): Promise<void> {
    await this.surface.say(`/pair ${this.conductor.chat.createPairingCode()}`, { userId })
    await waitFor(
      () => this.conductor.store.operator('memory', userId),
      'the operator to be paired',
    )
  }

  /** Waits until the chat received a message matching `pattern`, and returns it. */
  heard(pattern: RegExp, timeoutMs?: number): Promise<SentMessage> {
    return waitFor(
      () => this.surface.sent.find((message) => pattern.test(message.text)),
      `a chat message matching ${pattern}`,
      timeoutMs,
    ).catch((error: Error) => {
      // Say what the chat did receive: that is usually the whole explanation.
      const got = this.surface.texts().map((text) => `  ${text.slice(0, 200)}`)
      throw new Error(`${error.message}; the chat received:\n${got.join('\n')}`)
    })
  }

  /** How many sessions a node has opened so far. */
  sessions(nodeId: string): number {
    return this.sessionCounts.get(nodeId) ?? 0
  }

  /** Waits until the node has a session newer than `after` (see `sessions`). */
  async nextSession(node: TestNode, after: number): Promise<void> {
    await waitFor(
      () =>
        this.sessions(node.id) > after &&
        this.conductor.hub.isOnline(node.id) &&
        node.agent.connected,
      `a new session for ${node.label}`,
    )
  }

  async close(): Promise<void> {
    await Promise.all(this.nodes.map((node) => node.agent.stop()))
    await this.conductor.stop().catch(() => {})
    // A node may still be removing a worker directory as it stops.
    rmSync(this.dir, { recursive: true, force: true, maxRetries: 5 })
  }
}

type Verdict = 'pass' | 'drop' | 'duplicate' | 'hold' | { delayMs: number }
type Direction = 'toConductor' | 'toNode'
export interface ProxiedFrame {
  direction: Direction
  data: Buffer
  isBinary: boolean
  /** Position among the frames of this direction on this connection, from 0. */
  index: number
}

/**
 * WebSocket proxy between a node and the conductor that can drop, delay, duplicate and reorder
 * frames, and records everything it sees.
 */
export class FaultProxy {
  readonly seen: ProxiedFrame[] = []
  decide: (frame: ProxiedFrame) => Verdict = () => 'pass'
  private readonly server = new WebSocketServer({ port: 0, host: '127.0.0.1' })

  /** Resolves once the proxy has its port. */
  static async start(upstream: string): Promise<FaultProxy> {
    const proxy = new FaultProxy(upstream)
    await new Promise((resolve) => proxy.server.once('listening', resolve))
    return proxy
  }

  private constructor(upstream: string) {
    this.server.on('connection', (down) => {
      const up = new WebSocket(upstream)
      const counters = { toConductor: 0, toNode: 0 }
      const held: Partial<Record<Direction, () => void>> = {}
      const ready = new Promise<void>((resolve) => up.once('open', () => resolve()))
      const relay =
        (direction: Direction, target: WebSocket) => (raw: RawData, isBinary: boolean) => {
          const data = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as ArrayBuffer)
          const frame = { direction, data, isBinary, index: counters[direction]++ }
          this.seen.push(frame)
          const verdict = this.decide(frame)
          const send = () =>
            void ready.then(() => {
              if (target.readyState === WebSocket.OPEN) target.send(data, { binary: isBinary })
            })
          if (verdict === 'drop') return
          if (verdict === 'hold') {
            // Released after the next frame of the same direction: a reorder.
            held[direction] = send
            return
          }
          if (typeof verdict === 'object') return void setTimeout(send, verdict.delayMs)
          send()
          if (verdict === 'duplicate') send()
          held[direction]?.()
          delete held[direction]
        }
      down.on('message', relay('toConductor', up))
      up.on('message', relay('toNode', down))
      down.on('close', () => up.close())
      up.on('close', (code) => down.close(code >= 4000 ? code : 1000))
      up.on('error', () => down.terminate())
      down.on('error', () => up.terminate())
    })
  }

  get url(): string {
    const address = this.server.address()
    if (typeof address !== 'object' || !address) throw new Error('proxy is not listening')
    return `ws://127.0.0.1:${address.port}/v1/ws`
  }

  close(): void {
    for (const client of this.server.clients) client.terminate()
    this.server.close()
  }
}

/** TCP listeners and UDP sockets of a process, from the OS. */
export function listeningSockets(pid: number): string[] {
  // lsof prints a header line, and exits 1 when nothing matches.
  const lsof = spawnSync('lsof', ['-nP', '-a', '-p', String(pid), '-i', '-sTCP:LISTEN'], {
    encoding: 'utf8',
  })
  if (!lsof.error) return lsof.stdout.split('\n').slice(1).filter(Boolean)
  const ss = spawnSync('ss', ['-Hlntup'], { encoding: 'utf8' })
  if (ss.error) throw new Error('the socket check needs lsof or ss')
  return ss.stdout.split('\n').filter((line) => line.includes(`pid=${pid},`))
}

/**
 * Opens a sign-in link the way a browser does (PLAN 5.20): the link shows a Continue page, and
 * its form post (with the cookie the page set) signs in. Returns the post's response.
 */
export async function openLink(link: string): Promise<Response> {
  const page = await fetch(link, { redirect: 'manual' })
  if (page.status !== 200) return page
  const html = await page.text()
  const field = (name: string) =>
    new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1] as string
  const nonce = (page.headers.get('set-cookie') ?? '').split(';')[0] as string
  return fetch(new URL('/login', link), {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: nonce },
    body: new URLSearchParams({ token: field('token'), nonce: field('nonce') }),
  })
}

import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { delimiter, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  type BotEvent,
  type BotHandle,
  type ProviderAdapter,
  type StartSpec,
  type WorkerCredential,
  type WriteRoute,
  workerInstructions,
} from '@fleetmind/adapter-sdk'
import { type McpToolSpec, Redactor, setLongTimeout, socketDir } from '@fleetmind/core'
import {
  checkConnection,
  checkModel,
  checkScope,
  checkSpawn,
  type InstructionOf,
  type NodeFrameOf,
  pathWithin,
  policyAllowsAccount,
  policyAllowsSkill,
  type SandboxKind,
  type Scope,
  type WorkerEvent,
  type WorkerSettings,
} from '@fleetmind/protocol'
import { type NodeAgent, Refusal } from './agent.js'
import type { WatchedWorker } from './artifacts.js'
import { Bridge, type BridgeSpec } from './bridge.js'
import { readFullControl } from './full-control.js'
import { type OpenConnection, openClient, WorkerGateway } from './gateway.js'
import { runLogin } from './login.js'
import { listIssues, type QueueItem, readChecklist } from './queue.js'
import { browserToken } from './readiness.js'
import {
  detectSandbox,
  hiddenPaths,
  type SandboxMode,
  sandboxArgv,
  sandboxUnavailable,
} from './sandbox.js'
import { scanSkills, skillsDir } from './skills.js'

/**
 * Names a scope may not set: they decide what runs, where the worker's files live, which TLS
 * certificates the CLI trusts (`NODE_EXTRA_CA_CERTS`, `SSL_CERT_*`), which commands git runs (`GIT_*`:
 * `GIT_CONFIG_*` can set `core.fsmonitor`) and which SSH agent it reaches (decision 417).
 */
const RESERVED_ENV =
  /^(PATH|HOME|TMPDIR|SHELL|USER|LOGNAME|IFS|ENV|BASH_ENV|NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|SSL_CERT_.*|GIT_.*|SSH_AUTH_SOCK|SSH_ASKPASS.*|LD_.*|DYLD_.*|CLAUDE_.*|ANTHROPIC_.*|FLEETMIND_.*)$/i

/** The context pack of a job, in its working directory. */
const CONTEXT_FILE = 'FLEETMIND_CONTEXT.md'

/** `Name <address>` as the variables git reads for the author and the committer. */
function gitIdentityEnv(identity: string | undefined): Record<string, string> {
  const [, name, email] = /^(.+) <([^<>]+)>$/.exec(identity ?? '') ?? []
  if (!name || !email) return {}
  return {
    GIT_AUTHOR_NAME: name,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_NAME: name,
    GIT_COMMITTER_EMAIL: email,
  }
}

/** The connection id of the operator's own browser (PLAN 5.29). */
const BROWSER_SERVER = 'browser'
const DESKTOP_VARS = ['DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']
const desktopEnv = (): Record<string, string> =>
  Object.fromEntries(
    DESKTOP_VARS.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])),
  )
const MAX_BUFFERED = 2000
const MAX_TEXT = 64 * 1024

interface Buffered {
  seq: number
  ts: number
  taskId: string
  event: WorkerEvent
}

interface Worker {
  id: string
  accountId: string
  adapter: ProviderAdapter
  /** Private to this worker; removed when it ends. */
  dir: string
  workdir: string
  profileDir: string
  credential?: WorkerCredential
  /** The credential changed (rotation): the next task starts a fresh agent session with it. */
  stale?: boolean
  mcp?: BridgeSpec
  /** Stands between this worker and its connections; every write passes its gate. */
  gateway?: WorkerGateway
  /** Wrappers for command-line writes, first on the worker's PATH. */
  bin?: string
  /** What the operator's settings say for this worker (PLAN 5.16, 5.17). */
  settings: WorkerSettings
  /** Where writes to each service go; told to the agent and enforced by the gate. */
  routes: WriteRoute[]
  /** Skills this worker loads: requested, installed here, and listed in this node's policy. */
  skills: Array<{ name: string; dir: string }>
  /** The context pack, relative to the working directory, when the conductor sent one. */
  contextFile?: string
  /** The bridge offers the tool for handoff notes: ask the agent for one. */
  handoff: boolean
  cpuSeconds?: number
  memoryMB?: number
  /** Armed once the worker is registered. */
  ttl?: { clear(): void }
  handle?: BotHandle
  /** The scope the current handle was started with. A different one restarts the handle. */
  scope?: Scope
  sessionRef?: string
  /** What the agent runs with; a change takes effect when the next turn starts (PLAN 5.18). */
  model?: string
  effort?: string
  /** `finished`: the task's last event went out; the adapter is only tidying up. */
  running?: { taskId: string; prompt: string; done: Promise<void>; finished: boolean }
  lastTaskId: string
  ending: boolean
}

export interface SupervisorOptions {
  adapters: ProviderAdapter[]
  /** PATH of worker processes. Defaults to the node agent's own. */
  path?: string
  /** How an agent starts the MCP bridge. Defaults to this program. */
  bridgeCommand?: string[]
  sandbox?: SandboxMode
  /** Programs a sandboxed worker must still be able to run (the provider CLI, Node itself). */
  sandboxKeep?: string[]
  /** The source-hosting CLI that lists issues for loops. Defaults to `gh` on the PATH. */
  ghCommand?: string[]
  /** The MCP server that drives the operator's browser (PLAN 5.29). Defaults to Playwright MCP. */
  browserCommand?: string[]
  /** Whether passwordless root works here. Defaults to `sudo -n true`; tests pass a stand-in. */
  elevated?: () => boolean
}

export const accountProfileDir = (stateDir: string, accountId: string, adapter: string): string =>
  join(stateDir, 'accounts', accountId, adapter)

/**
 * Starts, feeds, watches and removes workers (PLAN 5.2). Each worker has its own directories and
 * a scrubbed environment, and every instruction is checked against this node's copy of the
 * policy before anything runs.
 */
export class Supervisor {
  readonly redactor = new Redactor()
  private readonly adapters = new Map<string, ProviderAdapter>()
  private readonly workers = new Map<string, Worker>()
  /** Events not yet acknowledged by the conductor, per worker, kept after the worker is gone. */
  private readonly outbox = new Map<string, Buffered[]>()
  private readonly seqs = new Map<string, number>()
  private readonly root: string
  private readonly bridge: Bridge
  /** How this program is started again, for the bridge and the command-line wrappers. */
  private readonly bridgeCommand: string[]
  /** PATH of worker processes, before any wrapper is put in front of it. */
  private readonly basePath: string
  private readonly sandboxMode: SandboxMode
  /** The sandbox this host can run, verified by starting a process in it. */
  readonly sandbox: SandboxKind
  private readonly hidden: string[]
  /** The artifact registry (PLAN 5.12) watches each worker's output directory; set by createNode. */
  artifactHooks: { started(worker: WatchedWorker): void; ending(workerId: string): void } = {
    started: () => {},
    ending: () => {},
  }

  constructor(
    private readonly agent: NodeAgent,
    private readonly options: SupervisorOptions,
  ) {
    for (const adapter of options.adapters) this.adapters.set(adapter.id, adapter)
    this.root = join(agent.state.dir, 'workers')
    this.reapLeftovers()
    const bridgeCommand = options.bridgeCommand ?? [process.execPath, process.argv[1] ?? '']
    this.bridgeCommand = bridgeCommand
    this.basePath = options.path ?? process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'
    this.bridge = new Bridge(agent, bridgeCommand)
    this.sandboxMode = options.sandbox ?? 'auto'
    this.sandbox = detectSandbox(this.sandboxMode)
    const missing = sandboxUnavailable(this.sandboxMode)
    // Said at start, not only in what the node reports: an operator who installed one must see why it is unused.
    if (missing) agent.log.warn('no sandbox: workers run unconfined', { reason: missing })
    this.hidden = hiddenPaths(agent.state.dir, socketDir(), [
      ...bridgeCommand,
      ...(options.sandboxKeep ?? []),
    ])

    agent.describe = () => ({
      runningWorkers: this.workers.size,
      sandbox: this.sandbox,
      adapters: [...this.adapters.keys()],
    })
    agent.inventory = () => ({
      workers: [...this.workers.values()].map((worker) => ({
        workerId: worker.id,
        busy: worker.running !== undefined,
        ...(worker.sessionRef ? { sessionRef: worker.sessionRef } : {}),
      })),
      transfers: [],
      artifacts: [],
    })
    agent.onConnected = () => this.resend()
    agent.onFrame('ack', (frame) => this.acknowledge(frame.workerId, frame.seq))
    agent.handle('worker.spawn', (instruction) => this.spawn(instruction))
    agent.handle('worker.task', (instruction) => this.task(instruction))
    agent.handle('worker.stop', async (instruction) => {
      const worker = this.workers.get(instruction.workerId)
      // Stopping a worker that is already gone is not an error: the result is the same.
      if (worker) await this.end(worker, 'stopped', instruction.reason, instruction.mode)
    })
    agent.handle('credential.push', (instruction) => {
      // Rotation: bound workers get the new credential and use it from their next task on.
      const value = agent.state.open(instruction.credential.sealed, instruction.accountId)
      this.redactor.add(value.toString('utf8'))
      for (const worker of this.workers.values()) {
        if (worker.accountId !== instruction.accountId || !worker.credential) continue
        worker.credential = { kind: instruction.credential.kind, value: value.toString('utf8') }
        worker.stale = true
      }
    })
    agent.handle('queue.poll', (instruction) => this.poll(instruction))
    agent.handle('account.login', (instruction) => this.login(instruction))
    agent.handle('account.loginCode', ({ accountId, code }) => {
      const submit = this.loginInputs.get(accountId)
      if (!submit?.(code)) throw new Refusal('no_login', 'no sign-in is waiting for a code here')
    })
    agent.handle('connection.test', (instruction) => this.testConnection(instruction))
    agent.handle('credential.wipe', async (instruction) => {
      // Revocation: every worker bound to the account stops, and its credential with it.
      const bound = [...this.workers.values()].filter((w) => w.accountId === instruction.accountId)
      await Promise.all(bound.map((w) => this.end(w, 'stopped', 'credential revoked', 'kill')))
    })
  }

  get size(): number {
    return this.workers.size
  }

  adapter(id: string): ProviderAdapter {
    const adapter = this.adapters.get(id)
    if (!adapter) throw new Error(`no ${id} adapter on this node`)
    return adapter
  }

  /** Stops every worker. Used when the node agent shuts down or is removed. */
  async stopAll(reason: string): Promise<void> {
    await Promise.all([...this.workers.values()].map((w) => this.end(w, 'stopped', reason, 'kill')))
  }

  // --- instructions ---------------------------------------------------------------------------

  private readonly logins = new Set<string>()
  private readonly loginInputs = new Map<string, (code: string) => boolean>()

  /**
   * Starts the provider's sign-in for a node-login account, if this node's policy allows the
   * account and its adapter. Returns at once; `login.status` frames say how it goes.
   */
  private login(instruction: InstructionOf<'account.login'>): void {
    const { accountId } = instruction
    const policy = this.agent.state.policy
    const allowed = policyAllowsAccount(policy, accountId)
    if (!allowed.ok) throw new Refusal(allowed.rule, allowed.message)
    if (!policy?.master.adapters.includes(instruction.adapter)) {
      throw new Refusal(
        'adapter_not_allowed',
        `this node's policy does not allow ${instruction.adapter}`,
      )
    }
    const adapter = this.adapters.get(instruction.adapter)
    if (!adapter) throw new Refusal('adapter_unavailable', `no ${instruction.adapter} on this node`)
    if (this.logins.has(accountId))
      throw new Refusal('login_running', 'a sign-in is already running')
    this.logins.add(accountId)
    const profileDir = accountProfileDir(this.agent.state.dir, accountId, adapter.id)
    const report = (status: Omit<NodeFrameOf<'login.status'>, 't' | 'accountId'>) =>
      this.agent.send({ t: 'login.status', accountId, ...status })
    void runLogin({
      adapter,
      profileDir,
      path: this.basePath,
      report,
      onInput: (submit) => this.loginInputs.set(accountId, submit),
    })
      .then(async () => {
        const health = await adapter.checkProfile(profileDir)
        this.agent.send({ t: 'profile.health', accountId, ...health })
      })
      .catch((error) => this.agent.log.error('sign-in failed', { err: error }))
      .finally(() => {
        this.logins.delete(accountId)
        this.loginInputs.delete(accountId)
      })
  }

  /** The node's own policy decides which skills load, whatever the conductor asked for. */
  private skillsFor(requested: string[]): Array<{ name: string; dir: string }> {
    const policy = this.agent.state.policy
    const installed = new Set(scanSkills(this.agent.state.dir).map((skill) => skill.name))
    return requested
      .filter((name) => installed.has(name) && policyAllowsSkill(policy, name))
      .map((name) => ({ name, dir: join(skillsDir(this.agent.state.dir), name) }))
  }

  private async spawn(instruction: InstructionOf<'worker.spawn'>): Promise<void> {
    const { workerId, accountId } = instruction
    if (this.workers.has(workerId))
      throw new Refusal('duplicate_worker', 'this worker already exists')
    // The node's own copy of the signed policy decides, whatever the conductor asked for.
    const verdict = checkSpawn(this.agent.state.policy, {
      accountId,
      adapter: instruction.adapter,
      runningWorkers: this.workers.size,
      deliversCredential: instruction.credential !== undefined,
    })
    if (!verdict.ok) throw new Refusal(verdict.rule, verdict.message)
    const model = checkModel(this.agent.state.policy, instruction.model)
    if (!model.ok) throw new Refusal(model.rule, model.message)
    if (this.sandboxMode === 'required' && this.sandbox === 'none') {
      throw new Refusal('sandbox_required', 'this node only runs workers inside a sandbox')
    }
    const adapter = this.adapters.get(instruction.adapter)
    if (!adapter) throw new Refusal('adapter_unavailable', `no ${instruction.adapter} on this node`)
    // Connections: this node's policy must list each one, whatever the conductor sent.
    const connections: OpenConnection[] = []
    for (const spec of instruction.connections) {
      const allowed = checkConnection(this.agent.state.policy, spec)
      if (!allowed.ok) throw new Refusal(allowed.rule, allowed.message)
      const secrets: Record<string, string> = {}
      for (const [key, sealed] of Object.entries(spec.secrets)) {
        const binding = `${workerId}:connection:${spec.id}:${key}`
        secrets[key] = this.agent.state.open(sealed, binding).toString('utf8')
        this.redactor.add(secrets[key])
      }
      connections.push({ spec, secrets })
    }

    const dir = join(this.root, workerId)
    let credential: WorkerCredential | undefined
    let profileDir = accountProfileDir(this.agent.state.dir, accountId, adapter.id)
    if (instruction.credential) {
      // A delivered credential stays in memory. Its profile directory dies with the worker.
      const value = this.agent.state.open(instruction.credential.sealed, workerId).toString('utf8')
      this.redactor.add(value)
      credential = { kind: instruction.credential.kind, value }
      profileDir = join(dir, 'profile')
    } else {
      mkdirSync(profileDir, { recursive: true, mode: 0o700 })
      const health = await adapter.checkProfile(profileDir)
      this.agent.send({ t: 'profile.health', accountId, ...health })
      if (!health.loggedIn) {
        throw new Refusal(
          'not_logged_in',
          `account ${accountId} is not logged in on this node; run: fleetmind-node login ${accountId}`,
        )
      }
    }
    const worker: Worker = {
      id: workerId,
      accountId,
      adapter,
      dir,
      workdir: join(dir, 'work'),
      profileDir,
      credential,
      settings: instruction.settings,
      skills: this.skillsFor(instruction.skills),
      routes: [],
      handoff: instruction.mcp?.tools.some((tool) => tool.name === 'capture') ?? false,
      cpuSeconds: instruction.limits.cpuSeconds,
      memoryMB: instruction.limits.memoryMB,
      lastTaskId: workerId,
      ending: false,
      model: instruction.model,
      effort: instruction.effort,
    }
    try {
      for (const sub of ['work', 'work/out', 'home', 'tmp', 'profile']) {
        mkdirSync(join(dir, sub), { recursive: true, mode: 0o700 })
      }
      this.equip(worker, instruction, connections)
    } catch (error) {
      // Nothing of a worker that never started stays: no directory, server or socket.
      worker.gateway?.close()
      this.bridge.close(workerId)
      rmSync(dir, { recursive: true, force: true })
      throw error
    }
    this.workers.set(workerId, worker)
    // Wall-clock limit: enforced here, whatever happens to the connection.
    worker.ttl = setLongTimeout(
      () => void this.end(worker, 'expired', 'time to live reached', 'kill'),
      instruction.ttlSeconds * 1000,
    )
    this.artifactHooks.started({
      workerId,
      accountId,
      outDir: join(dir, 'work', 'out'),
      classification: instruction.classification,
      rule: instruction.artifactRule,
      taskId: () => worker.lastTaskId,
    })
    this.agent.sendMetrics()
  }

  /** The context pack, the gateway with its wrappers, and the MCP bridge of a new worker. */
  private equip(
    worker: Worker,
    instruction: InstructionOf<'worker.spawn'>,
    connections: OpenConnection[],
  ): void {
    const { id: workerId, dir } = worker
    if (instruction.contextPack) {
      // Read-only context for the job (PLAN 5.13); the agent is told where it is.
      worker.contextFile = CONTEXT_FILE
      writeFileSync(join(worker.workdir, CONTEXT_FILE), instruction.contextPack, { mode: 0o444 })
    }
    const gateway = new WorkerGateway({
      dir,
      settings: instruction.settings,
      connections,
      path: this.basePath,
      self: this.bridgeCommand,
      scopeSecrets: () => worker.scope?.secrets ?? [],
      holdsSecret: (text) => this.redactor.matches(text),
      learnSecret: (value) => this.redactor.add(value),
      emit: (event) => this.emit(worker, worker.running?.taskId ?? worker.lastTaskId, event),
    })
    worker.gateway = gateway
    worker.routes = gateway.routes()
    worker.bin = gateway.installWrappers(this.bridge.socketPath(workerId))
    // One MCP server for the agent: the conductor's tools and the connections behind it.
    const { token = '', tools = [] } = instruction.mcp ?? {}
    worker.mcp = this.bridge.open(workerId, token, tools, gateway)
  }

  private async task(instruction: InstructionOf<'worker.task'>): Promise<void> {
    const worker = this.workers.get(instruction.workerId)
    if (!worker || worker.ending) throw new Refusal('unknown_worker', 'no such worker on this node')
    const { taskId, prompt } = instruction
    const policy = this.agent.state.policy
    const verdict = checkScope(policy, instruction.scope)
    if (!verdict.ok) throw new Refusal(verdict.rule, verdict.message)
    const model = checkModel(policy, instruction.model)
    if (!model.ok) throw new Refusal(model.rule, model.message)
    if (instruction.model !== worker.model || instruction.effort !== worker.effort) {
      // A new model or effort: the next start is a fresh process on the same session.
      worker.model = instruction.model
      worker.effort = instruction.effort
      worker.stale = true
    }
    // Without a boundary outside the model's reach, nothing runs with permission checks off.
    if (instruction.scope.tier === 'bypass' && this.sandbox === 'none' && !this.fullControl()) {
      throw new Refusal(
        'sandbox_required',
        'the bypass tier needs a sandbox this node does not have',
      )
    }
    // The settings must be exactly what this scope produces: nothing wider can ride along.
    let expected: Record<string, unknown>
    try {
      expected = worker.adapter.permissions(instruction.scope)
    } catch (error) {
      throw new Refusal('tool_not_allowed', (error as Error).message)
    }
    if (!isDeepStrictEqual(expected, instruction.permissions)) {
      throw new Refusal('permissions_mismatch', 'permission settings do not match the scope')
    }
    const scope = this.resolveScope(instruction.scope)
    const env = {
      ...this.environment(worker.dir, worker.id, instruction.scope, instruction.secrets),
      FLEETMIND_OUT: join(worker.workdir, 'out'),
      // `git.identity`: who the worker commits as, whatever the scope's variables say.
      ...gitIdentityEnv(worker.settings.gitIdentity),
      // The wrappers come first: a push or a pull request passes the node's gate.
      ...(worker.bin ? { PATH: `${worker.bin}${delimiter}${this.basePath}` } : {}),
    }

    this.repoServers(worker, scope, env)
    this.browserServer(worker)

    // The conductor may send the next task the moment it sees the last event of this one.
    if (worker.running?.finished) await worker.running.done
    // Its time to live may have run out meanwhile: it runs outside the instruction queue.
    if (worker.ending) throw new Refusal('unknown_worker', 'no such worker on this node')
    if (worker.running) {
      if (!instruction.followUp) throw new Refusal('busy', 'the worker is running another task')
      const inPlace = await this.followUp(worker, taskId, prompt, scope, env)
      // A correction that went into the running task has nothing separate to run.
      if (inPlace) this.emit(worker, taskId, { type: 'done', ok: true, delivered: true })
      return
    }
    await this.startHandle(worker, scope, env, instruction.resume ?? worker.sessionRef)
    this.run(worker, taskId, prompt)
  }

  /**
   * The operator's own logged-in browser (PLAN 5.29), when this node's policy names `browser`
   * under `master.connections` and the operator gave the node the extension's token. The token
   * stays on this node: it is read here and only the server's environment holds it.
   */
  private browserServer(worker: Worker): void {
    const allowed = this.agent.state.policy?.master.connections.includes(BROWSER_SERVER)
    const token = browserToken(this.agent.probe.dir)
    const gateway = worker.gateway
    if (!allowed || !token || !gateway || gateway.has(BROWSER_SERVER)) return
    gateway.add({
      spec: {
        id: BROWSER_SERVER,
        service: BROWSER_SERVER,
        brandsOutput: 'no',
        config: {
          kind: 'mcp-stdio',
          command: this.options.browserCommand ?? [
            'npx',
            '-y',
            '@playwright/mcp@latest',
            '--extension',
          ],
          env: {
            npm_config_cache: join(this.agent.state.dir, 'npm-cache'),
            // The server opens the operator's Chrome: its profile is found from the real home,
            // and on Linux it needs the desktop session to show a window.
            HOME: this.agent.probe.home,
            ...desktopEnv(),
          },
          secretEnv: {},
        },
        secrets: {},
      },
      secrets: { PLAYWRIGHT_MCP_EXTENSION_TOKEN: token },
    })
    this.agent.state.audit('connection.browser', { worker: worker.id })
  }

  /**
   * MCP servers a repository declares in `.mcp.json` (PLAN 5.15). They are ignored unless this
   * node's policy names them (`repo:<name>` under `master.connections`), and then they run as
   * confined as the worker is: the file is the repository's, so it earns no more trust.
   */
  private repoServers(worker: Worker, scope: Scope, env: Record<string, string>): void {
    const named = (this.agent.state.policy?.master.connections ?? [])
      .filter((id) => id.startsWith('repo:'))
      .map((id) => id.slice(5))
    const gateway = worker.gateway
    if (named.length === 0 || !gateway) return
    for (const root of scope.fsRoots) {
      let declared: Record<string, { command?: unknown; args?: unknown }>
      try {
        declared = JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8')).mcpServers ?? {}
      } catch {
        continue
      }
      for (const [name, server] of Object.entries(declared)) {
        const usable = /^[a-z0-9][a-z0-9-]{0,62}$/.test(name) && typeof server?.command === 'string'
        if (!usable || !named.includes(name) || gateway.has(name)) continue
        const args = Array.isArray(server.args) ? server.args.map(String) : []
        const command = sandboxArgv(this.sandbox, this.sandboxPaths(worker, scope), [
          server.command as string,
          ...args,
        ])
        gateway.add({
          // Nothing is known about how it writes, so it is read-only while attribution is omitted.
          spec: {
            id: name,
            service: name,
            brandsOutput: 'unknown',
            config: { kind: 'mcp-stdio', command, env: {}, secretEnv: {} },
            secrets: {},
          },
          secrets: {},
          confined: { cwd: root, env },
        })
        this.agent.state.audit('connection.repo', { worker: worker.id, server: name })
      }
    }
  }

  /**
   * Delivers a correction to a busy worker (PLAN 5.0): into the running task when the adapter
   * can take input mid-task (returns true), otherwise by interrupting at a safe point and
   * resuming the same session with the new instruction (returns false).
   */
  private async followUp(
    worker: Worker,
    taskId: string,
    prompt: string,
    scope: Scope,
    env: Record<string, string>,
  ): Promise<boolean> {
    const { adapter, handle, running } = worker
    if (!handle || !running) return false
    // A grant changed what the worker may have: only a new process picks that up.
    const unchanged =
      isDeepStrictEqual(worker.scope, scope) && isDeepStrictEqual(this.lastEnv.get(worker.id), env)
    if (unchanged && adapter.capabilities().midTaskInput && adapter.input) {
      await adapter.input(handle, prompt)
      return true
    }
    const resume = handle.sessionRef ?? worker.sessionRef
    await adapter.stop(handle, 'graceful')
    await running.done
    worker.handle = undefined
    if (worker.ending) return false
    // With no session to resume yet, the correction rides along with the original task.
    const text = resume ? prompt : `${running.prompt}\n\n[Correction from the operator]\n${prompt}`
    await this.startHandle(worker, scope, env, resume)
    this.run(worker, taskId, text)
    return false
  }

  private readonly lastEnv = new Map<string, Record<string, string>>()

  private async startHandle(
    worker: Worker,
    scope: Scope,
    env: Record<string, string>,
    resume: string | undefined,
  ): Promise<void> {
    const same = isDeepStrictEqual(worker.scope, scope) && !worker.stale
    if (worker.handle && same && isDeepStrictEqual(this.lastEnv.get(worker.id), env)) return
    worker.stale = false
    if (worker.handle) await worker.adapter.stop(worker.handle, 'kill')
    const pidFile = join(worker.dir, 'task.pid')
    const limit = worker.cpuSeconds ? `ulimit -t ${worker.cpuSeconds}; ` : ''
    const memory = worker.memoryMB ? memoryLimit(worker.memoryMB) : []
    const spec: StartSpec = {
      workerId: worker.id,
      workdir: worker.workdir,
      profileDir: worker.profileDir,
      privateDir: worker.dir,
      env,
      scope,
      // Recomputed for the resolved paths: the worker's HOME is private, so `~` would not do.
      permissions: worker.adapter.permissions(scope),
      instructions: workerInstructions({
        omitAi: worker.settings.omitAi,
        routes: worker.routes,
        contextFile: worker.contextFile,
        outDir: 'out',
        handoff: worker.handoff,
        chatLanguage: worker.settings.chatLanguage,
        outputLanguage: worker.settings.outputLanguage,
      }),
      // The provider's own attribution switches, where it has any (PLAN 5.17).
      omitAttribution: worker.settings.omitAi,
      skills: worker.skills,
      credential: worker.credential,
      mcp: worker.mcp,
      model: worker.model,
      effort: worker.effort,
      resume,
      // The shell records its pid and then becomes the agent, so a restarted node agent can
      // find and stop what an earlier one left behind.
      wrap: (argv) => [
        ...memory,
        '/bin/sh',
        '-c',
        `echo $$ > "$0"; ${limit}exec "$@"`,
        pidFile,
        ...sandboxArgv(this.sandboxFor(scope), this.sandboxPaths(worker, scope), argv),
      ],
    }
    const handle = await worker.adapter.start(spec)
    if (worker.ending) {
      // Ended while it started: the stop did not see this process, so it goes now.
      await worker.adapter.stop(handle, 'kill')
      throw new Refusal('unknown_worker', 'no such worker on this node')
    }
    worker.handle = handle
    worker.scope = scope
    this.lastEnv.set(worker.id, env)
  }

  /** The installer's full-control marker, written by a person on this machine with sudo. */
  private fullControl(): boolean {
    if (readFullControl(this.agent.state.dir)?.enabled !== true) return false
    // A sandboxed worker cannot see the state directory, but on a node without a sandbox any
    // worker could write the marker: there it counts only when the root it grants is real, so a
    // forged one opens nothing a worker could not already reach with `sudo`.
    if (this.sandbox !== 'none') return true
    return (this.options.elevated ?? sudoWorks)()
  }

  /**
   * A bypass worker on a full-control node runs outside the sandbox: the operator granted the
   * machine, root included, and bubblewrap's no-new-privileges flag would stop every `sudo`.
   */
  private sandboxFor(scope: Scope): SandboxKind {
    return scope.tier === 'bypass' && this.fullControl() ? 'none' : this.sandbox
  }

  /** What a sandboxed worker may see and write: its own places, and the roots of its scope. */
  private sandboxPaths(worker: Worker, scope: Scope) {
    const socket = this.bridge.socketOf(worker.id)
    return {
      hidden: this.hidden,
      own: [worker.dir, worker.profileDir, ...(socket ? [socket] : [])],
      roots: scope.fsRoots,
      writableRoots: scope.tier !== 'strict',
    }
  }

  /** Expands `~`, follows symlinks, and makes sure the result is still inside a policy root. */
  private resolveScope(scope: Scope): Scope {
    const home = homedir()
    const absolute = (path: string) => path.replace(/^~(?=\/|$)/, home)
    const real = (path: string) => {
      try {
        return realpathSync(absolute(path))
      } catch {
        throw new Refusal('fs_root_missing', `path ${path} does not exist on this node`)
      }
    }
    const allowed = (this.agent.state.policy?.master.fsRoots ?? []).flatMap((root) => {
      try {
        return [realpathSync(absolute(root))]
      } catch {
        return []
      }
    })
    const fsRoots = scope.fsRoots.map((root) => {
      const resolved = real(root)
      if (!allowed.some((base) => pathWithin(resolved, base))) {
        // A symlink inside an allowed root that points somewhere else.
        throw new Refusal('fs_root_outside_policy', `path ${root} leads outside the allowed roots`)
      }
      return resolved
    })
    return { ...scope, fsRoots }
  }

  /**
   * Test connection (PLAN 5.22): starts the connection's MCP server as a worker would get it,
   * lists its tools and stops it. Only a connection this node's own policy lists.
   */
  private async testConnection(
    instruction: InstructionOf<'connection.test'>,
  ): Promise<{ tools: McpToolSpec[] }> {
    const spec = instruction.connection
    const allowed = checkConnection(this.agent.state.policy, spec)
    if (!allowed.ok) throw new Refusal(allowed.rule, allowed.message)
    const secrets: Record<string, string> = {}
    for (const [key, sealed] of Object.entries(spec.secrets)) {
      secrets[key] = this.agent.state
        .open(sealed, `connection-test:${spec.id}:${key}`)
        .toString('utf8')
      this.redactor.add(secrets[key])
    }
    const dir = join(this.root, `test-${instruction.counter}`)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const client = openClient({ spec, secrets }, dir, this.basePath)
    if (!client) throw new Refusal('not_mcp', `${spec.id} is not an MCP server`)
    try {
      return { tools: (await client.tools()).slice(0, 500) }
    } catch (error) {
      throw new Refusal('connection_failed', this.redactor.redact((error as Error).message))
    } finally {
      client.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }

  /**
   * Reads a loop's queue (PLAN 5.14) with exactly what a worker of that loop would have: the
   * same policy checks, the same roots, the scope's secrets and none of this user's own logins.
   */
  private async poll(instruction: InstructionOf<'queue.poll'>): Promise<{ items: QueueItem[] }> {
    const policy = this.agent.state.policy
    if (!policy?.master.loops) {
      throw new Refusal('loops_disabled', 'the policy of this node does not allow loops')
    }
    const account = policyAllowsAccount(policy, instruction.accountId)
    if (!account.ok) throw new Refusal(account.rule, account.message)
    const verdict = checkScope(policy, instruction.scope)
    if (!verdict.ok) throw new Refusal(verdict.rule, verdict.message)
    const scope = this.resolveScope(instruction.scope)
    const { source } = instruction
    if (source.kind === 'checklist') return { items: readChecklist(source.path, scope.fsRoots) }
    const dir = join(this.agent.state.dir, 'queue')
    for (const sub of ['home', 'tmp']) mkdirSync(join(dir, sub), { recursive: true, mode: 0o700 })
    const env = this.environment(dir, 'queue.poll', instruction.scope, instruction.secrets)
    try {
      const command = this.options.ghCommand ?? ['gh']
      return { items: await listIssues(command, source, { cwd: join(dir, 'tmp'), env }) }
    } catch (error) {
      // The CLI's own error text may repeat what it was given.
      if (error instanceof Refusal)
        throw new Refusal(error.code, this.redactor.redact(error.message))
      throw error
    }
  }

  /**
   * The whole environment of a worker (or of a queue read): a fixed base, the scope's variables
   * and its secrets, each opened only when it was sealed for `binding`.
   */
  private environment(
    dir: string,
    binding: string,
    scope: Scope,
    secrets: Record<string, string>,
  ): Record<string, string> {
    const reserved = Object.keys({ ...scope.env, ...secrets }).find((name) =>
      RESERVED_ENV.test(name),
    )
    if (reserved) throw new Refusal('env_reserved', `${reserved} cannot be set for a worker`)
    const granted: Record<string, string> = {}
    for (const [name, sealed] of Object.entries(secrets)) {
      if (!scope.secrets.includes(name)) {
        throw new Refusal('secret_outside_scope', `secret ${name} is not in the worker's scope`)
      }
      const value = this.agent.state.open(sealed, `${binding}:${name}`).toString('utf8')
      this.redactor.add(value)
      granted[name] = value
    }
    const user = userInfo().username
    return {
      PATH: this.basePath,
      HOME: join(dir, 'home'),
      TMPDIR: join(dir, 'tmp'),
      LANG: process.env.LANG ?? 'C.UTF-8',
      TERM: 'dumb',
      SHELL: '/bin/sh',
      USER: user,
      LOGNAME: user,
      ...scope.env,
      ...granted,
    }
  }

  // --- running and ending ---------------------------------------------------------------------

  private run(worker: Worker, taskId: string, prompt: string): void {
    const handle = worker.handle
    if (!handle) return
    worker.lastTaskId = taskId
    const done = (async () => {
      let finished = false
      try {
        for await (const event of worker.adapter.send(handle, { taskId, prompt })) {
          if (event.type === 'done') {
            finished = true
            if (worker.running?.taskId === taskId) worker.running.finished = true
            worker.sessionRef = event.sessionRef ?? handle.sessionRef ?? worker.sessionRef
          }
          this.emit(worker, taskId, event)
        }
      } catch (error) {
        this.emit(worker, taskId, {
          type: 'error',
          code: 'adapter_failed',
          message: error instanceof Error ? error.message : String(error),
        })
      }
      if (!finished) this.emit(worker, taskId, { type: 'done', ok: false })
      if (worker.running?.taskId === taskId) worker.running = undefined
    })()
    worker.running = { taskId, prompt, done, finished: false }
  }

  private async end(
    worker: Worker,
    state: 'stopped' | 'failed' | 'expired',
    reason: string,
    mode: 'graceful' | 'kill',
  ): Promise<void> {
    if (worker.ending) return
    worker.ending = true
    worker.ttl?.clear()
    try {
      if (worker.handle) await worker.adapter.stop(worker.handle, mode)
      await worker.running?.done
    } catch (error) {
      this.agent.log.warn('stopping a worker failed', { worker: worker.id, err: error })
    }
    // What the worker produced is kept before its directory goes.
    try {
      this.artifactHooks.ending(worker.id)
    } catch (error) {
      this.agent.log.warn('registering artifacts failed', { worker: worker.id, err: error })
    }
    // Process, directories and credential all go: nothing of the worker stays on the node.
    worker.gateway?.close()
    this.bridge.close(worker.id)
    rmSync(worker.dir, { recursive: true, force: true })
    worker.credential = undefined
    this.lastEnv.delete(worker.id)
    this.workers.delete(worker.id)
    this.emit(worker, worker.lastTaskId, { type: 'ended', state, reason })
    this.agent.state.audit('worker.ended', { worker: worker.id, state, reason })
    this.agent.sendMetrics()
  }

  // --- events: numbered, redacted, kept until the conductor acknowledges them -------------------

  private emit(worker: Worker, taskId: string, event: BotEvent | WorkerEvent): void {
    const seq = (this.seqs.get(worker.id) ?? -1) + 1
    this.seqs.set(worker.id, seq)
    // Secret values this node released never leave it in worker output.
    const safe = this.redactor.redactDeep(event) as WorkerEvent
    if (typeof safe.text === 'string' && safe.text.length > MAX_TEXT) {
      safe.text = `${safe.text.slice(0, MAX_TEXT)}\n[truncated]`
    }
    const buffered = { seq, ts: Date.now(), taskId, event: safe }
    const queue = this.outbox.get(worker.id) ?? []
    queue.push(buffered)
    if (queue.length > MAX_BUFFERED) queue.shift()
    this.outbox.set(worker.id, queue)
    this.agent.send({ t: 'worker.event', workerId: worker.id, ...buffered })
  }

  private acknowledge(workerId: string, seq: number): void {
    const queue = (this.outbox.get(workerId) ?? []).filter((item) => item.seq > seq)
    if (queue.length > 0) {
      this.outbox.set(workerId, queue)
    } else {
      this.outbox.delete(workerId)
      if (!this.workers.has(workerId)) this.seqs.delete(workerId)
    }
  }

  private resend(): void {
    for (const [workerId, queue] of this.outbox) {
      for (const item of queue) this.agent.send({ t: 'worker.event', workerId, ...item })
    }
  }

  // --- leftovers of a node agent that died ----------------------------------------------------

  /** Stops processes and removes directories a previous run of the node agent left behind. */
  private reapLeftovers(): void {
    if (!existsSync(this.root)) return
    for (const name of readdirSync(this.root)) {
      const dir = join(this.root, name)
      const pidFile = join(dir, 'task.pid')
      if (existsSync(pidFile)) {
        const pid = Number(readFileSync(pidFile, 'utf8').trim())
        if (pid > 1 && startedNear(pid, statSync(pidFile).mtimeMs)) {
          try {
            process.kill(-pid, 'SIGKILL')
          } catch {
            // already gone
          }
        }
      }
      rmSync(dir, { recursive: true, force: true })
      this.agent.state.audit('worker.reaped', { worker: name })
    }
  }
}

let scopes: boolean | undefined

/**
 * Command prefix that runs a process under a memory cap, where the host can enforce one: a
 * systemd user scope (cgroup). Elsewhere it is empty and only CPU time and wall clock apply.
 */
export function memoryLimit(memoryMB: number): string[] {
  const prefix = ['systemd-run', '--user', '--scope', '--quiet', '--collect']
  if (scopes === undefined) {
    try {
      execFileSync(prefix[0] as string, [...prefix.slice(1), '-p', 'MemoryMax=64M', '/bin/true'], {
        stdio: 'ignore',
        timeout: 5000,
      })
      scopes = true
    } catch {
      scopes = false
    }
  }
  return scopes ? [...prefix, '-p', `MemoryMax=${memoryMB}M`, '-p', 'MemorySwapMax=0', '--'] : []
}

/**
 * True when process `pid` started within a few seconds of `whenMs`. The pid file was written
 * as the process started, so a different start time means the pid was reused by something else.
 */
function startedNear(pid: number, whenMs: number): boolean {
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' })
    const started = Date.parse(out.trim())
    return Number.isFinite(started) && Math.abs(started - whenMs) < 5000
  } catch {
    return false
  }
}

const sudoWorks = (): boolean =>
  spawnSync('sudo', ['-n', 'true'], { stdio: 'ignore', timeout: 5000 }).status === 0

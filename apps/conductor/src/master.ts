import { type ChildProcess, spawn } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import type { Server } from 'node:net'
import { join } from 'node:path'
import { languageLine, type WorkerCredential } from '@fleetmind/adapter-sdk'
import { type Logger, randomToken, serveMcp, setLongTimeout, socketDir } from '@fleetmind/core'
import type { Capabilities } from './capabilities.js'
import type { Chat } from './chat.js'
import type { Config } from './config.js'
import type { FromMaster, ToMaster, TriageJob } from './master-child.js'
import { r } from './replies.js'
import type { ChatRow, OperatorRow, Store } from './store.js'
import type { Threads } from './threads.js'

export interface MasterTiming {
  /** Hard limit of one triage step (PLAN 5.0, `chat.triageTimeoutSeconds`). */
  triageTimeoutMs: number
  /** How often the master process reports that it is alive. */
  heartbeatMs: number
  /** A master silent for this long counts as hung and is replaced. */
  heartbeatTimeoutMs: number
  restartBaseMs: number
  restartMaxMs: number
  /** Triage steps that may run at once. */
  concurrency: number
}

export const defaultMasterTiming: MasterTiming = {
  triageTimeoutMs: 20_000,
  heartbeatMs: 5_000,
  heartbeatTimeoutMs: 30_000,
  restartBaseMs: 500,
  restartMaxMs: 30_000,
  concurrency: 2,
}

export interface MasterDeps {
  /** The global `chat.language` and `output.language` (PLAN 5.20). */
  languages?: () => [string, string]
  store: Store
  config: Config
  chat: Chat
  threads: Threads
  capabilities: Capabilities
  log: Logger
  timing: MasterTiming
  /** Starts the master process: this program with `master-child`. */
  childCommand: string[]
  /** How the agent CLI starts the stdio side of the MCP bridge. */
  bridgeCommand: string[]
  /** The credential of the master's account, when the conductor holds one. */
  credential(accountId: string): WorkerCredential | undefined
  /** The master's model and effort for the next step (PLAN 5.18); none: the account's own. */
  pair?: () => { model: string | null; effort: string | null }
  /** Marks the master's account as limited until the given time. */
  limitAccount(accountId: string, until: number): void
}

const INSTRUCTIONS = [
  'You are the master of a Fleetmind install: the one agent the operator talks to.',
  'You only triage. For each message, do one short step:',
  '- answer directly when it is a trivial question or a status lookup (use threads_status, nodes_list);',
  '- otherwise hand it to a thread with threads_open, giving a title and the full task. Never do the work yourself and never wait for a thread.',
  '- when only some machine, account or connection can do it and that may not be available now (a node offline or paused), use tasks_schedule instead: it is kept and retried until a capable node does it; tasks_status shows its attempts.',
  '- a correction or an addition to something already running goes to its thread with threads_route; "stop that" is threads_stop. If two threads fit equally, ask one short question instead of guessing.',
  'You cannot change policy, settings or access. If more access is needed, use policy_propose or access_request: the operator decides.',
  'Reply in one or two sentences, naming the thread tag when you opened or changed one.',
].join('\n')

const NO_MASTER = r('master.none')
const DEFAULT_LIMIT_MS = 5 * 60_000

interface Inflight {
  timer: NodeJS.Timeout
  server: Server
  socket: string
}

/**
 * Supervises the master process and feeds it triage steps (PLAN 5.0). The queue is the stored
 * chat messages, not this object: a message leaves it only when its reply is stored. A master
 * that crashes, hangs, takes too long or is out of quota never silences the chat.
 */
export class Master {
  private child?: ChildProcess
  private ready = false
  private stopped = true
  private restarts = 0
  private lastBeat = 0
  private readonly queue: string[] = []
  private readonly inflight = new Map<string, Inflight>()
  /** How many master crashes each message was in flight for. */
  private readonly crashes = new Map<string, number>()
  private watchdog?: NodeJS.Timeout
  private resume?: { clear(): void }
  private readonly dir: string

  /** Read at every step, so a changed `chat.triageTimeoutSeconds` applies to the next message. */
  get timing(): MasterTiming {
    return this.deps.timing
  }

  constructor(private readonly deps: MasterDeps) {
    this.dir = join(deps.config.conductor.dataDir, 'master')
  }

  get account(): string {
    return this.deps.config.master.account
  }

  /** The model the provider last said the master ran, when it says (PLAN 5.18). */
  observedModel: string | undefined

  private modelArgs(): { model?: string; effort?: string } {
    const { model, effort } = this.deps.pair?.() ?? {
      model: this.deps.config.master.model || null,
      effort: this.deps.config.master.effort || null,
    }
    return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
  }

  /** The process id of the master, for supervision tests and `status`. */
  get pid(): number | undefined {
    const child = this.child
    return child && child.exitCode === null && child.signalCode === null ? child.pid : undefined
  }

  get available(): boolean {
    return this.ready && this.unavailableUntil() <= this.deps.store.now()
  }

  private unavailableUntil(): number {
    return this.deps.store.master().unavailable_until ?? 0
  }

  start(): void {
    this.stopped = false
    if (!this.account) {
      this.deps.store.setMaster({ state: 'off', account_id: null })
      return
    }
    for (const sub of ['work', 'home', 'profile']) {
      mkdirSync(join(this.dir, sub), { recursive: true, mode: 0o700 })
    }
    this.deps.store.setMaster({ account_id: this.account })
    this.spawnChild()
    this.watchdog = setInterval(() => this.watch(), Math.min(1000, this.deps.timing.heartbeatMs))
    this.watchdog.unref()
    const until = this.unavailableUntil()
    if (until > this.deps.store.now()) this.wakeAt(until)
  }

  async stop(): Promise<void> {
    this.stopped = true
    clearInterval(this.watchdog)
    this.resume?.clear()
    for (const id of [...this.inflight.keys()]) this.release(id)
    const child = this.child
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve())
        child.kill('SIGKILL')
      })
    }
  }

  /** A message for the master. It is already stored; this only schedules its triage. */
  enqueue(message: ChatRow): void {
    if (!this.account) {
      this.deps.chat.reply(message, NO_MASTER, 'triaged')
      return
    }
    if (!this.queue.includes(message.id) && !this.inflight.has(message.id)) {
      this.queue.push(message.id)
    }
    this.pump()
  }

  // --- the process ------------------------------------------------------------------------------

  private spawnChild(): void {
    const [command, ...args] = this.deps.childCommand
    const child = spawn(command as string, args, {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: {
        PATH: process.env.PATH ?? '',
        FLEETMIND_MASTER_COMMAND: JSON.stringify(this.deps.config.adapters.claudeCode.command),
        FLEETMIND_MASTER_HEARTBEAT_MS: String(this.deps.timing.heartbeatMs),
      },
    })
    this.child = child
    this.ready = false
    this.lastBeat = Date.now()
    this.deps.store.setMaster({ state: 'starting' })
    child.stderr?.on('data', (chunk: Buffer) =>
      this.deps.log.warn('master process', { stderr: chunk.toString('utf8').slice(0, 500) }),
    )
    child.on('message', (message: FromMaster) => this.onMessage(child, message))
    child.once('exit', (code, signal) => this.onExit(child, code, signal))
    // Not `once`: a send on a channel that just closed also emits one, and an unheard error
    // would end the conductor. The exit that follows re-queues what was in flight.
    child.on('error', (error) => this.deps.log.error('master process error', { err: error }))
  }

  private onMessage(child: ChildProcess, message: FromMaster): void {
    if (child !== this.child) return
    this.lastBeat = Date.now()
    if (message.t === 'ready') {
      this.ready = true
      const limited = this.unavailableUntil() > this.deps.store.now()
      this.deps.store.setMaster({
        state: limited ? 'limited' : 'ready',
        last_heartbeat_at: this.deps.store.now(),
      })
      this.pump()
    } else if (message.t === 'heartbeat') {
      this.deps.store.setMaster({ last_heartbeat_at: this.deps.store.now() })
    } else if (message.t === 'done') {
      this.onDone(message)
    }
  }

  /** A master that stops reporting is hung: it is killed, and `onExit` starts another. */
  private watch(): void {
    const child = this.child
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    if (Date.now() - this.lastBeat < this.deps.timing.heartbeatTimeoutMs) return
    this.deps.store.audit('conductor', 'master.hung', null, { pid: child.pid })
    this.deps.log.error('the master stopped reporting; replacing it')
    child.kill('SIGKILL')
  }

  private onExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (child !== this.child) return
    this.ready = false
    // Whatever it was triaging goes back to the front of the queue, in order. A message that was
    // in flight through three crashes may be what crashes it: it is handled in a thread instead,
    // so it cannot keep the master down.
    const interrupted = [...this.inflight.keys()]
    const retry: string[] = []
    for (const id of interrupted) {
      this.release(id)
      const crashes = (this.crashes.get(id) ?? 0) + 1
      this.crashes.set(id, crashes)
      const message = this.deps.store.chatMessage(id)
      if (crashes < 3 || message?.state !== 'received') retry.push(id)
      else {
        this.crashes.delete(id)
        this.deps.store.audit('conductor', 'master.triage_crashed', id)
        this.fallback(message, r('master.couldNotHandle'))
      }
    }
    this.queue.unshift(...retry)
    if (this.stopped) return
    this.restarts += 1
    this.deps.store.setMaster({
      state: 'restarting',
      restarts: this.deps.store.master().restarts + 1,
    })
    this.deps.store.audit('conductor', 'master.restarted', null, { code, signal })
    const { restartBaseMs, restartMaxMs } = this.deps.timing
    const delay = Math.min(restartMaxMs, restartBaseMs * 2 ** Math.min(this.restarts - 1, 10))
    const timer = setTimeout(() => {
      if (!this.stopped) this.spawnChild()
    }, delay)
    timer.unref()
  }

  // --- triage -----------------------------------------------------------------------------------

  private pump(): void {
    while (this.available && this.inflight.size < this.deps.timing.concurrency) {
      const id = this.queue.shift()
      if (!id) return
      this.triage(id)
    }
  }

  private triage(id: string): void {
    const { store, capabilities, timing } = this.deps
    const message = store.chatMessage(id)
    // Answered meanwhile (a restart re-queued it after its reply was stored): nothing to do.
    if (message?.state !== 'received') return
    const operator = store.operators().find((item) => item.id === message.operator_id)
    const text = store.text(message.body_ref) ?? ''
    const actor = {
      kind: 'master' as const,
      name: 'master',
      messageId: id,
      surface: message.surface,
      chatRef: message.chat_ref,
    }
    const socket = join(socketDir(), `m-${randomToken(6)}.sock`)
    const server = serveMcp(socket, {
      tools: () => capabilities.tools('master'),
      call: async (tool, args) => capabilities.call(actor, tool, args),
    })
    const timer = setTimeout(() => this.onTimeout(id), timing.triageTimeoutMs)
    timer.unref()
    this.inflight.set(id, { timer, server, socket })
    let credential: WorkerCredential | undefined
    try {
      credential = this.deps.credential(this.account)
    } catch (error) {
      // No usable account for the master: the request is still handled, in a thread.
      this.release(id)
      this.deps.log.error('the master has no usable account', { err: error })
      this.fallback(message, 'The master has no usable account')
      return
    }
    const [bridge, ...bridgeArgs] = this.deps.bridgeCommand
    const job: TriageJob = {
      t: 'triage',
      id,
      prompt: this.prompt(message, text, operator),
      instructions: `${INSTRUCTIONS}\n${languageLine(...(this.deps.languages?.() ?? []))}`,
      workdir: join(this.dir, 'work'),
      profileDir: join(this.dir, 'profile'),
      env: {
        PATH: process.env.PATH ?? '',
        HOME: join(this.dir, 'home'),
        LANG: process.env.LANG ?? 'C.UTF-8',
        TERM: 'dumb',
      },
      credential,
      mcp: {
        name: 'fleetmind',
        command: bridge as string,
        args: [...bridgeArgs, 'mcp-bridge', socket],
      },
      ...this.modelArgs(),
    }
    this.child?.send(job satisfies ToMaster)
  }

  /** What the master sees: the new message, the open threads, and the recent conversation. */
  private prompt(message: ChatRow, text: string, operator?: OperatorRow): string {
    const { store, threads } = this.deps
    const open = store
      .threads(['open', 'running', 'waiting_owner'])
      .map((thread) => `- ${threads.tag(thread)} "${thread.title}" (${thread.state})`)
    const recent = store
      .recentChat(message.chat_ref, 12)
      .filter((row) => row.id !== message.id && (row.state === 'triaged' || row.state === 'sent'))
      .map((row) => {
        const who = row.direction === 'in' ? 'operator' : 'you'
        return `${who}: ${(store.text(row.body_ref) ?? '').slice(0, 300)}`
      })
    return [
      `New message from the operator${operator ? '' : ' (unknown)'}:`,
      text,
      '',
      open.length > 0 ? `Open threads:\n${open.join('\n')}` : 'There are no open threads.',
      ...(recent.length > 0 ? ['', `Recent conversation:\n${recent.join('\n')}`] : []),
    ].join('\n')
  }

  private release(id: string): void {
    const entry = this.inflight.get(id)
    if (!entry) return
    clearTimeout(entry.timer)
    entry.server.close()
    rmSync(entry.socket, { force: true })
    this.inflight.delete(id)
  }

  private onDone(done: Extract<FromMaster, { t: 'done' }>): void {
    if (!this.inflight.has(done.id)) return
    this.release(done.id)
    this.crashes.delete(done.id)
    if (done.model) this.observedModel = done.model
    const { store, chat } = this.deps
    const message = store.chatMessage(done.id)
    if (message?.state === 'received') {
      if (done.limit) {
        this.limited(done.limit.resetAt)
        // Not answered yet: it waits in the queue until the limit resets.
        this.queue.unshift(done.id)
        return
      }
      if (done.ok) {
        const thread = store.threadByMessage(done.id)
        chat.reply(message, done.reply || r('master.done'), 'triaged', thread?.id)
      } else {
        // The step failed: the request is handled anyway, in a thread.
        this.fallback(message, r('master.couldNotHandle'))
      }
    }
    this.restarts = 0
    this.pump()
  }

  /** The hard timeout of PLAN 5.0: cancel the step, handle the message in a thread, say so once. */
  private onTimeout(id: string): void {
    if (!this.inflight.has(id)) return
    this.release(id)
    this.crashes.delete(id)
    this.child?.send({ t: 'cancel', id } satisfies ToMaster)
    const message = this.deps.store.chatMessage(id)
    this.deps.store.audit('conductor', 'master.triage_timeout', id)
    if (message?.state === 'received') this.fallback(message, r('master.tookTooLong'))
    this.pump()
  }

  private fallback(message: ChatRow, why: string): void {
    // The thread and the answer that names it are stored together.
    this.deps.store.tx(() => this.openFallback(message, why))
  }

  private openFallback(message: ChatRow, why: string): void {
    const { store, threads, chat } = this.deps
    // The step acted before it failed: a follow-up it delivered is not run again as a new task.
    const reached = store.threadByMessage(message.id) ? undefined : threads.reachedBy(message.id)
    if (reached) {
      const tag = threads.tag(reached)
      chat.reply(message, r('master.reachedThread', { why, tag }), 'triaged', reached.id)
      return
    }
    const text = store.text(message.body_ref) ?? ''
    const thread = threads.open(
      { title: text, prompt: text },
      {
        messageId: message.id,
        surface: message.surface,
        chatRef: message.chat_ref,
        actor: 'conductor',
      },
    )
    const tag = threads.tag(thread)
    const detail = thread.state === 'failed' ? r('master.cannotRun', { note: thread.note }) : ''
    chat.reply(message, r('master.openedThread', { why, tag, detail }).trim(), 'triaged', thread.id)
  }

  /** The master's account is out of quota: commands and threads go on, triage waits. */
  private limited(resetAt?: number): void {
    const { store, chat } = this.deps
    const until = resetAt ?? store.now() + DEFAULT_LIMIT_MS
    store.setMaster({ state: 'limited', unavailable_until: until })
    this.deps.limitAccount(this.account, until)
    store.audit('conductor', 'master.limited', this.account, { until })
    const time = new Date(until).toISOString().slice(11, 16)
    chat.notify(r('master.limited', { time }), `master:limited:${until}`)
    this.wakeAt(until)
  }

  private wakeAt(until: number): void {
    this.resume?.clear()
    this.resume = setLongTimeout(() => {
      this.deps.store.setMaster({
        state: this.ready ? 'ready' : 'starting',
        unavailable_until: null,
      })
      this.pump()
    }, until - this.deps.store.now())
  }
}

import type { McpToolSpec } from '@fleetmind/core'
import { Label, Tier } from '@fleetmind/protocol'
import { z } from 'zod'
import type { Accounts } from './accounts.js'
import type { Artifacts } from './artifacts.js'
import type { Cards } from './cards.js'
import type { Connections } from './connections.js'
import { type Context, contextCapabilities } from './context.js'
import type { PolicyEngine } from './engine.js'
import type { Hub } from './hub.js'
import { LoopInput, type Loops } from './loops.js'
import type { Policies } from './policies.js'
import type { Projects } from './projects.js'
import type { Readiness } from './readiness.js'
import { r } from './replies.js'
import type { ScheduledTasks } from './scheduled.js'
import { SETTINGS, type Settings } from './settings.js'
import type { Store } from './store.js'
import type { ThreadRequest, Threads } from './threads.js'
import type { WebChats } from './web-chat.js'
import type { Workers } from './workers.js'

/** Who is calling: the master during the triage of a message, or a worker through its bridge. */
export interface Actor {
  kind: 'master' | 'worker'
  /** `master` or `worker:<id>`: what the audit log shows. */
  name: string
  workerId?: string
  /** The chat message being triaged, and where its thread should report. */
  messageId?: string
  surface?: string
  chatRef?: string
}

export interface Capability {
  name: string
  description: string
  input: z.ZodType
  actors: Actor['kind'][]
  /**
   * Synchronous by design (PLAN 5.0): a capability records what was asked and returns a
   * handle. Anything that takes time (a spawn, an approval, a transfer) continues in a thread.
   */
  run(actor: Actor, args: never): unknown
}

const ThreadInput = z.strictObject({
  title: z.string().min(1).max(120).describe('A short name for the request'),
  prompt: z.string().min(1).describe('The full task for the worker, in plain language'),
  node: Label.optional().describe('Run on this node only'),
  account: Label.optional().describe('Run under this account only'),
  project: z.string().min(1).optional(),
  profile: Label.optional().describe(
    'A saved preset (account, tier, paths, nodes); the fields you give override it',
  ),
  tier: Tier.optional().describe('strict (read only, the default), edit or bypass'),
  fsRoots: z.array(z.string()).optional().describe('Extra paths on the node the worker needs'),
  network: z.array(z.string()).optional().describe('Hosts the worker needs to reach'),
  secrets: z.array(z.string()).optional().describe('Names of secrets the worker needs'),
  tools: z.array(z.string()).optional().describe('Provider tool rules, for example Bash(git *)'),
})

type Define = <S extends z.ZodType>(
  name: string,
  actors: Actor['kind'][],
  description: string,
  input: S,
  run: (actor: Actor, args: z.output<S>) => unknown,
) => Capability

const ScheduleInput = ThreadInput.omit({ profile: true }).extend({
  retryMinutes: z
    .number()
    .int()
    .min(5)
    .max(1440)
    .optional()
    .describe('Minutes between attempts while no capable node can take it (default 60)'),
  maxAttempts: z
    .number()
    .int()
    .min(1)
    .max(1000)
    .optional()
    .describe('Attempts before it gives up (default 168, a week of hourly tries)'),
})

const AccessInput = z.strictObject({
  kind: z.enum(['secret', 'fs_root', 'network', 'tier', 'connection', 'account', 'node']),
  name: z.string().min(1),
  reason: z.string().min(1),
})

/** A loop as the master asks for it: the scope fields sit next to the rest, as for a thread. */
const LoopStartInput = LoopInput.omit({ scope: true }).extend({
  tier: Tier.optional().describe('strict (read only, the default), edit or bypass'),
  fsRoots: z.array(z.string()).optional().describe('Paths on the node the workers need'),
  network: z.array(z.string()).optional().describe('Hosts the workers need to reach'),
  secrets: z.array(z.string()).optional().describe('Names of secrets the workers need'),
  tools: z.array(z.string()).optional().describe('Provider tool rules, for example Bash(git *)'),
})

export interface CapabilityDeps {
  store: Store
  hub: Hub
  policies: Policies
  accounts: Accounts
  workers: Workers
  threads: Threads
  loops: Loops
  engine: PolicyEngine
  settings: Settings
  connections: Connections
  projects?: Projects
  artifacts?: Artifacts
  context?: Context
  /** The web chats the master may act in on the operator's behalf (PLAN 5.18). */
  webChats?: WebChats
  /** Action cards the master may put in the chat (PLAN 5.25); only the operator submits them. */
  cards?: Cards
  /** Machine readiness and the human-only steps of workers (PLAN 5.29). */
  readiness?: Readiness
  scheduled?: ScheduledTasks
}

type Args = Record<string, unknown>

/**
 * What a master's triage step does that must not happen twice when the step runs again for the
 * same message (a crash, a usage limit; decision 409), keyed by what it acts on rather than its
 * exact words, since a step that runs again words its call differently.
 */
const ONCE: Record<string, (args: Args) => unknown> = {
  'threads.route': (args) => args.thread,
  'threads.send': (args) => args.thread,
  'workers.send': (args) => args.worker,
  'nodes.chat.send': (args) => [args.node, args.project],
  'loops.add': (args) => args.loop,
  'policy.propose': (args) => [args.node, args.account],
  'settings.propose': (args) => [args.key, args.node, args.project],
  'access.request': (args) => [args.worker, args.kind, args.name],
  'artifacts.move': (args) => [args.artifact, args.node],
  'ui.card': (args) => args.kind,
  capture: (args) => args.title,
}

/**
 * The fixed capability API (PLAN 5): the only way the master or a worker acts on the
 * conductor. Each call is checked by the services behind it; none of them edits policy.
 */
export class Capabilities {
  private readonly all: Capability[]

  constructor(private readonly deps: CapabilityDeps) {
    this.all = this.build()
  }

  list(kind: Actor['kind']): Capability[] {
    return this.all.filter((capability) => capability.actors.includes(kind))
  }

  /** The capabilities as MCP tools. Dots in names become underscores. */
  tools(kind: Actor['kind']): McpToolSpec[] {
    return this.list(kind).map((capability) => ({
      name: capability.name.replaceAll('.', '_'),
      description: capability.description,
      inputSchema: z.toJSONSchema(capability.input) as Record<string, unknown>,
    }))
  }

  /** Runs one capability. Errors come back as a tool result the agent can read. */
  call(actor: Actor, tool: string, args: unknown): { text: string; isError?: boolean } {
    const capability = this.list(actor.kind).find((c) => c.name.replaceAll('.', '_') === tool)
    if (!capability) {
      // Not in this caller's set: it does not exist for them.
      this.deps.store.audit(actor.name, 'capability.denied', tool, { reason: 'not_available' })
      return { text: `unknown tool ${tool}`, isError: true }
    }
    const parsed = capability.input.safeParse(args ?? {})
    if (!parsed.success) {
      return { text: `invalid arguments: ${parsed.error.issues[0]?.message}`, isError: true }
    }
    const onceKey = ONCE[capability.name]
    const once =
      actor.kind === 'master' && actor.messageId && onceKey
        ? JSON.stringify([capability.name, onceKey(parsed.data as Args)])
        : undefined
    if (once) {
      const done = this.deps.store
        .auditRows({ action: 'master.acted', about: [actor.messageId as string], limit: 200 })
        .map((row) => JSON.parse(row.detail_json) as { once: string; result: string })
        .find((detail) => detail.once === once)
      if (done) return { text: done.result }
    }
    try {
      const result = capability.run(actor, parsed.data as never)
      const text = typeof result === 'string' ? result : JSON.stringify(result)
      if (once) {
        this.deps.store.audit(actor.name, 'master.acted', actor.messageId as string, {
          once,
          result: text,
        })
      }
      return { text }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // A refused call is an attempt the operator may want to see (acceptance 5f and 8).
      this.deps.store.audit(actor.name, 'capability.refused', tool, { message })
      return { text: message, isError: true }
    }
  }

  /** Scheduled tasks (PLAN 5.30): work only some nodes can do, kept until one of them does it. */
  private scheduledCapabilities(define: Define, scheduled: ScheduledTasks): Capability[] {
    const find = (ref: string) => {
      const task = scheduled.find(ref)
      if (!task) throw new Error(r('scheduled.none', { ref }))
      return task
    }
    return [
      define(
        'tasks.schedule',
        ['master'],
        'Keeps a task that only some nodes can do (a machine, an account or a connection only they have) until one of them does it. The conductor asks every node which can, starts it as a thread as soon as one can take it, and while none can (offline, paused, busy) tries again every retryMinutes, recording each attempt. Name node when you know which machine must do it. Use threads.open for work any available node can start now.',
        ScheduleInput,
        (actor, args) => {
          const { title, prompt, node, account, project, retryMinutes, maxAttempts, ...scope } =
            args
          const task = scheduled.schedule(
            { title, prompt, node, account, project, scope, retryMinutes, maxAttempts },
            {
              messageId: actor.messageId,
              surface: actor.surface,
              chatRef: actor.chatRef,
              actor: actor.name,
            },
          )
          return scheduled.describe(task, true)
        },
      ),
      define(
        'tasks.status',
        ['master'],
        'Lists the scheduled tasks, or shows one with every attempt (when, which node, why it failed) and how it was solved.',
        z.strictObject({ task: z.string().optional() }),
        (_actor, args) =>
          args.task
            ? scheduled.describe(find(args.task), true)
            : this.deps.store.scheduledTasks().map((task) => scheduled.describe(task)),
      ),
      define(
        'tasks.cancel',
        ['master'],
        'Stops trying a scheduled task, and stops its thread if one is running.',
        z.strictObject({ task: z.string() }),
        (actor, args) => scheduled.cancel(find(args.task).id, actor.name),
      ),
    ]
  }

  private readinessCapabilities(
    define: <S extends z.ZodType>(
      name: string,
      actors: Actor['kind'][],
      description: string,
      input: S,
      run: (actor: Actor, args: z.output<S>) => unknown,
    ) => Capability,
    readiness: Readiness,
  ): Capability[] {
    return [
      define(
        'nodes.readiness',
        ['master'],
        "A node's last readiness report: starts at boot, never sleeps, its browser usable by agents. The operator fixes the rest with: node ready <node> fix.",
        z.strictObject({ node: Label }),
        (_actor, args) => {
          const node = this.deps.store.nodeByLabel(args.node)
          if (!node) throw new Error(`there is no node named ${args.node}`)
          return { node: node.label, items: readiness.items(node.id) }
        },
      ),
      define(
        'operator.needs',
        ['worker'],
        'Asks the operator for one step only a person can do here (a passkey, a two-factor tap, a CAPTCHA): they get one phone notification and a chat message. Say in one line what to do; then wait and try again.',
        z.strictObject({ what: z.string().min(1).max(300) }),
        (actor, args) => readiness.needs(actor.workerId as string, args.what),
      ),
    ]
  }

  private thread(ref: string) {
    const thread = this.deps.threads.find(ref)
    if (!thread) throw new Error(`there is no thread ${ref}`)
    return thread
  }

  /**
   * The master acting in a task chat or a node chat for the operator (PLAN 5.18). The same
   * paths as the operator's own messages, so the same policy applies; each act is audited and
   * shown in the target chat as the master's, with the operator's request it answers.
   */
  private reach(
    define: <S extends z.ZodType>(
      name: string,
      actors: Actor['kind'][],
      description: string,
      input: S,
      run: (actor: Actor, args: z.output<S>) => unknown,
    ) => Capability,
  ): Capability[] {
    const { store, threads, workers, webChats } = this.deps
    if (!webChats) return []
    const via = (actor: Actor) => ({ by: 'master' as const, request: actor.messageId })
    const acted = (
      actor: Actor,
      action: string,
      thread: ReturnType<Capabilities['thread']>,
      text: string,
      detail: Record<string, unknown> = {},
    ) => {
      store.audit(actor.name, action, thread.id, { request: actor.messageId, ...detail })
      const chat = webChats.chatOfThread(thread, actor.name)
      if (chat) webChats.note(chat, text, via(actor), thread.id)
    }
    const latestWorker = (thread: ReturnType<Capabilities['thread']>) =>
      store
        .threadWorkers(thread.id)
        .filter((worker) => worker.state === 'starting' || worker.state === 'running')
        .at(-1)
    const ThreadRef = z.strictObject({ thread: z.string().describe('The thread, for example t3') })
    const NodeChat = z.strictObject({
      node: Label.describe('The node to talk to'),
      project: z.string().min(1).optional(),
    })
    const nodeChat = (actor: Actor, args: z.output<typeof NodeChat>) =>
      webChats.open({ kind: 'node', label: args.node, project: args.project }, actor.name)

    return [
      define(
        'threads.read',
        ['master'],
        "Reads a task's chat: its state, node, account, model, result and the latest messages and output.",
        ThreadRef.extend({ last: z.number().int().min(1).max(100).default(20) }),
        (actor, args) => {
          const thread = this.thread(args.thread)
          const worker = store.threadWorkers(thread.id).at(-1)
          const chat = store.webChatFor('thread', thread.id, thread.project)
          store.audit(actor.name, 'thread.read', thread.id, { request: actor.messageId })
          return {
            thread: threads.tag(thread),
            title: thread.title,
            state: thread.state,
            ...(thread.note ? { note: thread.note } : {}),
            ...(thread.result_summary ? { result: thread.result_summary } : {}),
            node: worker ? store.node(worker.node_id)?.label : undefined,
            account: worker?.account_id,
            model: worker?.model ?? null,
            effort: worker?.effort ?? null,
            messages: chat
              ? store
                  .chatLog('web', chat.id)
                  .slice(-args.last)
                  .map((row) => ({
                    from: row.direction === 'in' ? 'operator' : 'fleet',
                    text: store.text(row.body_ref) ?? '',
                  }))
              : [],
            output: store
              .threadWorkers(thread.id)
              .flatMap((row) => store.events(row.id, { last: args.last }))
              .filter((event) => event.type === 'text')
              .map((event) => (JSON.parse(event.payload_json) as { text: string }).text)
              .slice(-args.last),
          }
        },
      ),
      define(
        'threads.send',
        ['master'],
        "Writes into a task's chat for the operator: the message reaches the task's worker at its next safe point, as if the operator had typed it there.",
        ThreadRef.extend({ message: z.string().min(1).max(8000) }),
        (actor, args) => {
          const thread = this.thread(args.thread)
          const routed = threads.route(thread, args.message, actor.name)
          const resumed = !routed.ok && threads.resume(thread, args.message)
          if (!routed.ok && !resumed) throw new Error(routed.message)
          acted(actor, 'thread.sent', thread, args.message)
          return `sent to ${threads.tag(thread)}`
        },
      ),
      define(
        'threads.restart',
        ['master'],
        'Runs a task again from its original request, as a new thread. A task still running is stopped first.',
        ThreadRef,
        (actor, args) => {
          const thread = this.thread(args.thread)
          // One thread per triaged message: a second restart would stop a task and run none.
          const opened = actor.messageId ? store.threadByMessage(actor.messageId) : undefined
          if (opened) {
            const replay =
              (JSON.parse(opened.request_json) as ThreadRequest).restartOf === thread.id
            if (replay) return { thread: threads.tag(opened), state: opened.state }
            throw new Error(
              `this message already opened ${threads.tag(opened)}; restart ${threads.tag(thread)} from another message`,
            )
          }
          if (['open', 'running', 'waiting_owner'].includes(thread.state)) {
            threads.stop(thread, 'graceful', actor.name)
          }
          // The original request: not a follow-up that replaced its prompt, not a pending move.
          const {
            actor: _first,
            move: _move,
            movedFrom: _movedFrom,
            restartOf: _restartOf,
            firstPrompt,
            ...request
          } = JSON.parse(thread.request_json) as ThreadRequest & { actor: string }
          const again = threads.open(
            { ...request, prompt: firstPrompt ?? request.prompt, restartOf: thread.id },
            {
              messageId: actor.messageId,
              surface: actor.surface,
              chatRef: actor.chatRef,
              actor: actor.name,
            },
          )
          acted(actor, 'thread.restarted', thread, `Run again as ${threads.tag(again)}.`, {
            as: again.id,
          })
          return { thread: threads.tag(again), state: again.state }
        },
      ),
      define(
        'threads.setModel',
        ['master'],
        "Changes the model or effort of a running task for its next turn, within what the account and the node policy allow. An empty value clears the choice, so the project's, node's or account's default applies again.",
        ThreadRef.extend({
          model: z.string().optional(),
          effort: z.string().optional(),
        }),
        (actor, args) => {
          const thread = this.thread(args.thread)
          const worker = latestWorker(thread)
          if (!worker) throw new Error(`${threads.tag(thread)} has no running worker`)
          const pick = (value: string | undefined) =>
            value === undefined ? undefined : value || null
          const choice = { model: pick(args.model), effort: pick(args.effort) }
          const set = workers.setModel(worker.id, choice, actor.name)
          if (!set.ok) throw new Error(set.message)
          const now = store.worker(worker.id)
          const text = `Model ${now?.model ?? 'default'}, effort ${now?.effort ?? 'default'} from the next turn.`
          acted(actor, 'thread.model', thread, text, choice)
          return text
        },
      ),
      define(
        'nodes.chat.open',
        ['master'],
        'Opens (or finds) the direct chat with an agent on a node, for the operator. Returns its id.',
        NodeChat,
        (actor, args) => {
          const chat = nodeChat(actor, args)
          store.audit(actor.name, 'chat.opened_by_master', chat.id, { request: actor.messageId })
          webChats.note(chat, 'Opened by the master.', via(actor))
          return { chat: chat.id, node: args.node }
        },
      ),
      define(
        'nodes.chat.send',
        ['master'],
        "Writes into the direct chat with a node for the operator: the node's agent gets it as the next turn, inside that node's policy.",
        NodeChat.extend({ message: z.string().min(1).max(8000) }),
        (actor, args) => {
          const chat = nodeChat(actor, args)
          webChats.sendAs(chat, args.message, via(actor))
          store.audit(actor.name, 'chat.sent_by_master', chat.id, { request: actor.messageId })
          return { chat: chat.id, node: args.node }
        },
      ),
    ]
  }

  private build(): Capability[] {
    const { store, hub, policies, accounts, workers, threads, loops, engine, settings, artifacts } =
      this.deps
    const SettingWhere = {
      node: Label.optional().describe('For this node'),
      project: z.string().min(1).optional().describe('For this project'),
    }
    const LoopRef = z.strictObject({ loop: z.string().min(1).describe('The name of the loop') })
    const define = <S extends z.ZodType>(
      name: string,
      actors: Actor['kind'][],
      description: string,
      input: S,
      run: (actor: Actor, args: z.output<S>) => unknown,
    ): Capability => ({ name, actors, description, input, run: run as Capability['run'] })

    const openThread = (actor: Actor, args: z.output<typeof ThreadInput>) => {
      const { title, prompt, node, account, project, profile: name, ...given } = args
      // A profile only fills in what the master left out; placement still checks every rule.
      const profile = name ? store.profileRequest(name) : undefined
      if (name && !profile) throw new Error(r('command.noProfileNamed', { name }))
      const scope = { ...profile?.scope, ...given }
      const thread = threads.open(
        {
          title,
          prompt,
          node,
          account: account ?? profile?.account,
          nodes: profile?.nodes,
          project,
          scope,
        },
        {
          messageId: actor.messageId,
          surface: actor.surface,
          chatRef: actor.chatRef,
          actor: actor.name,
        },
      )
      return {
        thread: threads.tag(thread),
        state: thread.state,
        ...(thread.note ? { note: thread.note } : {}),
        workers: store.threadWorkers(thread.id).map((worker) => worker.id),
      }
    }

    const card = define(
      'ui.card',
      ['master'],
      'Put an action card in the chat of the message being triaged: a small form the operator fills in and submits there. Kinds: set-setting {key, value?}, pause-node {node}, sign-in-account {node, account}, connect-telegram {}, add-mcp {id?, url?}, add-node {label}, restore-backup {}. You only propose it; the operator submits it.',
      z.strictObject({
        kind: z.string().min(1).describe('The kind of card'),
        params: z.record(z.string(), z.unknown()).default({}).describe('What to fill in already'),
      }),
      (actor, args) => {
        const message = actor.messageId ? store.chatMessage(actor.messageId) : undefined
        if (!this.deps.cards || !message?.operator_id) {
          throw new Error('a card can only answer an operator message in a chat')
        }
        const view = this.deps.cards.create(
          args.kind,
          args.params,
          {
            surface: message.surface,
            chatRef: message.chat_ref,
            replyTo: message.surface_msg_id ?? undefined,
            operatorId: message.operator_id,
          },
          actor.name,
        )
        return { card: view.id, title: view.title, expiresAt: view.expiresAt }
      },
    )
    return [
      card,
      define(
        'nodes.list',
        ['master'],
        'Lists the nodes with their state, load and what their policy allows, and the accounts.',
        z.strictObject({}),
        () => ({
          nodes: store.nodes().map((node) => {
            const policy = policies.active(node.id)?.policy
            const metrics = node.last_metrics_json ? JSON.parse(node.last_metrics_json) : {}
            return {
              node: node.label,
              online: hub.isOnline(node.id),
              paused: node.paused_at !== null,
              freeMemMB: metrics.freeMemMB,
              load1: metrics.load1,
              workers: store.activeWorkers({ nodeId: node.id }).length,
              allowedAccounts: policy?.allowedAccounts ?? [],
              spawnWorkers: policy?.master.spawnWorkers ?? false,
              maxWorkers: policy?.master.maxWorkers ?? 0,
              tierMax: policy?.master.permissionTierMax ?? 'strict',
              loops: policy?.master.loops ?? false,
            }
          }),
          accounts: accounts.list().map((account) => ({
            account: account.id,
            provider: account.provider,
            health: account.health,
            nodes: account.nodeIds.map((id) => store.node(id)?.label),
          })),
        }),
      ),
      define(
        'nodes.pause',
        ['master'],
        'Pauses a node: it takes no new work until resumed. Running workers finish; with now they are stopped; with move each thread saves its work and continues on another node (to, or wherever placement allows).',
        z.strictObject({
          node: Label,
          now: z.boolean().default(false),
          move: z.boolean().default(false),
          to: Label.optional(),
        }),
        (actor, args) =>
          workers.pauseNode(
            args.node,
            args.move ? 'move' : args.now ? 'now' : 'finish',
            actor.name,
            actor.messageId,
            args.to,
          ),
      ),
      ...(this.deps.readiness ? this.readinessCapabilities(define, this.deps.readiness) : []),
      define(
        'nodes.resume',
        ['master'],
        'Resumes a paused node: it takes work again, within its policy.',
        z.strictObject({ node: Label }),
        (actor, args) => workers.resumeNode(args.node, actor.name, actor.messageId),
      ),
      define(
        'threads.open',
        ['master'],
        'Hands a request to a thread: a worker does it on a node its policy allows and reports to the chat. Returns at once.',
        ThreadInput,
        openThread,
      ),
      define(
        'workers.spawn',
        ['master'],
        'Starts a worker for a task. Same as threads.open: every worker belongs to a thread.',
        ThreadInput,
        openThread,
      ),
      define(
        'threads.route',
        ['master'],
        'Sends a follow-up (a correction, an addition) to a running thread. It reaches the task in progress.',
        z.strictObject({ thread: z.string(), message: z.string().min(1) }),
        (actor, args) => {
          const thread = this.thread(args.thread)
          const routed = threads.route(thread, args.message, actor.name, actor.messageId)
          if (!routed.ok) throw new Error(routed.message)
          return routed.message
        },
      ),
      define(
        'threads.stop',
        ['master'],
        'Stops one thread and its worker. Nothing else is affected.',
        z.strictObject({ thread: z.string(), now: z.boolean().default(false) }),
        (actor, args) => {
          const thread = this.thread(args.thread)
          const stopped = threads.stop(thread, args.now ? 'kill' : 'graceful', actor.name)
          const chat = stopped && store.webChatFor('thread', thread.id, thread.project)
          if (chat) {
            const via = { by: 'master' as const, request: actor.messageId }
            this.deps.webChats?.note(chat, 'Stopped by the master.', via, thread.id)
          }
          return stopped
            ? `stopped ${threads.tag(thread)}`
            : `${threads.tag(thread)} is ${thread.state}`
        },
      ),
      define(
        'threads.status',
        ['master'],
        'Lists open threads, or shows one thread with its latest output.',
        z.strictObject({ thread: z.string().optional() }),
        (_actor, args) => {
          const describe = (thread: ReturnType<Capabilities['thread']>) => ({
            thread: threads.tag(thread),
            title: thread.title,
            state: thread.state,
            ...(thread.note ? { note: thread.note } : {}),
            ...(thread.result_summary ? { result: thread.result_summary } : {}),
          })
          if (!args.thread) {
            return store.threads(['open', 'running', 'waiting_owner']).map(describe)
          }
          const thread = this.thread(args.thread)
          const output = store
            .threadWorkers(thread.id)
            .flatMap((worker) => store.events(worker.id, { last: 10 }))
            .filter((event) => event.type === 'text')
            .map((event) => (JSON.parse(event.payload_json) as { text: string }).text)
          return { ...describe(thread), output }
        },
      ),
      ...(this.deps.scheduled ? this.scheduledCapabilities(define, this.deps.scheduled) : []),
      ...this.reach(define),
      define(
        'workers.send',
        ['master'],
        'Sends another task, or a correction, to a worker.',
        z.strictObject({ worker: z.string(), message: z.string().min(1) }),
        (actor, args) => {
          const sent = workers.send(args.worker, args.message, {
            followUp: true,
            actor: actor.name,
          })
          if (!sent.ok) throw new Error(sent.message)
          return `sent as ${sent.taskId}`
        },
      ),
      define(
        'workers.stop',
        ['master'],
        'Stops one worker.',
        z.strictObject({ worker: z.string(), now: z.boolean().default(false) }),
        (actor, args) =>
          workers.stop(args.worker, args.now ? 'kill' : 'graceful', actor.name)
            ? 'stopped'
            : 'that worker is not running',
      ),
      define(
        'workers.logs',
        ['master'],
        'Shows the latest output of a worker.',
        z.strictObject({ worker: z.string(), last: z.number().int().min(1).max(200).default(30) }),
        (_actor, args) =>
          workers.logs(args.worker, args.last).map((event) => ({
            type: event.type,
            ...(JSON.parse(event.payload_json) as object),
          })),
      ),
      define(
        'loops.start',
        ['master'],
        "Starts a loop: one worker after another takes the next task of a queue (the loop's own task list, a checklist file, or the issues of a repository) with no message in between. The node policy must allow loops; the operator may have to approve.",
        LoopStartInput,
        (actor, args) => {
          const { tier, fsRoots, network, secrets, tools, ...rest } = args
          const scope = { tier, fsRoots, network, secrets, tools }
          const loop = loops.start({ ...rest, scope }, { actor: actor.name, operator: false })
          return { loop: loop.name, state: loop.state, ...(loop.note ? { note: loop.note } : {}) }
        },
      ),
      define(
        'loops.add',
        ['master'],
        'Appends a task to the task list of a loop.',
        LoopRef.extend({ task: z.string().min(1).max(4000) }),
        (actor, args) => loops.add(args.loop, args.task, actor.name),
      ),
      define(
        'loops.pause',
        ['master'],
        'Pauses a loop: the task in progress finishes and no other starts.',
        LoopRef,
        (actor, args) => loops.pause(args.loop, actor.name),
      ),
      define(
        'loops.resume',
        ['master'],
        "Resumes a paused or stopped loop. A loop that waits for the operator's approval stays waiting.",
        LoopRef,
        (actor, args) => loops.resume(args.loop, { actor: actor.name, operator: false }),
      ),
      define(
        'loops.stop',
        ['master'],
        'Stops a loop. Its worker writes a handoff and ends; with now it is killed at once.',
        LoopRef.extend({ now: z.boolean().default(false) }),
        (actor, args) => loops.stop(args.loop, args.now ? 'kill' : 'graceful', actor.name),
      ),
      define(
        'loops.status',
        ['master'],
        'Lists the loops with their state, or shows one with what it did since its last daily report.',
        z.strictObject({ loop: z.string().optional() }),
        (_actor, args) => {
          if (!args.loop) return loops.status()
          const loop = loops.find(args.loop)
          if (!loop) throw new Error(`there is no loop named ${args.loop}`)
          return { ...loops.status(args.loop)[0], report: loops.report(loop, true) }
        },
      ),
      define(
        'connections.list',
        ['master'],
        'Lists the tools and connectors the operator connected, with where each may be used. Read only: a new one, or a wider one, is for the operator to add.',
        z.strictObject({}),
        () =>
          this.deps.connections.list().map((connection) => ({
            connection: connection.id,
            kind: connection.config.kind,
            service: connection.service,
            ...(connection.classification ? { classification: connection.classification } : {}),
            brandsOutput: connection.brandsOutput,
            ...(connection.writeRoute ? { writeRoute: connection.writeRoute } : {}),
            accounts: connection.accountIds,
            nodes: connection.nodeIds.map((id) => store.node(id)?.label),
          })),
      ),
      define(
        'projects.list',
        ['master'],
        'Lists the projects with the nodes and accounts each is pinned to (empty: any the policy allows). Name the project when you open a thread for it; an archived project takes no new work.',
        z.strictObject({}),
        () => this.deps.projects?.list() ?? [],
      ),
      define(
        'settings.get',
        ['master'],
        'Shows the settings in effect, for everything or for one node or project, with where each value comes from.',
        z.strictObject({ key: z.string().optional(), ...SettingWhere }),
        (_actor, args) => {
          const node = args.node ? store.nodeByLabel(args.node) : undefined
          if (args.node && !node) throw new Error(`there is no node named ${args.node}`)
          const where = { nodeId: node?.id, project: args.project }
          return args.key ? settings.effective(args.key, where) : settings.all(where)
        },
      ),
      define(
        'settings.propose',
        ['master'],
        `Proposes a change to one setting. Nothing changes until the operator confirms it in the chat. Keys: ${Object.keys(SETTINGS).join(', ')}.`,
        z.strictObject({
          key: z.string(),
          value: z.unknown().optional().describe('Leave out to remove the override'),
          ...SettingWhere,
        }),
        (actor, args) => {
          if (args.node && args.project) throw new Error('name a node or a project, not both')
          const node = args.node ? store.nodeByLabel(args.node) : undefined
          if (args.node && !node) throw new Error(`there is no node named ${args.node}`)
          const scope = node
            ? { kind: 'node' as const, id: node.id }
            : args.project
              ? { kind: 'project' as const, id: args.project }
              : { kind: 'global' as const, id: '' }
          const by = { actor: actor.name, surface: 'master' as const, operator: false }
          return settings.request({ key: args.key, value: args.value, scope }, by).message
        },
      ),
      define(
        'policy.propose',
        ['master'],
        'Proposes a change to a node policy or to where an account may run. Nothing changes until the operator approves it.',
        z.strictObject({
          node: Label.optional(),
          policy: z
            .record(z.string(), z.unknown())
            .optional()
            .describe('The whole new node policy'),
          account: Label.optional(),
          allowedNodes: z.array(Label).optional(),
          pinned: z.boolean().optional(),
          reason: z.string().min(1),
        }),
        (actor, args) => {
          if (args.node && args.policy) {
            const proposal = engine.proposePolicy(args.node, args.policy, args.reason, actor.name)
            return `proposal ${proposal.id} is waiting for the operator; nothing changed`
          }
          if (args.account && args.allowedNodes) {
            const change = { allowedNodes: args.allowedNodes, pinned: args.pinned }
            const proposal = engine.proposeAccount(args.account, change, args.reason, actor.name)
            return `proposal ${proposal.id} is waiting for the operator; nothing changed`
          }
          throw new Error('give node and policy, or account and allowedNodes')
        },
      ),
      ...(artifacts
        ? [
            define(
              'artifacts.list',
              ['master'],
              'Lists artifacts (files workers produced) with where their copies are. Filter by thread, worker or node.',
              z.strictObject({
                thread: z.string().optional(),
                worker: z.string().optional(),
                node: Label.optional(),
              }),
              (_actor, args) => {
                const thread = args.thread ? this.thread(args.thread) : undefined
                const workerIds = thread
                  ? store.threadWorkers(thread.id).map((worker) => worker.id)
                  : args.worker
                    ? [args.worker]
                    : undefined
                return artifacts.list({ workerIds, node: args.node })
              },
            ),
            define(
              'artifacts.move',
              ['master'],
              'Moves or copies an artifact to another node. Returns at once; the transfer runs in the background. Node and account policy decide; a refusal cannot be overridden.',
              z.strictObject({
                artifact: z.string().min(1),
                node: Label,
                copy: z.boolean().default(false).describe('Keep the original as well'),
              }),
              (actor, args) => {
                const mode = args.copy ? 'copy' : 'move'
                const result = artifacts.request(args.artifact, args.node, mode, actor.name)
                if (!result.ok) throw new Error(`refused (${result.rule}): ${result.message}`)
                return { transfer: result.transferId, state: 'queued' }
              },
            ),
          ]
        : []),
      ...(this.deps.context ? contextCapabilities(this.deps.context) : []),
      define(
        'access.request',
        ['master'],
        'Asks for more access for one running worker: a secret, a path, a host or a higher tier. The operator decides.',
        AccessInput.extend({ worker: z.string() }),
        (actor, args) => {
          const { worker, ...rest } = args
          return engine.requestAccess({ workerId: worker, ...rest, requestedBy: actor.name })
            .message
        },
      ),
      define(
        'access.request',
        ['worker'],
        'Asks the operator for more access for this job: a secret, a path, a host or a higher tier. Nothing is granted until they approve.',
        AccessInput,
        (actor, args) =>
          engine.requestAccess({
            workerId: actor.workerId as string,
            ...args,
            requestedBy: actor.name,
          }).message,
      ),
    ]
  }
}

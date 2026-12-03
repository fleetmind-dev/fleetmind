import { EventEmitter } from 'node:events'
import { randomToken } from '@fleetmind/core'
import { Scope } from '@fleetmind/protocol'
import type { ChatSurface, IncomingMessage, OutgoingMessage, SurfaceHandlers, Via } from './chat.js'
import type { Conductor } from './conductor.js'
import { HttpError } from './http.js'
import { r } from './replies.js'
import type { ChatRow, ModelFrom, ThreadRow, WebChatRow, WorkerRow } from './store.js'
import type { ModelChoice } from './workers.js'

/** "Stop that" written where a thread lives stops that thread (PLAN 5.0.4). */
export const STOP_THAT =
  /^\s*(please\s+)?(stop|cancel|abort)(\s+(that|it|this))?(\s+please)?\s*[.!]*\s*$/i
const ACTIVE = ['open', 'running', 'waiting_owner']
const MAX_TEXT = 8000
/** Turns of a node chat handed to the next agent on that node. */
const NODE_CHAT_TURNS = 12

export type ChatTarget =
  | { kind: 'master' }
  | { kind: 'thread'; ref: string }
  | { kind: 'node'; label: string; project?: string }

/**
 * The web page as a chat surface (PLAN 5.18). A message typed in a web chat is stored and
 * answered through the same durable inbox and outbox as any chat: `chatRef` is the web chat's
 * id and `userId` is the signed-in operator. What the outbox sends here is already stored, so
 * sending is only telling the open pages.
 */
export class WebSurface implements ChatSurface {
  readonly name = 'web'
  readonly signsIn = true
  /** `chatRef` of a chat that has something new. */
  readonly changed = new EventEmitter<{ chat: [chatRef: string] }>()
  private handlers?: SurfaceHandlers

  async receive(handlers: SurfaceHandlers): Promise<void> {
    this.handlers = handlers
  }

  async deliver(message: IncomingMessage): Promise<void> {
    if (!this.handlers) throw new HttpError(503, r('webchat.starting'))
    await this.handlers.onMessage(message)
    this.changed.emit('chat', message.chatRef)
  }

  async send(message: OutgoingMessage): Promise<{ messageId: string }> {
    // Emitted after the outbox marks the row sent, so a page that reloads sees it.
    setImmediate(() => this.changed.emit('chat', message.chatRef))
    return { messageId: message.dedupeId }
  }

  async askApproval(message: OutgoingMessage): Promise<{ messageId: string }> {
    return this.send(message)
  }

  async stop(): Promise<void> {
    this.changed.removeAllListeners()
  }
}

/** One message as a web chat shows it. */
export interface ChatItem {
  id: string
  ts: number
  from: 'operator' | 'fleet'
  text: string
  /** The task this message belongs to: the page shows a card that opens its chat. */
  thread?: string
  approval?: string
  /** The master wrote or did this on the operator's behalf; `request` is the message that asked. */
  via?: Via
  /** An action card the master put here (PLAN 5.25). */
  card?: string
  /** A voice message: its transcript is `text` once heard (PLAN 5.23). */
  voice?: { pending?: boolean; confirm?: boolean; error?: string }
  /**
   * What the conductor said about a voice message or a card, which the page shows inside that
   * message or card instead: the transcript echo, the question about unsure words, a card's result.
   */
  about?: 'heard' | 'confirm' | 'card-done'
  /** The voice message or card `about` refers to. */
  ref?: string
}

/**
 * Web chats (PLAN 5.18): one chat view, three targets. The master gets triage and every new
 * request; a task chat talks straight to one thread's worker; a node chat talks to an agent
 * on one chosen node, as an ordinary thread pinned to that node (so it asks for access like
 * any other). Nothing here waits on a node or the master.
 */
export class WebChats {
  constructor(
    private readonly c: Conductor,
    readonly surface: WebSurface,
  ) {}

  /** `chat.defaultTarget`, falling back to the master when that node cannot be talked to. */
  defaultTarget(): ChatTarget {
    const value = this.c.settings.get<string>('chat.defaultTarget')
    const label = value.startsWith('node:') ? value.slice(5) : undefined
    if (label && this.nodeProblem(label) === undefined) return { kind: 'node', label }
    return { kind: 'master' }
  }

  /** Why a node cannot be a chat target right now, or undefined when it can. */
  nodeProblem(label: string): string | undefined {
    const node = this.c.store.nodeByLabel(label)
    if (!node) return r('webchat.noNode', { label })
    if (!this.c.hub.isOnline(node.id)) return r('webchat.offline', { label })
    if (!this.c.policies.active(node.id)?.policy.master.spawnWorkers) {
      return r('webchat.noAgents', { label })
    }
    return undefined
  }

  /** The chat for a target; the same one every time it is asked for. */
  open(target: ChatTarget, actor: string): WebChatRow {
    const { store } = this.c
    let targetId: string | null = null
    let project: string | null = null
    if (target.kind === 'thread') {
      const thread = this.c.threads.find(target.ref)
      if (!thread) throw new HttpError(404, r('webchat.noThread', { ref: target.ref }))
      // A finished task's chat opens read-only (its timeline); send() refuses new messages.
      targetId = thread.id
      project = thread.project
    } else if (target.kind === 'node') {
      const problem = this.nodeProblem(target.label)
      if (problem) throw new HttpError(409, problem)
      targetId = store.nodeByLabel(target.label)?.id ?? null
      if (target.project) {
        const row = store.project(target.project)
        if (!row) throw new HttpError(404, r('webchat.noProject', { name: target.project }))
        project = row.id
      }
    }
    return store.tx(() => {
      const existing = store.webChatFor(target.kind, targetId, project)
      if (existing) return existing
      const id = `chat_${randomToken(12)}`
      store.addWebChat({
        id,
        targetKind: target.kind,
        targetId: targetId ?? undefined,
        projectId: project ?? undefined,
      })
      store.audit(actor, 'chat.opened', id, { target: target.kind })
      return store.webChat(id) as WebChatRow
    })
  }

  get(id: string): WebChatRow {
    const chat = this.c.store.webChat(id)
    if (!chat) throw new HttpError(404, r('webchat.noChat'))
    return chat
  }

  /** What the chat talks to, for the selector on top. */
  describe(chat: WebChatRow) {
    const { store } = this.c
    const thread = chat.target_kind === 'thread' ? store.thread(chat.target_id ?? '') : undefined
    const node = chat.target_kind === 'node' ? store.node(chat.target_id ?? '') : undefined
    const open = thread
      ? ACTIVE.includes(thread.state)
      : node
        ? !this.nodeProblem(node.label)
        : true
    return {
      id: chat.id,
      target: chat.target_kind,
      name: thread ? `${this.c.threads.tag(thread)} ${thread.title}` : node ? node.label : 'master',
      ...(thread ? { thread: this.c.threads.tag(thread), state: thread.state } : {}),
      ...(node ? { node: node.label } : {}),
      project: chat.project_id,
      // A finished task or an offline node: readable, but it takes no new message.
      open,
      lastActivity: chat.last_activity_at,
      ...this.pair(chat),
    }
  }

  /** The worker a chat's next message reaches: a task's latest one, a node chat's live one. */
  private worker(chat: WebChatRow): WorkerRow | undefined {
    const { store } = this.c
    const thread =
      chat.target_kind === 'thread'
        ? store.thread(chat.target_id ?? '')
        : chat.target_kind === 'node'
          ? store.lastThreadIn('web', chat.id)
          : undefined
    if (!thread || !ACTIVE.includes(thread.state)) return undefined
    return store.threadWorkers(thread.id).at(-1)
  }

  /** The model and effort the chat runs with, where they came from, and where it runs (PLAN 5.18). */
  private pair(chat: WebChatRow) {
    const worker = this.worker(chat)
    if (worker) {
      const node = this.c.store.node(worker.node_id)?.label ?? null
      return {
        model: worker.model,
        effort: worker.effort,
        modelFrom: worker.model_from,
        effortFrom: worker.effort_from,
        node: node ?? undefined,
        project: worker.project ?? undefined,
        runsOn: node,
        account: worker.account_id,
      }
    }
    if (chat.target_kind === 'master') {
      const pair = this.c.workers.masterPair()
      const observed = this.c.master.observedModel
      return {
        ...pair,
        ...(observed ? { observed } : {}),
        runsOn: null,
        account: this.c.config.master.account || null,
      }
    }
    return {
      model: chat.model,
      effort: chat.effort,
      modelFrom: chat.model ? ('chat' as const) : null,
      effortFrom: chat.effort ? ('chat' as const) : null,
      runsOn: null,
      account: null,
    }
  }

  /** What the model menu in the chat header offers. */
  modelMenu(chat: WebChatRow): ModelMenu {
    const worker = this.worker(chat)
    const options = worker && this.c.workers.modelOptions(worker.id)
    if (options) return { changeable: true, ...this.pair(chat), ...options }
    if (chat.target_kind === 'master') {
      const choices = this.c.workers.masterChoices()
      if (choices.models.length || choices.efforts.length) {
        return { changeable: true, ...this.pair(chat), ...choices }
      }
    }
    if (chat.target_kind === 'node') {
      const node = this.c.store.node(chat.target_id ?? '')
      // The chat's project pins accounts too: the menu offers what its next turn may run.
      const placed =
        node &&
        this.c.workers.plan({
          node: node.label,
          scope: Scope.parse({}),
          project: chat.project_id ?? undefined,
        })
      if (placed?.ok) {
        return {
          changeable: true,
          ...this.pair(chat),
          ...this.c.workers.choices(placed.node.id, placed.account.id),
        }
      }
    }
    const why = chat.target_kind === 'master' ? r('webchat.masterModel') : r('webchat.nothingRuns')
    return { changeable: false, reason: why, ...this.pair(chat), models: [], efforts: [] }
  }

  /** The model menu's choice: the next turn of this chat runs with it. */
  setModel(
    chat: WebChatRow,
    choice: { model?: string | null; effort?: string | null },
    actor: string,
  ): void {
    const menu = this.modelMenu(chat)
    if (!menu.changeable) throw new HttpError(409, r('webchat.notChanged', { reason: menu.reason }))
    const worker = this.worker(chat)
    if (worker) {
      const set = this.c.workers.setModel(worker.id, choice, actor)
      if (!set.ok) throw new HttpError(409, r('webchat.notChanged', { reason: set.message }))
      return
    }
    if (chat.target_kind === 'master') {
      // The master's pair is a setting: persisted, audited, and the same one /model and the
      // settings form change. Empty brings back the account's default.
      for (const kind of ['model', 'effort'] as const) {
        const value = choice[kind]
        if (value === undefined) continue
        try {
          this.c.settings.request(
            {
              key: `master.${kind}`,
              scope: { kind: 'global', id: '' },
              ...(value ? { value } : {}),
            },
            { actor, operator: true, surface: 'web' },
          )
        } catch (error) {
          throw new HttpError(409, r('webchat.notChanged', { reason: (error as Error).message }))
        }
      }
      return
    }
    if (chat.target_kind === 'node') {
      const model = choice.model === undefined ? chat.model : choice.model
      const effort = choice.effort === undefined ? chat.effort : choice.effort
      const missing = (list: ModelChoice[], name: string | null | undefined) =>
        name
          ? (list.find((item) => item.name === name) ?? { name, reason: r('webchat.notOffered') })
          : undefined
      const refused = [missing(menu.models, model), missing(menu.efforts, effort)].find(
        (item) => item && !('allowed' in item && item.allowed),
      )
      if (refused)
        throw new HttpError(
          409,
          r('webchat.notChangedItem', { name: refused.name, reason: refused.reason }),
        )
      this.c.store.setWebChatModel(chat.id, model ?? null, effort ?? null)
      this.c.store.audit(actor, 'chat.model', chat.id, { model, effort })
    }
  }

  /** The chat list: the master first, then the rest grouped by project. */
  list() {
    const chats = this.c.store.webChats().map((chat) => this.describe(chat))
    const groups = new Map<string, ReturnType<WebChats['describe']>[]>()
    for (const chat of chats.filter((item) => item.target !== 'master')) {
      const key = chat.project ?? ''
      groups.set(key, [...(groups.get(key) ?? []), chat])
    }
    return {
      defaultTarget: this.defaultTarget(),
      master: chats.find((item) => item.target === 'master') ?? null,
      projects: [...groups].map(([project, items]) => ({ project: project || null, chats: items })),
      nodes: this.c.store
        .nodes()
        .filter((node) => node.status === 'active')
        .map((node) => ({ node: node.label, available: this.nodeProblem(node.label) ?? true })),
    }
  }

  items(chat: WebChatRow): ChatItem[] {
    const { store } = this.c
    return store.chatLog('web', chat.id).map((row) => this.item(row))
  }

  item(row: ChatRow): ChatItem {
    const meta = JSON.parse(row.meta_json) as {
      approvalId?: string
      via?: Via
      card?: string
      voice?: ChatItem['voice']
    }
    const thread = row.thread_id ? this.c.store.thread(row.thread_id) : undefined
    const [, about, ref] = /^(heard|vconfirm|card-done):(.+)$/.exec(row.dedupe_id) ?? []
    return {
      id: row.id,
      ts: row.received_at,
      from: row.direction === 'in' ? 'operator' : 'fleet',
      text: this.c.store.text(row.body_ref) ?? '',
      ...(thread ? { thread: this.c.threads.tag(thread) } : {}),
      ...(meta.approvalId ? { approval: meta.approvalId } : {}),
      ...(meta.via ? { via: meta.via } : {}),
      ...(meta.card ? { card: meta.card } : {}),
      ...(meta.voice
        ? {
            voice: {
              ...(meta.voice.pending ? { pending: true } : {}),
              ...(meta.voice.confirm ? { confirm: true } : {}),
              ...(meta.voice.error ? { error: meta.voice.error } : {}),
            },
          }
        : {}),
      ...(about
        ? { about: about === 'vconfirm' ? 'confirm' : (about as 'heard' | 'card-done'), ref }
        : {}),
    }
  }

  // --- the master acting in other chats (PLAN 5.18) ----------------------------------------

  /** A task's chat, opened when the task has none yet; none for a finished task without one. */
  chatOfThread(thread: ThreadRow, actor: string): WebChatRow | undefined {
    try {
      return this.open({ kind: 'thread', ref: this.c.threads.tag(thread) }, actor)
    } catch {
      return undefined
    }
  }

  /** Records in a chat what the master did there, linked to the operator's request. */
  note(chat: WebChatRow, text: string, via: Via, threadId?: string): void {
    this.c.store.touchWebChat(chat.id)
    this.c.chat.say(
      { surface: 'web', chatRef: chat.id, threadId, via },
      text,
      `via:${chat.id}:${randomToken(8)}`,
    )
  }

  /**
   * A message the master writes into a chat for the operator: it goes where a message typed
   * there goes (a node chat's agent), marked as the master's. Returns at once.
   */
  sendAs(chat: WebChatRow, text: string, via: Via): void {
    const operator = this.c.store.operators()[0]
    if (!operator) throw new Error('there is no operator to act for')
    const body = text.trim()
    if (!body || body.length > MAX_TEXT) throw new Error(r('webchat.emptyOrLong'))
    if (!this.describe(chat).open) throw new Error(r('webchat.noNewMessages'))
    this.c.store.touchWebChat(chat.id)
    void this.surface.deliver({
      chatRef: chat.id,
      userId: operator.id,
      messageId: `via-master-${randomToken(12)}`,
      text: body,
      via,
    })
  }

  /**
   * A message typed in a web chat. `clientId` makes a retry from the page count once. The
   * composer never waits: this returns as soon as the message is stored.
   */
  async post(id: string, operatorId: string, text: string, clientId?: string): Promise<void> {
    const body = text.trim()
    if (!body) throw new HttpError(400, r('webchat.empty'))
    if (body.length > MAX_TEXT) throw new HttpError(413, r('webchat.tooLong'))
    await this.deliver(id, operatorId, { text: body }, clientId)
  }

  /** A recording from the composer: transcribed like a Telegram voice message (PLAN 5.23). */
  async postVoice(
    id: string,
    operatorId: string,
    audio: { data: Buffer; format: string },
    clientId?: string,
  ): Promise<void> {
    if (audio.data.length === 0) throw new HttpError(400, r('webchat.empty'))
    await this.deliver(id, operatorId, { text: '', audio: async () => audio }, clientId)
  }

  private async deliver(
    id: string,
    operatorId: string,
    content: Pick<IncomingMessage, 'text' | 'audio'>,
    clientId?: string,
  ): Promise<void> {
    const chat = this.get(id)
    // The chat takes messages from the operator only: refused out loud, never dropped.
    if (!this.c.store.operators().some((operator) => operator.id === operatorId)) {
      throw new HttpError(403, r('webchat.notOperator'))
    }
    const view = this.describe(chat)
    if (!view.open) {
      const why = view.thread
        ? r('webchat.threadNotAvailable', { thread: view.thread, state: view.state })
        : r('webchat.nodeNotAvailable', { node: view.node })
      throw new HttpError(409, r('webchat.closed', { why }))
    }
    if (clientId !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(clientId)) {
      throw new HttpError(400, 'clientId must be letters, digits, _ or -, at most 64')
    }
    this.c.store.touchWebChat(chat.id)
    await this.surface.deliver({
      chatRef: chat.id,
      userId: operatorId,
      messageId: clientId ?? randomToken(12),
      ...content,
    })
  }

  /**
   * Where a stored web message goes when its chat has a target other than the master.
   * Returns false for the master's chats: the usual routing applies.
   */
  route(message: ChatRow, text: string, actor: string): boolean {
    const chat = this.c.store.webChat(message.chat_ref)
    if (!chat || chat.target_kind === 'master') return false
    const answer =
      chat.target_kind === 'thread'
        ? this.toThread(chat, text, actor)
        : this.toNode(chat, message, text, actor)
    this.c.chat.reply(message, answer.text, 'routed', answer.threadId)
    return true
  }

  private toThread(chat: WebChatRow, text: string, actor: string): Answer {
    const { threads } = this.c
    const thread = this.c.store.thread(chat.target_id ?? '') as ThreadRow
    const tag = threads.tag(thread)
    const threadId = thread.id
    if (STOP_THAT.test(text)) {
      const stopped = threads.stop(thread, 'graceful', actor)
      return {
        text: stopped
          ? r('webchat.stopped', { tag })
          : r('webchat.alreadyState', { tag, state: thread.state }),
        threadId,
      }
    }
    const routed = threads.route(thread, text, actor)
    if (routed.ok) return { text: r('webchat.sent', { tag }), threadId }
    // A task that waits on the operator goes on with this message as its next step.
    if (threads.resume(thread, text)) return { text: r('webchat.continues', { tag }), threadId }
    return { text: r('webchat.notSent', { reason: routed.message }), threadId }
  }

  private toNode(chat: WebChatRow, message: ChatRow, text: string, actor: string): Answer {
    const { store, threads } = this.c
    const current = store.lastThreadIn('web', chat.id)
    if (current && ACTIVE.includes(current.state)) {
      const tag = threads.tag(current)
      if (STOP_THAT.test(text)) {
        threads.stop(current, 'graceful', actor)
        return { text: r('webchat.stopped', { tag }), threadId: current.id }
      }
      const routed = threads.route(current, text, actor)
      if (routed.ok) return { text: r('webchat.sent', { tag }), threadId: current.id }
      // A turn that waits on the operator goes on with this answer, else the chat stays stuck.
      if (threads.resume(current, text))
        return { text: r('webchat.continues', { tag }), threadId: current.id }
      return { text: r('webchat.notSent', { reason: routed.message }), threadId: current.id }
    }
    const node = store.node(chat.target_id ?? '')
    const problem = node ? this.nodeProblem(node.label) : r('webchat.nodeRemoved')
    if (!node || problem) return { text: r('webchat.notSentProblem', { reason: problem }) }
    // shortcut: each turn after the last one ended is a new agent that gets the recent turns as
    // text; resuming the provider session would keep more, once adapters expose it per chat.
    const earlier = store
      .recentChat(chat.id, NODE_CHAT_TURNS + 1)
      .filter((row) => row.id !== message.id)
      .map(
        (row) =>
          `${row.direction === 'in' ? 'Operator' : 'Fleet'}: ${store.text(row.body_ref) ?? ''}`,
      )
    const prompt = [
      `The operator is talking with you directly on the machine ${node.label}.`,
      ...(earlier.length ? ['The conversation so far:', ...earlier, ''] : []),
      'The operator says:',
      text,
    ].join('\n')
    const thread = threads.open(
      {
        title: r('webchat.directTitle', { text }),
        prompt,
        node: node.label,
        project: chat.project_id ?? undefined,
        model: chat.model ?? undefined,
        effort: chat.effort ?? undefined,
      },
      { messageId: message.id, surface: 'web', chatRef: chat.id, actor },
    )
    return {
      text: r('webchat.sentOnNode', { tag: threads.tag(thread), node: node.label }),
      threadId: thread.id,
    }
  }
}

/** Where a chat's model or effort came from (PLAN 5.18). */
export type ModelSource = ModelFrom | 'master'

export interface ModelMenu {
  changeable: boolean
  reason?: string
  model: string | null
  effort: string | null
  /** Where each came from: chosen in the chat, a default of a level, or null: the provider's. */
  modelFrom: ModelSource | null
  effortFrom: ModelSource | null
  /** The node or project a default came from. */
  node?: string
  project?: string
  /** The model the provider says it runs when none is set (the master's). */
  observed?: string
  models: ModelChoice[]
  efforts: ModelChoice[]
}

interface Answer {
  text: string
  threadId?: string
}

import { type Logger, newId } from '@fleetmind/core'
import type { Chat, Destination } from './chat.js'
import { r } from './replies.js'
import type { EventRow, Store, TaskRow, ThreadRow, WorkerRow } from './store.js'
import type { Workers } from './workers.js'

/** What a thread runs. Kept on the thread so one that waits for a slot can be tried again. */
export interface ThreadRequest {
  title: string
  prompt: string
  node?: string
  account?: string
  /** Node labels the thread may use (a profile's allowed nodes); kept when the thread moves. */
  nodes?: string[]
  scope?: unknown
  project?: string
  ttlSeconds?: number
  model?: string
  effort?: string
  /** Set while the worker saves its work to leave a node that is being paused (PLAN 5.4). */
  move?: { from: string; to?: string; since: number }
  /** Set once the saved work waits to start elsewhere: the start says where it moved. */
  movedFrom?: string
  /** The operator's first prompt, kept once a follow-up or a move rewrites `prompt`. */
  firstPrompt?: string
  /** The thread this one runs again (`threads.restart`). */
  restartOf?: string
}

export interface ThreadOrigin {
  /** The chat message that asked for it. One thread per message, however often triage runs. */
  messageId?: string
  surface?: string
  chatRef?: string
  actor: string
}

export type NotificationLevel = 'all' | 'progress' | 'results' | 'blockers'
type ReportKind = 'started' | 'progress' | 'result' | 'blocker'

export interface ThreadSettings {
  /** `notifications.level` (PLAN 5.16). Failures and questions are sent at every level. */
  level(thread: ThreadRow): NotificationLevel
  /** At most one progress message per thread in this many milliseconds. */
  progressMs: number
  /** `notifications.quietHours`: when set, what is not a blocker waits until this time. */
  holdUntil(): number | undefined
  /** Whether a thread opened from this surface gets its own topic where the chat has them. */
  topics(): boolean
}

/** A second opinion on a job that ended well: it may still be a failure, or have to wait. */
export type ThreadVerdict =
  | { state: 'failed'; summary: string }
  | { state: 'waiting'; note: string }

const SENT_AT: Record<ReportKind, NotificationLevel[]> = {
  started: ['all', 'progress'],
  progress: ['all', 'progress'],
  result: ['all', 'progress', 'results'],
  blocker: ['all', 'progress', 'results', 'blockers'],
}

const MOVE_PROMPT =
  'Stop working on the task now: this machine is being paused and the task continues on another one. First save your work: commit and push work in progress to a branch where the repository allows it, or leave it in the working directory. Then write a short handoff for whoever continues: what is done, what is not, where the work is saved, and the next step.'
const HANDOFF_LENGTH = 2000
const TITLE_LENGTH = 80
const PROGRESS_LENGTH = 500

/**
 * Threads (PLAN 5.0): one request from the operator and everything that belongs to it. Work
 * happens here, never in the main chat. Opening, routing and stopping return at once; the
 * thread reports to the chat when it starts, moves, needs the operator and ends.
 */
export class Threads {
  /** Asked when a job ends well, before its thread is closed as done (PLAN 5.17). */
  judge: (thread: ThreadRow, worker: WorkerRow) => ThreadVerdict | undefined = () => undefined
  /** Told when a thread ends, after its report is queued (web push). */
  ended: (thread: ThreadRow, state: 'done' | 'failed') => void = () => {}
  /** How long a worker leaving a paused node gets to save its work and write its handoff. */
  moveGraceMs = 60_000

  constructor(
    private readonly store: Store,
    private readonly workers: Workers,
    private readonly chat: Chat,
    private readonly settings: ThreadSettings,
    private readonly log: Logger,
  ) {
    workers.on('event', (worker, event) => this.onEvent(worker, event))
    workers.on('task', (worker, task) => this.onTask(worker, task))
    workers.on('ended', (worker) => this.onEnded(worker))
    workers.relocate = (worker, from, to, actor) => this.moveOut(worker, from, to, actor)
  }

  /** Finds a thread by its tag (`t7`, `#7`, `7`) or its id. */
  find(ref: string): ThreadRow | undefined {
    const seq = /^[t#]?(\d+)$/i.exec(ref.trim())?.[1]
    return seq ? this.store.threadBySeq(Number(seq)) : this.store.thread(ref.trim())
  }

  /**
   * The thread a triaged message was already routed or sent to. A triage step that runs again
   * (the master crashed, hit its limit or timed out after acting) must not deliver it twice.
   */
  reachedBy(messageId: string, thread?: string): ThreadRow | undefined {
    const row = this.store
      .auditRows({ action: 'thread.%', about: [messageId], limit: 20 })
      .find(
        (item) =>
          (item.action === 'thread.routed' || item.action === 'thread.sent') &&
          (thread === undefined || item.target === thread),
      )
    return row?.target ? this.store.thread(row.target) : undefined
  }

  tag(thread: ThreadRow): string {
    return `t${thread.seq}`
  }

  /** Opens a thread and tries to start it. Never waits for a node. */
  open(request: ThreadRequest, origin: ThreadOrigin): ThreadRow {
    // Triage that runs twice for one message (a crash in between) still opens one thread.
    const existing = origin.messageId ? this.store.threadByMessage(origin.messageId) : undefined
    if (existing) return existing
    // The thread and its worker are stored together: a crash leaves both or neither.
    return this.store.tx(() => this.create(request, origin))
  }

  private create(request: ThreadRequest, origin: ThreadOrigin): ThreadRow {
    const thread = this.store.addThread({
      id: newId('thr'),
      title: (request.title || request.prompt).slice(0, TITLE_LENGTH),
      surface: origin.surface,
      chatRef: origin.chatRef,
      openedByMessageId: origin.messageId,
      project: request.project,
      requestJson: JSON.stringify({ ...request, actor: origin.actor }),
    })
    this.store.audit(origin.actor, 'thread.opened', thread.id, { title: thread.title })
    void this.openTopic(thread)
    this.start(thread, true)
    return this.store.thread(thread.id) as ThreadRow
  }

  /** Where the chat has topics, a thread gets its own; its reports and follow-ups live there. */
  private async openTopic(thread: ThreadRow): Promise<void> {
    if (!thread.surface || !thread.chat_ref || !this.settings.topics()) return
    const surface = this.chat.surface(thread.surface)
    const title = r('thread.topicTitle', { tag: this.tag(thread), title: thread.title })
    const topic = await surface?.openTopic?.(thread.chat_ref, title).catch(() => undefined)
    if (topic) this.store.setThread(thread.id, { chat_topic_ref: topic })
  }

  /** Starts the worker of an open thread, or records why it has to wait or cannot run. */
  private start(stale: ThreadRow, first: boolean): void {
    // Ending a worker can start the thread already (a freed slot ticks): it starts once.
    const thread = this.store.thread(stale.id)
    if (thread?.state !== 'open') return
    const request = JSON.parse(thread.request_json) as ThreadRequest & { actor: string }
    const placement = {
      node: request.node,
      account: request.account,
      nodes: request.nodes,
      scope: request.scope,
      project: request.project,
    }
    // A retry asks first, so a thread that waits does not fill the audit log with refusals.
    if (!first && !this.workers.canPlace(placement)) return
    const spawned = this.workers.spawn({
      prompt: request.prompt,
      purpose: thread.title,
      node: request.node,
      account: request.account,
      nodes: request.nodes,
      scope: request.scope,
      ttlSeconds: request.ttlSeconds,
      project: request.project,
      spawnedBy: request.actor,
      model: request.model,
      effort: request.effort,
    })
    if (spawned.ok) {
      this.store.addThreadWorker(thread.id, spawned.workerId)
      this.store.setThread(thread.id, {
        state: 'running',
        note: null,
        last_activity_at: this.store.now(),
      })
      if (request.movedFrom) {
        const { movedFrom, ...rest } = request
        this.store.setThread(thread.id, { request_json: JSON.stringify(rest) })
        const text = r('thread.moved', { from: movedFrom, to: spawned.node, title: thread.title })
        this.report(thread, 'blocker', text, `moved:${spawned.workerId}`)
        return
      }
      const where = r('thread.where', { node: spawned.node, account: spawned.account })
      const text = r('thread.started', { where, title: thread.title })
      this.report(thread, 'started', text, `started:${spawned.workerId}`)
      return
    }
    if (request.movedFrom) {
      // Saved work never fails for want of a node: it waits and says why (PLAN 5.4).
      this.store.setThread(thread.id, { note: spawned.message })
      if (first) {
        const text = r('thread.moveWaiting', { from: request.movedFrom, message: spawned.message })
        this.report(thread, 'blocker', text, `move-waiting:${this.store.now()}`)
      }
      return
    }
    if (spawned.transient) {
      // It will pass by itself (memory, a slot, a limit): the thread waits and tries again.
      this.store.setThread(thread.id, { note: spawned.message })
      if (first)
        this.report(
          thread,
          'blocker',
          r('thread.waitingToStart', { message: spawned.message }),
          `waiting:${this.run(thread)}`,
        )
      return
    }
    this.finish(thread, 'failed', spawned.message)
  }

  /** Tries the threads that wait for a slot. Called on a timer. */
  tick(): void {
    for (const thread of this.store.threads(['open'])) this.start(thread, false)
    // A worker that does not save its work in time is stopped and the thread moves without it.
    const now = this.store.now()
    for (const thread of this.store.threads(['running', 'waiting_owner'])) {
      const { move } = JSON.parse(thread.request_json) as ThreadRequest
      if (move && now - move.since > this.moveGraceMs) this.relocate(thread, undefined)
    }
  }

  /**
   * A node is paused with `move`: the thread's worker there saves its work and writes a handoff,
   * then the thread starts again elsewhere with it. False when the worker has no thread.
   */
  private moveOut(worker: WorkerRow, from: string, to: string | undefined, actor: string): boolean {
    const thread = this.store.threadOfWorker(worker.id)
    if (!thread || (thread.state !== 'running' && thread.state !== 'waiting_owner')) return false
    const request = JSON.parse(thread.request_json) as ThreadRequest
    if (request.move) return true
    const move = { from, to, since: this.store.now() }
    this.store.setThread(thread.id, {
      state: 'running',
      request_json: JSON.stringify({ ...request, move }),
    })
    this.store.audit(actor, 'thread.moving', thread.id, { from, to })
    const where = to ?? r('node.anotherNode')
    this.report(
      thread,
      'blocker',
      r('thread.moving', { node: from, where }),
      `moving:${move.since}`,
    )
    // A worker still starting has nothing to save: it is stopped and the thread moves at once.
    const asked =
      worker.state === 'running' &&
      this.workers.send(worker.id, MOVE_PROMPT, { followUp: true, actor }).ok
    if (!asked) this.relocate(this.store.thread(thread.id) as ThreadRow, undefined)
    return true
  }

  /** Ends the thread's workers on the paused node and starts it again with their handoff. */
  private relocate(thread: ThreadRow, handoff: string | undefined): void {
    const request = JSON.parse(thread.request_json) as ThreadRequest & { actor: string }
    if (!request.move) return
    const { move, ...rest } = request
    const text = handoff?.trim() ? handoff.slice(0, HANDOFF_LENGTH) : r('thread.noHandoff')
    const prompt = `${request.prompt}\n\n${r('thread.moveHandoff', { from: move.from, handoff: text })}`
    // A model or effort chosen in the task's chat while it ran goes along; defaults resolve anew.
    const last = this.store.threadWorkers(thread.id).at(-1)
    const chosen = {
      ...(last?.model_from === 'chat' && last.model ? { model: last.model } : {}),
      ...(last?.effort_from === 'chat' && last.effort ? { effort: last.effort } : {}),
    }
    this.store.setThread(thread.id, {
      state: 'open',
      note: null,
      // The pin to the paused node gives way to the operator's choice, or to placement.
      request_json: JSON.stringify({
        ...rest,
        ...chosen,
        node: move.to,
        prompt,
        firstPrompt: rest.firstPrompt ?? rest.prompt,
        movedFrom: move.from,
      }),
    })
    this.store.audit('conductor', 'thread.moved', thread.id, {
      from: move.from,
      handoff: !!handoff,
    })
    for (const worker of this.store.threadWorkers(thread.id)) {
      this.workers.stop(
        worker.id,
        handoff === undefined ? 'kill' : 'graceful',
        'conductor',
        'moved',
      )
    }
    this.start(this.store.thread(thread.id) as ThreadRow, true)
  }

  /** Sends a follow-up to the thread's worker: it reaches the running task. */
  route(
    thread: ThreadRow,
    text: string,
    actor: string,
    request?: string,
  ): { ok: boolean; message: string } {
    const worker = this.activeWorker(thread)
    if (!worker) {
      const reason =
        thread.state === 'open'
          ? r('thread.notStarted')
          : r('thread.isState', { state: thread.state })
      return { ok: false, message: r('thread.stateLine', { tag: this.tag(thread), reason }) }
    }
    const sent = this.workers.send(worker.id, text, { followUp: true, actor })
    if (!sent.ok) return { ok: false, message: sent.message }
    this.store.setThread(thread.id, { last_activity_at: this.store.now() })
    this.store.audit(actor, 'thread.routed', thread.id, request ? { request } : {})
    return { ok: true, message: r('thread.sentTo', { tag: this.tag(thread) }) }
  }

  /** Stops a thread: its worker ends (with a handoff when graceful) and nothing else is touched. */
  stop(thread: ThreadRow, mode: 'graceful' | 'kill', actor: string): boolean {
    if (!['open', 'running', 'waiting_owner'].includes(thread.state)) return false
    this.store.setThread(thread.id, { state: 'stopped', ended_at: this.store.now() })
    for (const worker of this.store.threadWorkers(thread.id)) {
      this.workers.stop(worker.id, mode, actor, 'thread stopped')
    }
    this.store.audit(actor, 'thread.stopped', thread.id, { mode })
    this.report(thread, 'result', r('thread.stopped'), 'stopped')
    return true
  }

  /** Marks a running thread as waiting on the operator, or as running again. */
  waiting(workerId: string, waiting: boolean): void {
    const thread = this.store.threadOfWorker(workerId)
    if (!thread) return
    if (waiting && thread.state === 'running')
      this.store.setThread(thread.id, { state: 'waiting_owner' })
    if (!waiting && thread.state === 'waiting_owner')
      this.store.setThread(thread.id, { state: 'running' })
  }

  /** A question for the operator from inside a thread. Sent at every notification level. */
  ask(workerId: string, text: string, key: string): void {
    const thread = this.store.threadOfWorker(workerId)
    if (thread) this.report(thread, 'blocker', text, key)
  }

  /**
   * Which run of a thread this is (a resumed one runs again): its reports are keyed by it, as
   * the outbox sends a key once. Stable when the same step is replayed after a restart.
   */
  private run(thread: ThreadRow): number {
    return this.store.threadWorkers(thread.id).length
  }

  private activeWorker(thread: ThreadRow): WorkerRow | undefined {
    return this.store
      .threadWorkers(thread.id)
      .find((worker) => worker.state === 'starting' || worker.state === 'running')
  }

  // --- what workers report ----------------------------------------------------------------------

  private onEvent(worker: WorkerRow, event: EventRow): void {
    if (event.type !== 'text' && event.type !== 'tool_use') return
    const thread = this.store.threadOfWorker(worker.id)
    if (!thread || (thread.state !== 'running' && thread.state !== 'waiting_owner')) return
    const now = this.store.now()
    const level = this.settings.level(thread)
    const payload = JSON.parse(event.payload_json) as { text?: string; name?: string }
    // Tool steps are progress only for an operator who asked for everything.
    const wanted = event.type === 'text' || level === 'all'
    const due = now - (thread.last_report_at ?? 0) >= this.settings.progressMs
    if (wanted && due) {
      const line = payload.text ?? r('thread.usingTool', { name: payload.name })
      this.report(thread, 'progress', line.slice(0, PROGRESS_LENGTH), `progress:${event.id}`)
      this.store.setThread(thread.id, { last_report_at: now })
    }
    this.store.setThread(thread.id, { last_activity_at: now })
  }

  private onTask(worker: WorkerRow, task: TaskRow): void {
    const thread = this.store.threadOfWorker(worker.id)
    if (!thread || (thread.state !== 'running' && thread.state !== 'waiting_owner')) return
    // A correction interrupts one task and starts another: only the last one decides.
    const tasks = this.store.tasks(worker.id)
    if (tasks.some((item) => item.state === 'queued' || item.state === 'running')) return
    // A correction delivered into a running task has no result of its own: skip those.
    const outcomes = tasks.filter((item) => item.state === 'failed' || item.result_summary !== null)
    const last = outcomes.at(-1) ?? task
    if ((JSON.parse(thread.request_json) as ThreadRequest).move) {
      // The worker answered the request to save its work: what it wrote is the handoff.
      this.relocate(thread, last.result_summary ?? '')
      return
    }
    const verdict = last.state === 'done' ? this.judge(thread, worker) : undefined
    const asked = this.store.pendingAccessRequests(worker.id)
    if (last.state === 'done' && asked.length > 0) {
      // The worker stays for the answer: a grant or a denial reaches it as its next task.
      const wants = asked.map((request) => `${request.kind} ${request.name}`).join(', ')
      this.hold(thread, last.result_summary ?? '', r('thread.waitsAccess', { wants }))
    } else if (last.state !== 'done') {
      this.finish(thread, 'failed', last.result_summary ?? r('thread.taskFailed'))
    } else if (verdict?.state === 'failed') {
      this.finish(thread, 'failed', verdict.summary)
    } else if (verdict?.state === 'waiting') {
      this.hold(thread, last.result_summary ?? '', verdict.note)
    } else {
      this.finish(thread, 'done', last.result_summary ?? '')
    }
  }

  /** The job is over but something it could not do waits on the operator: the thread stays. */
  private hold(thread: ThreadRow, summary: string, note: string): void {
    this.store.setThread(thread.id, { state: 'waiting_owner', result_summary: summary, note })
    this.store.audit('conductor', 'thread.waiting', thread.id, { note })
    this.report(thread, 'blocker', r('thread.held', { summary, note }), `held:${this.run(thread)}`)
  }

  /** Continues a thread that waits on the operator: another worker, with a new task. */
  resume(thread: ThreadRow, prompt: string): boolean {
    const current = this.store.thread(thread.id)
    if (current?.state !== 'waiting_owner' || this.activeWorker(current)) return false
    const request = JSON.parse(current.request_json) as ThreadRequest
    this.store.setThread(thread.id, {
      state: 'open',
      note: null,
      request_json: JSON.stringify({
        ...request,
        firstPrompt: request.firstPrompt ?? request.prompt,
        prompt,
      }),
    })
    this.store.audit('conductor', 'thread.resumed', thread.id)
    this.start(this.store.thread(thread.id) as ThreadRow, true)
    return true
  }

  private onEnded(worker: WorkerRow): void {
    const thread = this.store.threadOfWorker(worker.id)
    if (thread?.state !== 'running') return
    if (worker.state === 'lost') {
      // The node may come back with the job still running; the thread stays open meanwhile.
      // Said once per worker: a flapping link must not message the operator on every drop.
      const text = r('thread.nodeOffline')
      this.report(thread, 'blocker', text, `offline:${worker.id}`)
    }
  }

  private finish(thread: ThreadRow, state: 'done' | 'failed', summary: string): void {
    this.store.setThread(thread.id, {
      state,
      result_summary: summary,
      note: state === 'failed' ? summary : null,
      ended_at: this.store.now(),
    })
    this.store.audit('conductor', `thread.${state}`, thread.id)
    if (state === 'done')
      this.report(thread, 'result', r('thread.done', { summary }).trim(), 'result')
    // A failed thread always says why.
    else this.report(thread, 'blocker', r('thread.failed', { summary }), 'result')
    this.ended(thread, state)
  }

  /** Posts to the chat the thread came from, in its topic when it has one, tagged otherwise. */
  private report(thread: ThreadRow, kind: ReportKind, text: string, key: string): void {
    if (!SENT_AT[kind].includes(this.settings.level(thread))) return
    const current = this.store.thread(thread.id) ?? thread
    const body = r('thread.tagged', { tag: this.tag(thread), text })
    const dedupeId = `thread:${thread.id}:${key}`
    // In quiet hours only what needs the operator goes out; the rest is delivered after.
    const hold = kind === 'blocker' ? undefined : this.settings.holdUntil()
    if (current.surface && current.chat_ref) {
      const to: Destination = {
        surface: current.surface,
        chatRef: current.chat_ref,
        threadId: thread.id,
        topicRef: current.chat_topic_ref ?? undefined,
      }
      this.chat.say(to, body, dedupeId, undefined, hold)
    } else {
      this.chat.notify(body, dedupeId, undefined, hold)
    }
    this.log.debug('thread report', { thread: thread.id, kind })
  }
}

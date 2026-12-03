import { newId } from '@fleetmind/core'
import { r } from './replies.js'
import type { ScheduledAttemptRow, ScheduledTaskRow, Store } from './store.js'
import type { ThreadRequest, Threads } from './threads.js'
import type { Workers } from './workers.js'

export interface ScheduleRequest {
  title: string
  prompt: string
  /** The node the master knows is the one to do it; without it, any capable node may. */
  node?: string
  account?: string
  project?: string
  scope?: unknown
  retryMinutes?: number
  maxAttempts?: number
}

export interface ScheduleOrigin {
  messageId?: string
  surface?: string
  chatRef?: string
  actor: string
}

export const RETRY_MINUTES = 60
/** A week of hourly attempts. */
export const MAX_ATTEMPTS = 168
const MINUTE_MS = 60_000

/**
 * Scheduled tasks (PLAN 5.30): a request that only some nodes can run is kept until one of them
 * does it. The conductor starts it as a thread as soon as a capable node can take it, records an
 * attempt each retry interval (one hour by default) while none can, and keeps how it ended.
 */
export class ScheduledTasks {
  constructor(
    private readonly store: Store,
    private readonly workers: Workers,
    private readonly threads: Threads,
    private readonly notify: (text: string, dedupeId: string) => void,
  ) {}

  tag(task: ScheduledTaskRow): string {
    return `s${task.seq}`
  }

  find(ref: string): ScheduledTaskRow | undefined {
    const seq = /^s?(\d+)$/i.exec(ref.trim())?.[1]
    return seq ? this.store.scheduledTaskBySeq(Number(seq)) : this.store.scheduledTask(ref.trim())
  }

  /** Works out which nodes can do it, keeps it, and makes the first attempt at once. */
  schedule(request: ScheduleRequest, origin: ScheduleOrigin): ScheduledTaskRow {
    // Triage that runs twice for one message still schedules one task.
    const existing = origin.messageId && this.store.scheduledTaskByMessage(origin.messageId)
    if (existing) return existing
    const { retryMinutes = RETRY_MINUTES, maxAttempts = MAX_ATTEMPTS, ...rest } = request
    const capable = this.workers.capable(rest)
    if (capable.nodes.length === 0)
      throw new Error(r('scheduled.noCapable', { reason: capable.refusal }))
    const task = this.store.addScheduledTask({
      id: newId('sch'),
      title: request.title.slice(0, 120),
      requestJson: JSON.stringify(rest),
      node: request.node,
      capable: capable.nodes,
      maxAttempts,
      retryMinutes,
      surface: origin.surface,
      chatRef: origin.chatRef,
      openedByMessageId: origin.messageId,
      createdBy: origin.actor,
    })
    this.store.audit(origin.actor, 'scheduled.created', task.id, {
      title: task.title,
      node: request.node,
      capable: capable.nodes,
    })
    this.attempt(task)
    return this.store.scheduledTask(task.id) as ScheduledTaskRow
  }

  /**
   * Called on the sweep timer. A task whose thread ended is closed or set to wait again; a
   * waiting task starts as soon as a capable node can take it, and records an attempt with the
   * reason when its retry time has come and none can.
   */
  tick(): void {
    const now = this.store.now()
    for (const task of this.store.scheduledTasks(['running', 'waiting'])) this.adopt(task)
    for (const task of this.store.scheduledTasks(['running'])) this.settle(task)
    for (const task of this.store.scheduledTasks(['waiting'])) {
      // Early only after a wait for a node; a run that failed waits for its retry time.
      const early =
        this.store.lastScheduledAttempt(task.id)?.outcome === 'waiting' &&
        this.workers.canPlace(this.placement(task))
      if (now >= task.next_attempt_at || early) {
        this.attempt(task)
      }
    }
  }

  cancel(ref: string, actor: string): string {
    const task = this.find(ref)
    if (!task) return r('scheduled.none', { ref })
    if (task.state !== 'waiting' && task.state !== 'running') {
      return r('scheduled.alreadyEnded', { tag: this.tag(task), state: task.state })
    }
    const thread = task.thread_id ? this.store.thread(task.thread_id) : undefined
    if (thread && ['open', 'running', 'waiting_owner'].includes(thread.state)) {
      this.threads.stop(thread, 'graceful', actor)
      this.store.endScheduledAttempt(task.id, thread.id, 'stopped', r('scheduled.cancelled'))
    }
    this.end(task, 'cancelled', r('scheduled.cancelled'))
    this.store.audit(actor, 'scheduled.cancelled', task.id)
    return r('scheduled.cancelledTag', { tag: this.tag(task) })
  }

  /** What the master and the `tasks` command show: the task, and its attempts when asked. */
  describe(task: ScheduledTaskRow, withAttempts = false) {
    const attempts = withAttempts ? this.store.scheduledAttempts(task.id) : []
    const capable = JSON.parse(task.capable_json) as string[]
    return {
      task: this.tag(task),
      title: task.title,
      state: task.state,
      // The node named for it, or the ones that can do it.
      responsible: task.node ?? capable.join(', '),
      capable,
      attempts: task.attempts,
      ...(task.state === 'waiting'
        ? { nextAttemptAt: new Date(task.next_attempt_at).toISOString() }
        : {}),
      ...(task.thread_id ? { thread: this.threadTag(task.thread_id) } : {}),
      ...(task.note ? { note: task.note } : {}),
      ...(task.solution ? { solution: task.solution } : {}),
      ...(withAttempts ? { history: attempts.map((a) => this.attemptView(a)) } : {}),
    }
  }

  private attemptView(attempt: ScheduledAttemptRow) {
    return {
      n: attempt.n,
      at: new Date(attempt.at).toISOString(),
      node: attempt.node ?? undefined,
      outcome: attempt.outcome,
      ...(attempt.reason ? { reason: attempt.reason } : {}),
      ...(attempt.thread_id ? { thread: this.threadTag(attempt.thread_id) } : {}),
    }
  }

  private threadTag(id: string): string | undefined {
    const thread = this.store.thread(id)
    return thread && this.threads.tag(thread)
  }

  private request(task: ScheduledTaskRow): ThreadRequest {
    return JSON.parse(task.request_json) as ThreadRequest
  }

  /** The named node, or any of the capable ones. */
  private placement(task: ScheduledTaskRow) {
    const request = this.request(task)
    return {
      node: request.node,
      account: request.account,
      nodes: task.node ? undefined : (JSON.parse(task.capable_json) as string[]),
      scope: request.scope,
      project: request.project,
    }
  }

  private attempt(task: ScheduledTaskRow): void {
    const now = this.store.now()
    const n = task.attempts + 1
    const placement = this.placement(task)
    const asked = task.node ?? (placement.nodes ?? []).join(', ')
    const planned = this.workers.planFor(placement)
    if (!planned.ok) {
      this.store.addScheduledAttempt({
        task_id: task.id,
        n,
        at: now,
        node: asked,
        outcome: 'waiting',
        reason: planned.message,
        thread_id: null,
      })
      this.store.setScheduledTask(task.id, { attempts: n, note: planned.message })
      this.afterFailure(task, n, planned.message, planned.transient)
      return
    }
    const request = this.request(task)
    const thread = this.threads.open(
      { ...request, title: task.title, nodes: placement.nodes },
      {
        surface: task.surface ?? undefined,
        chatRef: task.chat_ref ?? undefined,
        actor: task.created_by,
      },
    )
    this.store.addScheduledAttempt({
      task_id: task.id,
      n,
      at: now,
      node: planned.node.label,
      outcome: 'started',
      reason: null,
      thread_id: thread.id,
    })
    this.store.setScheduledTask(task.id, {
      state: 'running',
      attempts: n,
      thread_id: thread.id,
      note: null,
    })
    this.store.audit('conductor', 'scheduled.started', task.id, {
      attempt: n,
      node: planned.node.label,
      thread: thread.id,
    })
    // A thread that could not even start ends at once: settle it now.
    this.settle(this.store.scheduledTask(task.id) as ScheduledTaskRow)
  }

  /**
   * `threads.restart` stops the task's thread and runs it again as a new one: the task follows
   * the new thread as its next attempt, so it is neither cancelled nor started a second time.
   */
  private adopt(task: ScheduledTaskRow): void {
    if (!task.thread_id) return
    const from = task.thread_id
    let again = this.store.threadRestartOf(from)
    if (!again) return
    for (let next = this.store.threadRestartOf(again.id); next; ) {
      again = next
      next = this.store.threadRestartOf(again.id)
    }
    const reason = r('scheduled.restarted', { thread: this.threads.tag(again) })
    this.store.endScheduledAttempt(task.id, from, 'stopped', reason)
    const n = task.attempts + 1
    const worker = this.store.threadWorkers(again.id)[0]
    this.store.addScheduledAttempt({
      task_id: task.id,
      n,
      at: this.store.now(),
      node: (worker && this.store.node(worker.node_id)?.label) ?? null,
      outcome: 'started',
      reason: null,
      thread_id: again.id,
    })
    this.store.setScheduledTask(task.id, {
      state: 'running',
      attempts: n,
      thread_id: again.id,
      note: null,
    })
    this.store.audit('conductor', 'scheduled.restarted', task.id, {
      from,
      thread: again.id,
    })
  }

  /** Closes a running task whose thread ended: done with its result, or back to waiting. */
  private settle(task: ScheduledTaskRow): void {
    const thread = task.thread_id ? this.store.thread(task.thread_id) : undefined
    if (!thread || !['done', 'failed', 'stopped'].includes(thread.state)) return
    if (thread.state === 'done') {
      const solution = thread.result_summary ?? ''
      this.store.endScheduledAttempt(task.id, thread.id, 'done', solution)
      this.store.setScheduledTask(task.id, { solution })
      this.end(task, 'done', null)
      this.store.audit('conductor', 'scheduled.done', task.id, { thread: thread.id })
      return
    }
    if (thread.state === 'stopped') {
      // Someone stopped the work: the task does not start it again by itself.
      const reason = r('scheduled.threadStopped', { thread: this.threads.tag(thread) })
      this.store.endScheduledAttempt(task.id, thread.id, 'stopped', reason)
      this.end(task, 'cancelled', reason)
      this.store.audit('conductor', 'scheduled.cancelled', task.id, { thread: thread.id })
      return
    }
    const reason = thread.note ?? thread.result_summary ?? r('scheduled.noReason')
    this.store.endScheduledAttempt(task.id, thread.id, 'failed', reason)
    this.store.setScheduledTask(task.id, { state: 'waiting', note: reason })
    this.afterFailure(task, task.attempts, reason, true)
  }

  /** Waits for the next attempt, or gives up when attempts run out or nothing can change. */
  private afterFailure(
    task: ScheduledTaskRow,
    n: number,
    reason: string,
    transient: boolean,
  ): void {
    if (transient && n < task.max_attempts) {
      const next = this.store.now() + task.retry_minutes * MINUTE_MS
      this.store.setScheduledTask(task.id, { state: 'waiting', next_attempt_at: next })
      return
    }
    this.end(task, 'failed', reason)
    this.store.audit('conductor', 'scheduled.failed', task.id, { attempts: n, reason })
    this.notify(
      r('scheduled.gaveUp', { tag: this.tag(task), title: task.title, attempts: n, reason }),
      `scheduled:${task.id}:failed`,
    )
  }

  private end(
    task: ScheduledTaskRow,
    state: 'done' | 'failed' | 'cancelled',
    note: string | null,
  ): void {
    this.store.setScheduledTask(task.id, { state, note, ended_at: this.store.now() })
  }
}

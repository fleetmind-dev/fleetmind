import { type Logger, newId } from '@fleetmind/core'
import { Label, QueueSource, Scope } from '@fleetmind/protocol'
import { z } from 'zod'
import type { Accounts } from './accounts.js'
import type { Approvals } from './approvals.js'
import type { Chat } from './chat.js'
import { dailyWindow, HourMinute, LoopBudget, todayAt } from './config.js'
import type { Hub } from './hub.js'
import type { Policies } from './policies.js'
import type { Projects } from './projects.js'
import { r } from './replies.js'
import type { Placement } from './scheduler.js'
import type { Vault } from './secrets.js'
import type { Settings } from './settings.js'
import type { LoopRow, LoopTaskRow, Store } from './store.js'
import type { Workers } from './workers.js'

/** Where a loop takes its tasks from: the master's own list in the store, or a source on a node. */
export const QueueSpec = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('list') }),
  ...QueueSource.options,
])
export type QueueSpec = z.infer<typeof QueueSpec>

export const LoopInput = z.strictObject({
  name: Label.describe('A short name the operator uses to pause, resume and stop the loop'),
  project: z.string().min(1).max(80),
  queue: QueueSpec,
  node: Label.optional().describe('Run on this node only. Required for a checklist queue'),
  account: Label.optional().describe('Run under this account only'),
  /** Scope input, as for any worker: tier, fsRoots, network, secrets, tools. */
  scope: z.unknown().optional(),
  budget: LoopBudget.optional(),
  reportAt: HourMinute.optional(),
  /** First tasks of a list queue. */
  tasks: z.array(z.string().min(1).max(4000)).max(100).default([]),
})
export type LoopInput = z.input<typeof LoopInput>

/** Who is asking. Only an operator's own command starts or resumes a loop that needs approval. */
export interface LoopActor {
  actor: string
  operator: boolean
}

export interface LoopTiming {
  /** Wait before another try when no node has room (memory, a slot) or a node is away. */
  retryMs: number
  /** How often an idle loop looks at its queue again. */
  pollMs: number
  /** First wait after a usage limit with no reset time; it doubles up to `backoffMaxMs`. */
  backoffBaseMs: number
  backoffMaxMs: number
  /** How long a stopped worker gets to write its handoff before it is killed. */
  stopGraceMs: number
  /** How long a worker may stay lost with its node before its task goes to another one. */
  lostGraceMs: number
}

export const defaultLoopTiming: LoopTiming = {
  retryMs: 30_000,
  pollMs: 5 * 60_000,
  backoffBaseMs: 5 * 60_000,
  backoffMaxMs: 6 * 3_600_000,
  stopGraceMs: 60_000,
  lostGraceMs: 2 * 60_000,
}

export interface LoopDeps {
  store: Store
  hub: Hub
  workers: Workers
  projects: Projects
  accounts: Accounts
  policies: Policies
  vault: Vault
  approvals: Approvals
  chat: Chat
  settings: Settings
  log: Logger
  timing: LoopTiming
}

export interface LoopStatus {
  loop: string
  project: string
  state: LoopRow['state']
  note?: string
  queue: string
  node: string
  account: string
  done: number
  failed: number
  /** Tasks of a list queue that have not started yet. */
  waiting?: string[]
  running?: string
}

const DAY_MS = 24 * 3_600_000
const HOUR_MS = 3_600_000
/** Failed or empty iterations in a row that pause a loop. */
const STRIKES = 3
const HANDOFF_LENGTH = 2000
const HANDOFF_PROMPT =
  'Stop working on the task now. Write a short handoff for whoever continues it: what is done, what is not, and the next step.'

const QueueAnswer = z.object({
  items: z.array(z.object({ ref: z.string().min(1).max(200), title: z.string().min(1).max(400) })),
})
type QueueItem = z.infer<typeof QueueAnswer>['items'][number]

const firstLine = (text: string): string => text.split('\n')[0] ?? ''

const clock = (ms: number): string =>
  r('loop.clock', { time: new Date(ms).toISOString().replace('T', ' ').slice(0, 16) })

function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  return minutes < 60
    ? r('loop.minutes', { minutes })
    : r('loop.hours', { hours: Math.floor(minutes / 60), minutes: minutes % 60 })
}

/** Who paused or stopped a loop, as its note says it: an operator's internal id is not shown. */
const who = (actor: string): string => (actor.startsWith('op_') ? r('loop.theOperator') : actor)

/**
 * Continuous mode (PLAN 5.14): a loop is a standing order that starts one worker after another
 * from a queue, with no message from the operator in between. It widens nothing: every
 * iteration is an ordinary spawn that passes the same checks, in a slot kept apart from the
 * jobs the operator asks for directly. All state is in the store, so a loop survives a restart.
 */
export class Loops {
  private readonly store: Store
  private readonly stepping = new Set<string>()
  private readonly again = new Set<string>()
  /**
   * Reads of a loop's queue that failed in a row. Kept apart from `failures`, which counts
   * iterations; a restart starts the count again, at worst a few more tries.
   */
  private readonly unreadableReads = new Map<string, number>()
  private closed = false

  constructor(private readonly deps: LoopDeps) {
    this.store = deps.store
    const { workers } = deps
    workers.on('ended', (worker) => {
      if (worker.loop_id) void this.step(worker.loop_id)
      // A freed slot may be what another loop waits for.
      else this.tick()
    })
    workers.on('limit', (accountId, until, reported) => this.onLimit(accountId, until, reported))
    workers.on('task', (worker, task) => {
      const attempt = worker.loop_id ? this.store.loopTaskOfWorker(worker.id) : undefined
      // What a stopped worker wrote on its way out is the handoff of the task it gave back.
      if (attempt?.state === 'released' && task.state === 'done' && task.result_summary) {
        this.store.setLoopTask(attempt.id, { result_summary: task.result_summary })
      }
    })
    deps.approvals.on('loop', (id, approve, by) => this.decide(id, approve, by))
  }

  /** Nothing touches the store after this, whatever is still waiting on a node. */
  close(): void {
    this.closed = true
  }

  find(ref: string): LoopRow | undefined {
    return this.store.loop(ref.trim())
  }

  private queue(loop: LoopRow): QueueSpec {
    return QueueSpec.parse(JSON.parse(loop.queue_json))
  }

  private queueKey(loop: LoopRow, queue: QueueSpec): string {
    if (queue.kind === 'issues') return `issues:${queue.repo}`
    if (queue.kind === 'checklist') return `checklist:${loop.node_id}:${queue.path}`
    return `list:${loop.id}`
  }

  private queueName(queue: QueueSpec): string {
    if (queue.kind === 'issues') {
      const labels =
        queue.labels.length > 0 ? r('loop.queueLabelled', { labels: queue.labels.join(', ') }) : ''
      return r('loop.queueIssues', { repo: queue.repo, labels })
    }
    return queue.kind === 'checklist'
      ? r('loop.queueChecklist', { path: queue.path })
      : r('loop.queueList')
  }

  // --- what the operator and the master do ------------------------------------------------------

  /** Creates a loop. A refusal is audited and thrown with the rule that failed. */
  start(raw: unknown, by: LoopActor): LoopRow {
    const named = (raw as { name?: unknown } | null)?.name
    const refuse = (rule: string, message: string): never => {
      this.store.audit(by.actor, 'loop.refused', typeof named === 'string' ? named : null, {
        rule,
        message,
      })
      throw new Error(message)
    }
    const parsed = LoopInput.safeParse(raw)
    if (!parsed.success)
      return refuse('bad_input', r('loop.invalid', { problem: parsed.error.issues[0]?.message }))
    const input = parsed.data
    const { queue } = input
    if (!this.deps.settings.get('continuous.enabled', { project: input.project })) {
      return refuse('continuous_disabled', r('loop.continuousOff'))
    }
    if (/^[t#]?\d+$/i.test(input.name)) return refuse('bad_name', r('loop.nameIsTag'))
    if (this.store.loop(input.name)) {
      return refuse('duplicate_loop', r('loop.duplicate', { name: input.name }))
    }
    const scope = Scope.safeParse(input.scope ?? {})
    if (!scope.success)
      return refuse(
        'bad_scope',
        r('loop.invalidScope', { problem: scope.error.issues[0]?.message }),
      )
    if (queue.kind === 'checklist' && !input.node) {
      return refuse('node_required', r('loop.nodeRequired'))
    }
    if (queue.kind !== 'list' && input.tasks.length > 0) {
      return refuse('bad_input', r('loop.onlyListTasks'))
    }
    // Every iteration passes the checks of any spawn. A loop no node may ever run is refused
    // now; one that only has to wait (memory, a slot, a limit) starts and backs off.
    const plan = this.deps.workers.plan({
      node: input.node,
      account: input.account,
      scope: scope.data,
      loop: true,
      project: input.project,
    })
    if (!plan.ok && !plan.transient) return refuse(plan.rule, plan.message)
    const node = input.node ? this.store.nodeByLabel(input.node) : undefined
    const asks = !by.operator && this.asksOperator(node?.id)
    if (asks && this.deps.settings.get('approvals.mode') === 'off') {
      return refuse('approvals_off', r('loop.approvalsOff'))
    }

    // Registers the project now, as a spawn does: a loop that waits still links to its page.
    try {
      this.deps.projects.ensure(input.project, by.actor)
    } catch (error) {
      return refuse('bad_project', (error as Error).message)
    }

    const id = newId('loop')
    this.store.tx(() => {
      this.store.addLoop({
        id,
        name: input.name,
        project: input.project,
        queueJson: JSON.stringify(queue),
        nodeId: node?.id,
        accountId: input.account,
        scopeJson: JSON.stringify(scope.data),
        budgetJson: JSON.stringify(input.budget ?? {}),
        // Empty: the loop follows `continuous.reportAt`, whatever it is when the hour comes.
        reportAt: input.reportAt ?? '',
        state: asks ? 'paused' : 'running',
        note: asks ? r('loop.awaitingApproval') : undefined,
        approvedBy: asks ? undefined : by.operator ? by.actor : 'policy',
        createdBy: by.actor,
      })
      for (const title of input.tasks) {
        this.store.addLoopTask({
          id: newId('ltk'),
          loopId: id,
          queueKey: `list:${id}`,
          title,
          state: 'pending',
        })
      }
      this.store.audit(by.actor, 'loop.started', id, {
        name: input.name,
        project: input.project,
        queue: this.queueName(queue),
        node: input.node ?? 'any allowed',
        account: input.account ?? 'any allowed',
        tier: scope.data.tier,
        approval: asks ? 'pending' : 'not needed',
      })
    })
    const loop = this.store.loop(id) as LoopRow
    if (asks) {
      this.deps.approvals.request(
        'loop',
        id,
        [
          r('loop.askStart', { actor: by.actor, name: loop.name, project: loop.project }),
          r('loop.askDetails', {
            queue: this.queueName(queue),
            node: input.node ?? r('loop.anyAllowed'),
            account: input.account ?? r('loop.anyAllowed'),
            tier: scope.data.tier,
          }),
          r('loop.askBehaviour'),
        ].join('\n'),
      )
    } else {
      void this.step(id)
    }
    return loop
  }

  /** True when a node this loop could use asks for the operator before a loop starts. */
  private asksOperator(nodeId: string | undefined): boolean {
    const ids = nodeId ? [nodeId] : this.store.nodes().map((node) => node.id)
    return ids.some((id) => {
      const policy = this.deps.policies.active(id)?.policy
      return policy?.master.loops && policy.master.requireApprovalFor.includes('loop_start')
    })
  }

  /** The operator's answer to a loop the master asked for. */
  private decide(id: string, approve: boolean, by: string): string {
    const loop = this.store.loop(id)
    if (!loop) throw new Error(r('loop.unknown'))
    if (loop.approved_by || loop.state !== 'paused') return r('loop.alreadyDecided')
    if (!approve) {
      this.move(loop, 'stopped', { note: r('loop.deniedNote') })
      this.store.audit(by, 'loop.denied', loop.id)
      return r('loop.denied')
    }
    this.store.setLoop(loop.id, { approved_by: by })
    this.move(loop, 'running', { note: null })
    this.store.audit(by, 'loop.approved', loop.id)
    void this.step(loop.id)
    return r('loop.approved', { name: loop.name })
  }

  private need(ref: string): LoopRow {
    const loop = this.find(ref)
    if (!loop) throw new Error(r('loop.noLoopNamed', { ref }))
    return loop
  }

  /** The task in flight finishes; no other one starts. */
  pause(ref: string, actor: string): string {
    const loop = this.need(ref)
    if (loop.state === 'stopped' || loop.state === 'done') {
      return r('loop.alreadyEnded', { name: loop.name, state: loop.state })
    }
    if (loop.state !== 'paused')
      this.move(loop, 'paused', { note: r('loop.pausedBy', { actor: who(actor) }) })
    this.store.audit(actor, 'loop.paused', loop.id)
    const busy = this.store.activeWorkers({ loopId: loop.id }).length > 0
    return r('loop.paused', { name: loop.name, busy: busy ? r('loop.pauseBusy') : '' })
  }

  resume(ref: string, by: LoopActor): string {
    const loop = this.need(ref)
    if (loop.state === 'done') return r('loop.isDone', { name: loop.name })
    if (!loop.approved_by) {
      // Resuming is not a way around the approval: only the operator's own command counts.
      if (!by.operator) throw new Error(r('loop.awaitingApprovalError', { name: loop.name }))
      this.store.setLoop(loop.id, { approved_by: by.actor })
      this.store.audit(by.actor, 'loop.approved', loop.id)
    }
    this.move(loop, 'running', { note: null, failures: 0, backoff_until: null })
    this.store.audit(by.actor, 'loop.resumed', loop.id)
    void this.step(loop.id)
    return r('loop.resumed', { name: loop.name })
  }

  /**
   * Ends a loop. Gracefully, its worker is asked for a handoff and ends when it has written
   * one; with `kill` it ends at once. Either way the task goes back to the queue.
   */
  stop(ref: string, mode: 'graceful' | 'kill', actor: string): string {
    const loop = this.need(ref)
    if (loop.state === 'stopped' || loop.state === 'done') {
      return r('loop.alreadyEnded', { name: loop.name, state: loop.state })
    }
    this.move(loop, 'stopped', { note: r('loop.stoppedBy', { actor: who(actor) }) })
    this.store.audit(actor, 'loop.stopped', loop.id, { mode })
    for (const worker of this.store.activeWorkers({ loopId: loop.id })) {
      const attempt = this.store.loopTaskOfWorker(worker.id)
      if (attempt?.state === 'claimed') {
        this.giveBack(loop, attempt, 'released', r('loop.releasedByOperator'))
      }
      // A worker still starting gets the request right after its first task, like any follow-up.
      const asked =
        mode === 'graceful' &&
        this.deps.workers.send(worker.id, HANDOFF_PROMPT, { followUp: true, actor }).ok
      if (!asked) this.deps.workers.stop(worker.id, 'kill', actor, 'loop stopped')
    }
    return r('loop.stopped', { name: loop.name })
  }

  /** Appends a task to a loop's own list. */
  add(ref: string, title: string, actor: string): string {
    const loop = this.need(ref)
    const queue = this.queue(loop)
    if (queue.kind !== 'list') {
      throw new Error(r('loop.readsFromSource', { name: loop.name, queue: this.queueName(queue) }))
    }
    if (loop.state === 'stopped' || loop.state === 'done') {
      throw new Error(r('loop.isState', { name: loop.name, state: loop.state }))
    }
    const text = title.trim()
    if (!text || text.length > 4000) throw new Error(r('loop.taskLength'))
    this.store.addLoopTask({
      id: newId('ltk'),
      loopId: loop.id,
      queueKey: this.queueKey(loop, queue),
      title: text,
      state: 'pending',
    })
    this.store.audit(actor, 'loop.task_added', loop.id)
    // An idle loop was waiting for exactly this.
    if (loop.state === 'idle') this.move(loop, 'running', { note: null, backoff_until: null })
    void this.step(loop.id)
    const waiting = this.store.loopTasks(loop.id, ['pending']).length
    return r('loop.added', { name: loop.name, waiting })
  }

  status(ref?: string): LoopStatus[] {
    const loops = ref ? [this.need(ref)] : this.store.loops()
    return loops.map((loop) => {
      const queue = this.queue(loop)
      const counts = this.store.loopTaskCounts(loop.id)
      const running = this.store.loopTasks(loop.id, ['claimed'])[0]
      return {
        loop: loop.name,
        project: loop.project,
        state: loop.state,
        ...(loop.note ? { note: loop.note } : {}),
        queue: this.queueName(queue),
        node: (loop.node_id && this.store.node(loop.node_id)?.label) || r('loop.anyAllowed'),
        account: loop.account_id ?? r('loop.anyAllowed'),
        done: counts.done ?? 0,
        failed: counts.failed ?? 0,
        ...(queue.kind === 'list'
          ? { waiting: this.store.loopTasks(loop.id, ['pending']).map((task) => task.title) }
          : {}),
        ...(running ? { running: firstLine(running.title) } : {}),
      }
    })
  }

  // --- the engine -------------------------------------------------------------------------------

  /** Looks at every loop. Called on a timer and when something a loop may wait for changes. */
  tick(): void {
    if (this.closed) return
    for (const loop of this.store.loops()) void this.step(loop.id)
  }

  /** One loop at a time: a step that arrives while another runs is done right after it. */
  private async step(id: string): Promise<void> {
    if (this.closed) return
    if (this.stepping.has(id)) {
      this.again.add(id)
      return
    }
    this.stepping.add(id)
    try {
      // After the caller's transaction, never inside it: a step may instruct a node.
      await Promise.resolve()
      do {
        this.again.delete(id)
        await this.advance(id)
      } while (this.again.has(id) && !this.closed)
    } catch (error) {
      if (!this.closed) this.deps.log.error('a loop step failed', { loop: id, err: error })
    } finally {
      this.stepping.delete(id)
    }
  }

  private async advance(id: string): Promise<void> {
    let loop = this.store.loop(id)
    if (!loop) return
    this.dailyReport(loop)
    this.enforceStop(loop)
    if (!(await this.settle(loop)) || this.closed) return
    loop = this.store.loop(id) as LoopRow
    const enabled = this.deps.settings.get('continuous.enabled', { project: loop.project })
    if (!loop.approved_by || !enabled) return
    const now = this.store.now()
    const waits = loop.state === 'backoff' || loop.state === 'idle'
    if (waits ? now < (loop.backoff_until ?? 0) : loop.state !== 'running') return

    const queue = this.queue(loop)
    const budget = this.overBudget(loop, now)
    if (budget) return this.backoff(loop, budget.until, budget.note)
    const scope = Scope.parse(JSON.parse(loop.scope_json))
    const node = loop.node_id ? this.store.node(loop.node_id)?.label : undefined
    const plan = this.deps.workers.plan({
      node,
      account: loop.account_id ?? undefined,
      scope,
      loop: true,
      project: loop.project,
    })
    if (!plan.ok) return this.blocked(loop, plan)
    // Loops stop at the soft cap; jobs the operator asks for directly go on to the hard one.
    const account = this.deps.accounts.get(plan.account.id)
    const soft = account && this.deps.workers.usageCaps(account).soft
    if (soft && this.store.tasksSince(plan.account.id, now - DAY_MS) >= soft) {
      const note = r('loop.softCap', { account: plan.account.id, soft })
      return this.backoff(loop, now + HOUR_MS, note, true)
    }

    let items: QueueItem[] | undefined
    if (queue.kind !== 'list') {
      const polled = await this.poll(loop, plan.node.id, plan.account.id, queue)
      if (this.closed) return
      loop = this.store.loop(id) as LoopRow
      // The operator may have paused or stopped it while the node was answering.
      if (loop.state === 'paused' || loop.state === 'stopped') return
      if (!polled.ok) return this.unreadable(loop, polled)
      this.unreadableReads.delete(loop.id)
      items = polled.items
    }
    const started = this.startNext(loop, queue, items, {
      node: plan.node.label,
      account: plan.account.id,
      scope,
    })
    if (started === 'started') return
    if (started !== 'empty') {
      // The slot went to someone else between the look and the spawn, or the spawn itself
      // found something the placement check does not look at.
      if (!started.transient) return this.halt(loop, started.message)
      return this.backoff(loop, now + this.deps.timing.retryMs, started.message)
    }
    if (queue.kind === 'checklist' && items?.length === 0) {
      this.move(loop, 'done', { note: null })
      this.deps.chat.notify(
        r('loop.done', { name: loop.name, path: queue.path }),
        `loop:${loop.id}:done`,
      )
      return
    }
    // Nothing to take: it looks again later (a list wakes up as soon as a task is added).
    this.move(loop, 'idle', { note: null, backoff_until: now + this.deps.timing.pollMs })
  }

  /**
   * Claims the first task nobody holds and starts its worker, in one transaction: two loops on
   * one queue never run the same task, and a claim never exists without its worker.
   */
  private startNext(
    loop: LoopRow,
    queue: QueueSpec,
    items: QueueItem[] | undefined,
    place: { node: string; account: string; scope: Scope },
  ): 'started' | 'empty' | { transient: boolean; message: string } {
    const key = this.queueKey(loop, queue)
    const now = this.store.now()
    // An issue someone finished is not taken again; a checklist item is done when it is checked.
    const taken = new Set(
      this.store.takenRefs(key, queue.kind === 'issues' ? ['claimed', 'done'] : ['claimed']),
    )
    const candidates = items
      ? items.filter((item) => !taken.has(item.ref))
      : this.store.loopTasks(loop.id, ['pending']).slice(0, 1)
    for (const candidate of candidates) {
      const outcome = this.store.tx(() => {
        const pending = 'id' in candidate ? candidate : undefined
        const taskId = pending?.id ?? newId('ltk')
        if (pending) {
          this.store.setLoopTask(taskId, { state: 'claimed', claimed_at: now })
        } else if (
          !this.store.addLoopTask({
            id: taskId,
            loopId: loop.id,
            queueKey: key,
            sourceRef: (candidate as QueueItem).ref,
            title: candidate.title,
            state: 'claimed',
          })
        ) {
          // Another loop took it between the look and the claim.
          return 'taken'
        }
        const spawned = this.deps.workers.spawn({
          prompt: this.prompt(loop, queue, candidate),
          purpose: `${loop.name}: ${candidate.title}`,
          node: place.node,
          account: place.account,
          scope: place.scope,
          project: loop.project,
          spawnedBy: `loop:${loop.name}`,
          loopId: loop.id,
        })
        if (spawned.ok) {
          this.store.setLoopTask(taskId, { worker_id: spawned.workerId })
          return 'started'
        }
        // Refused after all: the task goes back untouched.
        if (pending) this.store.setLoopTask(taskId, { state: 'pending', claimed_at: null })
        else this.store.dropLoopTask(taskId)
        return { transient: spawned.transient, message: spawned.message }
      })
      if (outcome === 'taken') continue
      if (outcome === 'started') this.move(loop, 'running', { note: null, backoff_until: null })
      return outcome
    }
    return 'empty'
  }

  private prompt(loop: LoopRow, queue: QueueSpec, task: { title: string; ref?: string }): string {
    const previous = this.store.lastLoopHandoff(loop.id)
    const lines = [
      task.title,
      '',
      `You are one iteration of the loop "${loop.name}" on project ${loop.project}. Do this one task, then stop.`,
    ]
    if (queue.kind === 'checklist') {
      lines.push(
        `When the task is done, check its item off in ${queue.path} ("- [ ]" becomes "- [x]").`,
      )
    }
    if (queue.kind === 'issues') lines.push(`The task is issue #${task.ref} of ${queue.repo}.`)
    lines.push(
      'End with a short handoff for the next iteration: what you did, what is not done, the next step.',
    )
    if (previous) {
      lines.push(
        '',
        `Handoff from the previous iteration (${previous.title}: ${previous.state}):`,
        previous.result_summary ?? '',
      )
    }
    return lines.join('\n')
  }

  /** Reads the queue on the node, inside the scope the loop's workers get. */
  private async poll(
    loop: LoopRow,
    nodeId: string,
    accountId: string,
    source: QueueSource,
  ): Promise<{ ok: true; items: QueueItem[] } | { ok: false; code: string; message: string }> {
    const scope = Scope.parse(JSON.parse(loop.scope_json))
    let secrets: Record<string, string> = {}
    try {
      // Only the issue list needs a credential; a checklist is a file.
      if (source.kind === 'issues') {
        secrets = await this.deps.vault.sealForNode(nodeId, scope.secrets, 'queue.poll')
      }
    } catch (error) {
      return { ok: false, code: 'secret_refused', message: (error as Error).message }
    }
    const result = await this.deps.hub.instruct(nodeId, {
      op: 'queue.poll',
      accountId,
      scope,
      secrets,
      source,
    })
    if (!result.ok) return result
    const answer = QueueAnswer.safeParse(result.data)
    if (!answer.success) {
      return { ok: false, code: 'bad_answer', message: 'the node sent a queue that cannot be read' }
    }
    return { ok: true, items: answer.data.items }
  }

  /** The queue could not be read: wait, count a strike, or stop and say why. */
  private unreadable(loop: LoopRow, failure: { code: string; message: string }): void {
    const retryAt = this.store.now() + this.deps.timing.retryMs
    if (failure.code === 'node_offline' || failure.code === 'timeout') {
      this.backoff(loop, retryAt, failure.message)
      return
    }
    // A source that fails now and then (the network) is tried again; one that keeps failing
    // (a bad credential, a file that is gone) pauses the loop.
    const reads = (this.unreadableReads.get(loop.id) ?? 0) + 1
    if (failure.code === 'queue_unreadable' && reads < STRIKES) {
      this.unreadableReads.set(loop.id, reads)
      this.backoff(loop, retryAt, failure.message)
    } else {
      this.unreadableReads.delete(loop.id)
      this.halt(loop, r('loop.queueUnreadable', { message: failure.message }))
    }
  }

  /** No node can take an iteration right now. Nothing is overcommitted: the loop waits. */
  private blocked(loop: LoopRow, refusal: Extract<Placement, { ok: false }>): void {
    const now = this.store.now()
    const account = loop.account_id ? this.deps.accounts.get(loop.account_id) : undefined
    const limitedUntil =
      refusal.rule === 'account_unavailable' && account?.health === 'limited'
        ? (account.healthUntil ?? 0)
        : 0
    if (!refusal.transient) {
      this.halt(loop, refusal.message)
    } else if (account && limitedUntil > now) {
      // Never earlier than a wait this loop already chose (a limit with no reset time).
      const until = Math.max(limitedUntil, loop.backoff_until ?? 0)
      this.backoff(loop, until, r('loop.usageLimit', { account: account.id }), true)
    } else {
      this.backoff(loop, now + this.deps.timing.retryMs, refusal.message)
    }
  }

  /** A worker of a loop hit a usage limit: back off until the reset, or by a doubling delay. */
  private onLimit(accountId: string, until: number, reported: boolean): void {
    const { backoffBaseMs, backoffMaxMs } = this.deps.timing
    for (const worker of this.store.activeWorkers({ accountId })) {
      const loop = worker.loop_id ? this.store.loop(worker.loop_id) : undefined
      if (!loop || (loop.state !== 'running' && loop.state !== 'backoff')) continue
      const wait = Math.min(backoffBaseMs * 2 ** loop.backoff_step, backoffMaxMs)
      this.store.setLoop(loop.id, { backoff_step: reported ? 0 : loop.backoff_step + 1 })
      const at = reported ? until : this.store.now() + wait
      this.backoff(loop, at, r('loop.usageLimit', { account: accountId }), true)
    }
  }

  private overBudget(loop: LoopRow, now: number): { until: number; note: string } | undefined {
    const budget = {
      ...this.deps.settings.get<LoopBudget | undefined>('continuous.budget', {
        project: loop.project,
      }),
      ...LoopBudget.parse(JSON.parse(loop.budget_json)),
    }
    if (budget.hours) {
      const { from, to } = budget.hours
      const window = dailyWindow(now, from, to)
      if (!window.inside) return { until: window.opens, note: r('loop.outsideHours', { from, to }) }
    }
    const perDay = budget.tasksPerDay
    if (perDay && this.store.loopTasksStarted(loop.id, now - DAY_MS) >= perDay) {
      return { until: now + HOUR_MS, note: r('loop.overBudget', { perDay }) }
    }
    return undefined
  }

  // --- how an iteration ends --------------------------------------------------------------------

  /**
   * Closes the attempts whose worker is gone. Returns false while an iteration is in flight, or
   * while one cannot be judged yet (its node is away).
   */
  private async settle(loop: LoopRow): Promise<boolean> {
    if (this.store.activeWorkers({ loopId: loop.id }).length > 0) return false
    for (const attempt of this.store.loopTasks(loop.id, ['claimed'])) {
      if (!(await this.resolve(loop.id, attempt)) || this.closed) return false
    }
    return true
  }

  private async resolve(loopId: string, attempt: LoopTaskRow): Promise<boolean> {
    const loop = this.store.loop(loopId) as LoopRow
    const worker = attempt.worker_id ? this.store.worker(attempt.worker_id) : undefined
    if (!worker) return this.giveBack(loop, attempt, 'released', r('loop.workerNeverStarted'))
    if (worker.state === 'lost') {
      // A node that drops for a moment usually returns with the worker still at work.
      const lostFor = this.store.now() - (worker.ended_at ?? 0)
      if (lostFor < this.deps.timing.lostGraceMs) return false
      // After that the claim is released, and the worker is not taken back if it returns.
      this.deps.workers.abandon(worker.id, 'its loop gave the task to another worker')
      return this.giveBack(loop, attempt, 'released', r('loop.workerLost'))
    }
    const limited = this.store.events(worker.id).some((event) => event.type === 'limit_hit')
    if (limited) return this.giveBack(loop, attempt, 'released', r('loop.accountLimitReached'))
    // As for a thread: the result is that of the last task that has one.
    const outcome = this.store
      .tasks(worker.id)
      .filter((task) => task.state === 'failed' || task.result_summary !== null)
      .at(-1)
    const summary = (outcome?.result_summary ?? '').slice(0, HANDOFF_LENGTH)
    if (outcome?.state !== 'done') {
      const reason = summary || worker.end_reason || r('loop.endedNoResult')
      return this.giveBack(loop, attempt, 'failed', reason, true)
    }
    const queue = this.queue(loop)
    if (queue.kind === 'checklist') {
      // The file decides: a task that left its item unchecked changed nothing.
      const polled = await this.poll(loop, worker.node_id, worker.account_id, queue)
      if (this.closed) return false
      if (!polled.ok && (polled.code === 'node_offline' || polled.code === 'timeout')) return false
      // A file that cannot be read cannot say the item is checked: the task is not done, and
      // reading the queue again pauses the loop if the file stays unreadable.
      if (!polled.ok) {
        return this.giveBack(
          this.store.loop(loopId) as LoopRow,
          attempt,
          'released',
          polled.message,
        )
      }
      if (polled.items.some((item) => item.ref === attempt.source_ref)) {
        const note = r('loop.itemNotChecked', { summary }).trim()
        return this.giveBack(this.store.loop(loopId) as LoopRow, attempt, 'released', note, true)
      }
    } else if (!summary.trim()) {
      return this.giveBack(loop, attempt, 'released', r('loop.itEndedNoResult'), true)
    }
    this.store.tx(() => {
      this.store.setLoopTask(attempt.id, {
        state: 'done',
        result_summary: summary,
        ended_at: this.store.now(),
      })
      this.store.setLoop(loop.id, { failures: 0, backoff_step: 0 })
    })
    return true
  }

  /**
   * An attempt that did not complete: the task is free to be taken again. With `strike` it
   * counts towards the three failed or empty iterations in a row that pause a loop.
   */
  private giveBack(
    loop: LoopRow,
    attempt: LoopTaskRow,
    state: 'failed' | 'released',
    reason: string,
    strike = false,
  ): true {
    const failures = loop.failures + (strike ? 1 : 0)
    const now = this.store.now()
    this.store.tx(() => {
      if (attempt.source_ref === null) {
        // A task of the loop's own list keeps its place: its row waits again, and a copy
        // records the attempt.
        this.store.addLoopTask({
          id: newId('ltk'),
          loopId: loop.id,
          queueKey: attempt.queue_key,
          title: attempt.title,
          state,
          workerId: attempt.worker_id,
          summary: reason,
          claimedAt: attempt.claimed_at,
          endedAt: now,
          createdAt: attempt.created_at,
        })
        this.store.setLoopTask(attempt.id, { state: 'pending', worker_id: null, claimed_at: null })
      } else {
        this.store.setLoopTask(attempt.id, { state, result_summary: reason, ended_at: now })
      }
      if (strike) this.store.setLoop(loop.id, { failures })
    })
    if (strike && failures >= STRIKES && (loop.state === 'running' || loop.state === 'backoff')) {
      const current = this.store.loop(loop.id) as LoopRow
      this.halt(current, r('loop.strikes', { strikes: STRIKES, reason }))
    }
    return true
  }

  /** A stopped loop's worker that does not finish its handoff in time is killed. */
  private enforceStop(loop: LoopRow): void {
    if (loop.state !== 'stopped') return
    const now = this.store.now()
    for (const worker of this.store.activeWorkers({ loopId: loop.id })) {
      const since = this.store.loopTaskOfWorker(worker.id)?.ended_at ?? worker.created_at
      if (now - since > this.deps.timing.stopGraceMs) {
        this.deps.workers.stop(worker.id, 'kill', 'conductor', 'no handoff in time')
      }
    }
  }

  // --- states -----------------------------------------------------------------------------------

  /** Changes the state, keeps the time spent backing off, and records the change once. */
  private move(
    loop: LoopRow,
    state: LoopRow['state'],
    fields: Partial<Pick<LoopRow, 'note' | 'backoff_until' | 'failures'>> = {},
  ): void {
    const now = this.store.now()
    const leaving = loop.state === 'backoff' && state !== 'backoff' && loop.backoff_since !== null
    this.store.setLoop(loop.id, {
      state,
      ...(leaving
        ? {
            backoff_ms: loop.backoff_ms + now - (loop.backoff_since as number),
            backoff_since: null,
          }
        : {}),
      ...(state === 'backoff' && loop.state !== 'backoff' ? { backoff_since: now } : {}),
      ...fields,
    })
    if (loop.state !== state) {
      this.store.audit('conductor', 'loop.state', loop.id, {
        from: loop.state,
        to: state,
        ...(fields.note ? { note: fields.note } : {}),
      })
    }
  }

  /** Waits until `until`. With `tell`, the operator hears it once, not at every retry. */
  private backoff(loop: LoopRow, until: number, note: string, tell = false): void {
    this.move(loop, 'backoff', { backoff_until: until, note })
    if (!tell) return
    // One notice until the loop gets a task done again.
    const done = this.store.loopTaskCounts(loop.id).done ?? 0
    this.deps.chat.notify(
      r('loop.backingOff', { name: loop.name, until: clock(until), note }),
      `loop:${loop.id}:backoff:${done}`,
    )
  }

  /** Something only the operator can fix: the loop pauses and says why. */
  private halt(loop: LoopRow, reason: string): void {
    this.move(loop, 'paused', { note: reason })
    this.deps.chat.notify(
      r('loop.haltedNotice', { name: loop.name, reason }),
      `loop:${loop.id}:paused:${this.store.now()}`,
    )
  }

  // --- the daily report -------------------------------------------------------------------------

  private dailyReport(loop: LoopRow): void {
    const now = this.store.now()
    const reportAt =
      loop.report_at ||
      this.deps.settings.get<string>('continuous.reportAt', { project: loop.project })
    const due = todayAt(now, reportAt)
    if (now < due || (loop.reported_at ?? loop.created_at) >= due) return
    // Nothing is sent for a day on which the loop did nothing.
    const text = this.report(loop)
    if (text) this.deps.chat.notify(text, `loop:${loop.id}:report:${due}`)
    this.store.setLoop(loop.id, {
      reported_at: now,
      backoff_ms: 0,
      ...(loop.backoff_since === null ? {} : { backoff_since: now }),
    })
  }

  /** What a loop did since its last daily report. Undefined when that is nothing, unless forced. */
  report(loop: LoopRow, force = false): string | undefined {
    const now = this.store.now()
    const since = loop.reported_at ?? loop.created_at
    const ended = this.store.loopTasksEnded(loop.id, since)
    const done = ended.filter((task) => task.state === 'done')
    const other = ended.filter((task) => task.state !== 'done')
    const backoff = loop.backoff_ms + (loop.backoff_since === null ? 0 : now - loop.backoff_since)
    if (!force && ended.length === 0 && backoff === 0) return undefined

    const queue = this.queue(loop)
    const link = (task: LoopTaskRow) =>
      queue.kind === 'issues' ? ` https://github.com/${queue.repo}/issues/${task.source_ref}` : ''
    const usage = { tasks: 0, turns: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 }
    for (const json of this.store.loopUsage(loop.id, since)) {
      const one = JSON.parse(json) as Partial<typeof usage>
      usage.tasks += 1
      usage.turns += one.turns ?? 0
      usage.inputTokens += one.inputTokens ?? 0
      usage.outputTokens += one.outputTokens ?? 0
      usage.costUsd += one.costUsd ?? 0
    }
    const used = [
      r('loop.usageTasks', { n: usage.tasks }),
      usage.turns ? r('loop.usageTurns', { n: usage.turns }) : '',
      usage.inputTokens || usage.outputTokens
        ? r('loop.usageTokens', { input: usage.inputTokens, output: usage.outputTokens })
        : '',
      usage.costUsd ? r('loop.usageCost', { usd: usage.costUsd.toFixed(2) }) : '',
    ].filter(Boolean)
    const next =
      queue.kind === 'list'
        ? this.store
            .loopTasks(loop.id, ['pending'])
            .slice(0, 3)
            .map((task) => firstLine(task.title))
            .join('; ') || r('loop.nothingWaiting')
        : r('loop.nextOpenItem', { queue: this.queueName(queue) })
    const waiting =
      loop.state === 'paused'
        ? r('loop.waitingNote', { note: loop.note ?? r('loop.itIsPaused'), name: loop.name })
        : ''
    return [
      r('loop.reportHead', {
        name: loop.name,
        project: loop.project,
        since: clock(since),
        state: loop.state,
      }),
      r('loop.reportDone', { n: done.length }),
      ...done.map((task) => `- ${firstLine(task.title)}${link(task)}`),
      r('loop.reportFailed', { n: other.length }),
      ...other.map(
        (task) =>
          `- ${firstLine(task.title)}: ${firstLine(task.result_summary ?? '').slice(0, 160)}`,
      ),
      r('loop.reportBackoff', { time: duration(backoff) }),
      r('loop.reportUsage', { usage: used.join(', ') }),
      ...(waiting ? [r('loop.reportWaiting', { what: waiting })] : []),
      r('loop.reportNext', { next }),
    ].join('\n')
  }
}

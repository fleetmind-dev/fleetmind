import { EventEmitter } from 'node:events'
import type { ProviderAdapter } from '@fleetmind/adapter-sdk'
import { type Logger, newId } from '@fleetmind/core'
import {
  type ConnectionSpec,
  type Credential,
  checkModel,
  type McpTool,
  type NodeFrameOf,
  Scope,
} from '@fleetmind/protocol'
import type { Account, Accounts } from './accounts.js'
import type { Config } from './config.js'
import type { Hub } from './hub.js'
import type { Policies } from './policies.js'
import type { Projects } from './projects.js'
import { r } from './replies.js'
import { type Placement, type PlacementAccount, type PlacementNode, place } from './scheduler.js'
import type { Settings } from './settings.js'
import {
  ACTIVE_WORKER_STATES,
  type EventRow,
  type ModelFrom,
  type Store,
  type TaskRow,
  type WorkerRow,
} from './store.js'

// shortcut: a fixed warm-up; measuring each worker's real footprint would replace it.
const WARMUP_MS = 60_000

/** What happens to a paused node's running workers (PLAN 5.4). */
export type PauseHow = 'finish' | 'now' | 'move'

export interface SpawnRequest {
  prompt: string
  /** One line saying what the worker is for. Defaults to the start of the prompt. */
  purpose?: string
  node?: string
  account?: string
  /** Node labels the job may use (a profile's allowed nodes); empty or missing means any. */
  nodes?: string[]
  /** Scope input; missing fields mean "nothing" (strict tier, no paths, no secrets). */
  scope?: unknown
  ttlSeconds?: number
  /** Keep the worker for follow-up tasks instead of ending it with its first task. */
  keep?: boolean
  project?: string
  spawnedBy: string
  /** Set for an iteration of a loop: it needs a loop slot on a node that allows loops. */
  loopId?: string
  /** Model and effort; none is the provider's default (PLAN 5.18). */
  model?: string
  effort?: string
}

/** One model or effort as the chat's menu shows it: greyed out with the reason when refused. */
export interface ModelChoice {
  name: string
  allowed: boolean
  reason?: string
}

export type SpawnResult =
  | { ok: true; workerId: string; taskId: string; node: string; account: string }
  | { ok: false; rule: string; message: string; transient: boolean }

interface WorkerEvents {
  /** A worker event was stored. */
  event: [worker: WorkerRow, event: EventRow]
  /** A task ended (done or failed). */
  task: [worker: WorkerRow, task: TaskRow]
  /** A worker reached an end state. */
  ended: [worker: WorkerRow]
  /** An account hit its usage limit. `reported`: the provider said when it resets. */
  limit: [accountId: string, until: number, reported: boolean]
  /** An account passed its soft cap of tasks a day. */
  softCap: [accountId: string, used: number]
}

/** Decided by the policy engine and the vault at the moment an instruction is written. */
export interface WorkerHooks {
  /** The worker's scope right now: what it was spawned with plus its live grants. */
  scopeOf(worker: WorkerRow): Scope
  /** The account credential sealed to the worker's node, or undefined for node-login. */
  credential(worker: WorkerRow): Credential | undefined
  secrets(worker: WorkerRow, scope: Scope): Promise<Record<string, string>>
  /** Token and tools of the worker's MCP bridge. */
  mcp(worker: WorkerRow): { token: string; tools: McpTool[] } | undefined
  /** The connections this worker may use, with their credentials sealed to its node. */
  connections(worker: WorkerRow): Promise<ConnectionSpec[]>
  /** Project context for the job, as one text the node writes next to the work. */
  contextPack(worker: WorkerRow, prompt: string): string | undefined
}

const SUMMARY_LENGTH = 2000
/** Used when a provider reports a limit without saying when it resets. */
/** Usage windows kept per account and node: a few per model is all a provider reports. */
const MAX_USAGE_WINDOWS = 16
/** The furthest a reported reset may lie ahead: past a monthly window, a value is not believed. */
const MAX_RESET_AHEAD_MS = 40 * 86_400_000
const DEFAULT_LIMIT_MS = 5 * 60_000

/**
 * Ephemeral workers (PLAN 5.4, 5.6): placement, the signed spawn and task instructions, the
 * event stream, and what happens when a node goes away. Nothing here waits on a node inside a
 * caller's turn: `spawn`, `send` and `stop` return at once and the rest happens in the
 * background.
 */
export class Workers extends EventEmitter<WorkerEvents> {
  hooks: WorkerHooks = {
    scopeOf: (worker) => Scope.parse(JSON.parse(worker.effective_scope_json)),
    credential: () => undefined,
    secrets: async () => ({}),
    mcp: () => undefined,
    connections: async () => [],
    contextPack: () => undefined,
  }

  private closed = false

  constructor(
    private readonly store: Store,
    private readonly hub: Hub,
    private readonly policies: Policies,
    private readonly accounts: Accounts,
    private readonly adapters: Map<string, ProviderAdapter>,
    private readonly config: Config,
    private readonly settings: Settings,
    private readonly log: Logger,
    private readonly projects?: Projects,
  ) {
    super()
    hub.on('frame', (nodeId, frame) => {
      if (frame.t === 'worker.event') this.onEvent(nodeId, frame)
      else if (frame.t === 'state') this.reconcile(nodeId, frame)
    })
    hub.on('offline', (nodeId) => this.onOffline(nodeId))
  }

  /**
   * The conductor is stopping. An instruction still waiting for its node is left as it is: the
   * next start settles it with what the node reports (see `settle`).
   */
  close(): void {
    this.closed = true
  }

  // --- model and effort (PLAN 5.18) ----------------------------------------------------------

  /**
   * The models and efforts a worker on this node under this account may run with: what the
   * provider offers, narrowed by the account's `caps.models` and the node policy's `models`.
   */
  choices(nodeId: string, accountId: string): { models: ModelChoice[]; efforts: ModelChoice[] } {
    const account = this.accounts.get(accountId)
    const offered = this.adapters.get(account?.provider ?? '')?.capabilities()
    const policy = this.policies.active(nodeId)?.policy
    const label = this.store.node(nodeId)?.label ?? nodeId
    const models = (offered?.models ?? []).map((name): ModelChoice => {
      const listed = account?.caps.models
      if (listed && !listed.includes(name)) {
        return { name, allowed: false, reason: `account ${accountId} does not offer it` }
      }
      if (!checkModel(policy ?? null, name).ok) {
        return { name, allowed: false, reason: `the policy of ${label} does not allow it` }
      }
      return { name, allowed: true }
    })
    const efforts = (offered?.efforts ?? []).map((name) => ({ name, allowed: true }))
    return { models, efforts }
  }

  /**
   * The model and effort a new worker runs with when the request names none (PLAN 5.18): the
   * project's, then the node's, then the account's default; none is the provider's default.
   * Each is resolved on its own, and a default this node and account may not run is passed
   * over for the next one, so a default never refuses work (decision 275).
   */
  defaults(
    nodeId: string,
    accountId: string,
    project?: string,
  ): { model?: string; effort?: string; modelFrom?: ModelFrom; effortFrom?: ModelFrom } {
    const { models, efforts } = this.choices(nodeId, accountId)
    const caps = this.accounts.get(accountId)?.caps
    const level = (key: string, where: { nodeId?: string; project?: string }) => {
      const found = this.settings.effective(key, where)
      return found.source === 'project' || found.source === 'node'
        ? (found.value as string | undefined) || undefined
        : undefined
    }
    const pick = (kind: 'model' | 'effort', list: ModelChoice[], own: string | undefined) => {
      const key = `workers.${kind}`
      const levels: Array<[string | undefined, ModelFrom]> = [
        [project ? level(key, { project }) : undefined, 'project'],
        [level(key, { nodeId }), 'node'],
        [own, 'account'],
      ]
      return levels.find(
        ([name]) => name !== undefined && list.some((item) => item.name === name && item.allowed),
      )
    }
    const model = pick('model', models, caps?.defaultModel)
    const effort = pick('effort', efforts, caps?.defaultEffort)
    return {
      ...(model ? { model: model[0], modelFrom: model[1] } : {}),
      ...(effort ? { effort: effort[0], effortFrom: effort[1] } : {}),
    }
  }

  /**
   * The master's model and effort (PLAN 5.18): the `master.model` and `master.effort`
   * settings (the configuration's values until the operator changes them), else its
   * account's default, else the provider's.
   */
  masterPair(): {
    model: string | null
    effort: string | null
    modelFrom: 'master' | 'account' | null
    effortFrom: 'master' | 'account' | null
  } {
    const caps = this.accounts.get(this.config.master.account)?.caps
    const one = (key: string, own: string | undefined) => {
      const set = this.settings.get<string>(key)
      if (set) return { name: set, from: 'master' as const }
      return own ? { name: own, from: 'account' as const } : { name: null, from: null }
    }
    const model = one('master.model', caps?.defaultModel)
    const effort = one('master.effort', caps?.defaultEffort)
    return {
      model: model.name,
      effort: effort.name,
      modelFrom: model.from,
      effortFrom: effort.from,
    }
  }

  /** What the master's model menu offers: its account's models and efforts. */
  masterChoices(): { models: ModelChoice[]; efforts: ModelChoice[] } {
    const { models, efforts } = this.accounts.offers(this.config.master.account)
    return {
      models: models.map((name) => ({ name, allowed: true })),
      efforts: efforts.map((name) => ({ name, allowed: true })),
    }
  }

  /** Why a model or effort setting may not take this value (Settings.check). */
  checkSetting(key: string, value: unknown): string | undefined {
    if (typeof value !== 'string' || value === '') return undefined
    if (key === 'master.model' || key === 'master.effort') {
      const { models, efforts } = this.accounts.offers(this.config.master.account)
      const list = key === 'master.model' ? models : efforts
      if (list.includes(value)) return undefined
      const account = this.config.master.account
      if (!account) return r('webchat.masterModel')
      return r('setting.masterNoModel', { account, model: value })
    }
    if (key === 'workers.model' || key === 'workers.effort') {
      const offered = [...this.adapters.values()].map((adapter) => adapter.capabilities())
      const model = key === 'workers.model'
      if (offered.some((caps) => (model ? caps.models : caps.efforts)?.includes(value))) {
        return undefined
      }
      return model
        ? r('setting.noModel', { model: value })
        : r('setting.noEffort', { effort: value })
    }
    return undefined
  }

  /** Why this pair may not run on that node under that account, or undefined when it may. */
  private refusedChoice(
    nodeId: string,
    accountId: string,
    model: string | undefined,
    effort: string | undefined,
  ): { rule: string; message: string } | undefined {
    const { models, efforts } = this.choices(nodeId, accountId)
    if (model !== undefined) {
      const found = models.find((item) => item.name === model)
      if (!found) return { rule: 'model_unknown', message: r('worker.noModel', { model }) }
      if (!found.allowed) {
        return {
          rule: 'model_not_allowed',
          message: r('worker.modelNotAllowed', { model, reason: found.reason }),
        }
      }
    }
    if (effort !== undefined && !efforts.some((item) => item.name === effort)) {
      return { rule: 'effort_unknown', message: r('worker.noEffort', { effort }) }
    }
    return undefined
  }

  /** What a worker's chat menu offers, with the pair it runs with now. */
  modelOptions(workerId: string) {
    const worker = this.store.worker(workerId)
    if (!worker) return undefined
    return {
      model: worker.model,
      effort: worker.effort,
      ...this.choices(worker.node_id, worker.account_id),
    }
  }

  /**
   * Changes the model and effort of a worker for its next turn (PLAN 5.18). The running turn
   * goes on as it is; the node starts the next one with the new pair, on the same session.
   */
  setModel(
    workerId: string,
    choice: { model?: string | null; effort?: string | null },
    actor: string,
  ): { ok: true } | { ok: false; message: string } {
    const worker = this.store.worker(workerId)
    if (!worker || (worker.state !== 'starting' && worker.state !== 'running')) {
      return { ok: false, message: r('worker.notRunning') }
    }
    // Missing keeps that part; empty (null) clears the chat's choice, so the defaults chain
    // (project, node, account, provider) applies again, as for a new task (PLAN 5.18).
    const fallback = this.defaults(worker.node_id, worker.account_id, worker.project ?? undefined)
    const part = (
      chosen: string | null | undefined,
      now: string | null,
      nowFrom: ModelFrom | null,
      inherited: string | undefined,
      inheritedFrom: ModelFrom | undefined,
    ): [string | null, ModelFrom | null] =>
      chosen === undefined
        ? [now, nowFrom]
        : chosen === null
          ? [inherited ?? null, inheritedFrom ?? null]
          : [chosen, 'chat']
    const [model, modelFrom] = part(
      choice.model,
      worker.model,
      worker.model_from,
      fallback.model,
      fallback.modelFrom,
    )
    const [effort, effortFrom] = part(
      choice.effort,
      worker.effort,
      worker.effort_from,
      fallback.effort,
      fallback.effortFrom,
    )
    const refused = this.refusedChoice(
      worker.node_id,
      worker.account_id,
      model ?? undefined,
      effort ?? undefined,
    )
    if (refused) {
      this.store.audit(actor, 'worker.model_refused', workerId, { model, effort, ...refused })
      return { ok: false, message: refused.message }
    }
    this.store.setWorkerModel(workerId, model, effort, modelFrom, effortFrom)
    this.store.audit(actor, 'worker.model', workerId, {
      from: { model: worker.model, effort: worker.effort },
      to: { model, effort },
    })
    return { ok: true }
  }

  // --- placement ------------------------------------------------------------------------------

  private placementNodes(project?: string): PlacementNode[] {
    return this.store.nodes().map((node) => {
      // The limits are live settings: read for every placement, capped by the node policy.
      const where = { nodeId: node.id, project }
      return {
        id: node.id,
        label: node.label,
        online: this.hub.isOnline(node.id),
        paused: node.paused_at !== null,
        policy: this.policies.active(node.id)?.policy ?? null,
        metrics: this.metricsWithReservations(node.id, node.last_metrics_json),
        preference: node.preference,
        activeWorkers: this.store.activeWorkers({ nodeId: node.id }).length,
        loopWorkers: this.store.loopWorkersOnNode(node.id),
        limits: {
          maxWorkers: this.settings.get<number>('limits.maxWorkers', where),
          minFreeMemMB: this.settings.get<number | undefined>('limits.minFreeMemMB', where),
          loops: this.settings.get<boolean>('continuous.enabled', where),
          maxLoopWorkers: this.settings.get<number>('continuous.maxLoopWorkers', where),
        },
      }
    })
  }

  /**
   * The node's last report, less the memory of workers started in the last minute: a new
   * worker has not used its memory yet when the node next reports, so back-to-back jobs
   * would otherwise all fit the same free memory (PLAN 5.4: never overcommit).
   */
  private metricsWithReservations(nodeId: string, json: string | null): PlacementNode['metrics'] {
    if (!json) return null
    const metrics = JSON.parse(json) as NonNullable<PlacementNode['metrics']>
    const since = this.store.now() - WARMUP_MS
    let reserved = 0
    for (const worker of this.store.activeWorkers({ nodeId })) {
      if (worker.created_at < since) continue
      reserved +=
        this.adapters.get(worker.adapter)?.minFreeMemMB ?? this.config.placement.defaultMinFreeMemMB
    }
    return { ...metrics, freeMemMB: Math.max(0, metrics.freeMemMB - reserved) }
  }

  /** Tasks an account may run in 24 hours: its own caps, or the operator's settings. */
  usageCaps(account: Account): { soft?: number; hard?: number } {
    return {
      soft: account.caps.softTasksPerDay ?? this.settings.get('limits.usageSoftCap'),
      hard: account.caps.hardTasksPerDay ?? this.settings.get('limits.usageHardCap'),
    }
  }

  private placementAccount(account: Account, project?: string): PlacementAccount {
    // Usage guard (PLAN 5.5): tasks in the last 24 hours against the account's caps.
    const { soft: softTasksPerDay, hard: hardTasksPerDay } = this.usageCaps(account)
    const used =
      softTasksPerDay || hardTasksPerDay
        ? this.store.tasksSince(account.id, this.store.now() - 24 * 3_600_000)
        : 0
    if (softTasksPerDay && used >= softTasksPerDay) this.emit('softCap', account.id, used)
    // Provider usage windows (PLAN 5.24): the fullest one the account's workers reported.
    const fullest = this.accounts.fullest(account.id)
    const hardPercent = this.settings.get<number>('limits.usageHardPercent')
    const capped =
      hardTasksPerDay && used >= hardTasksPerDay
        ? `account ${account.id} reached its cap of ${hardTasksPerDay} tasks a day`
        : fullest !== null && fullest >= hardPercent
          ? `account ${account.id} has used ${fullest}% of a usage window (limit ${hardPercent}%)`
          : null
    return {
      id: account.id,
      adapter: account.provider,
      nodeIds: account.nodeIds,
      // The account's own limit is the ceiling; the setting is the preference inside it.
      maxConcurrent: Math.min(
        account.maxConcurrent,
        this.settings.get<number>('limits.maxConcurrentPerAccount', { project }),
      ),
      activeWorkers: this.store.activeWorkers({ accountId: account.id }).length,
      unavailable: this.accounts.unavailable(account) ?? capped,
      deliversCredential: account.credentialMode !== 'node-login',
      nearLimit:
        fullest !== null && fullest >= this.settings.get<number>('limits.usageSoftPercent'),
      minFreeMemMB:
        this.adapters.get(account.provider)?.minFreeMemMB ??
        this.config.placement.defaultMinFreeMemMB,
    }
  }

  /** Where a job would run, without starting anything. */
  plan(request: {
    node?: string
    account?: string
    nodes?: string[]
    scope: Scope
    loop?: boolean
    project?: string
  }): Placement {
    const pins = this.projects?.constraint(request.project)
    return place(
      { ...request, project: pins && { name: request.project as string, ...pins } },
      this.placementNodes(request.project),
      this.accounts.list().map((account) => this.placementAccount(account, request.project)),
      this.config.placement,
    )
  }

  /** True when a job with this placement and scope could start right now. Audits nothing. */
  canPlace(request: {
    node?: string
    account?: string
    nodes?: string[]
    scope?: unknown
    project?: string
  }): boolean {
    return this.planFor(request).ok
  }

  /** Where a job with this placement and scope would start right now, or why it cannot. */
  planFor(request: {
    node?: string
    account?: string
    nodes?: string[]
    scope?: unknown
    project?: string
  }): Placement {
    const scope = Scope.safeParse(request.scope ?? {})
    if (!scope.success) {
      const message = r('worker.invalidScope', { problem: scope.error.issues[0]?.message })
      return { ok: false, rule: 'bad_scope', message, transient: false, refused: [] }
    }
    return this.plan({ ...request, scope: scope.data })
  }

  /**
   * The nodes that could run a job once what passes by itself has passed (offline, paused, busy,
   * short of memory): their policy, accounts and the project allow it (PLAN 5.30). With none,
   * `refusal` says why, rule by rule.
   */
  capable(request: {
    node?: string
    account?: string
    nodes?: string[]
    scope?: unknown
    project?: string
  }): { nodes: string[]; refusal?: string } {
    const scope = Scope.safeParse(request.scope ?? {})
    if (!scope.success) {
      return {
        nodes: [],
        refusal: r('worker.invalidScope', { problem: scope.error.issues[0]?.message }),
      }
    }
    const labels = request.node ? [request.node] : this.store.nodes().map((node) => node.label)
    const nodes = labels.filter((label) => {
      const placed = this.plan({ ...request, node: label, scope: scope.data })
      return placed.ok || placed.transient
    })
    if (nodes.length > 0) return { nodes }
    const placed = this.plan({ ...request, scope: scope.data })
    return { nodes, refusal: placed.ok ? r('placement.noNodes') : placed.message }
  }

  // --- spawn, send, stop ------------------------------------------------------------------------

  /** Places a job and starts a worker for it. Refusals name the rule that failed. */
  spawn(request: SpawnRequest): SpawnResult {
    const refuse = (rule: string, message: string, transient = false): SpawnResult => {
      this.store.audit(request.spawnedBy, 'worker.refused', request.node ?? null, {
        rule,
        message,
        account: request.account,
      })
      return { ok: false, rule, message, transient }
    }
    if (this.frozen) {
      return refuse('conductor_moving', 'the master is moving to another machine', true)
    }
    const parsed = Scope.safeParse(request.scope ?? {})
    if (!parsed.success)
      return refuse(
        'bad_scope',
        r('worker.invalidScope', { problem: parsed.error.issues[0]?.message }),
      )
    const scope = parsed.data
    if (request.project) {
      try {
        this.projects?.ensure(request.project, request.spawnedBy)
      } catch (error) {
        return refuse('bad_project', (error as Error).message)
      }
    }
    const placement = this.plan({
      node: request.node,
      account: request.account,
      nodes: request.nodes,
      scope,
      loop: request.loopId !== undefined,
      project: request.project,
    })
    if (!placement.ok) return refuse(placement.rule, placement.message, placement.transient)
    const { node, account } = placement
    const adapter = this.adapters.get(account.adapter)
    if (!adapter) return refuse('adapter_unavailable', `no adapter ${account.adapter}`)
    try {
      adapter.permissions(scope)
    } catch (error) {
      return refuse('tool_not_allowed', (error as Error).message)
    }
    const choice = this.refusedChoice(node.id, account.id, request.model, request.effort)
    if (choice) return refuse(choice.rule, choice.message)
    const fallback = this.defaults(node.id, account.id, request.project)
    const model = request.model ?? fallback.model
    const effort = request.effort ?? fallback.effort

    const workerId = newId('wrk')
    const taskId = newId('tsk')
    const ttlSeconds = Math.min(
      request.ttlSeconds ??
        this.settings.get<number>('workers.defaultTtlSeconds', {
          nodeId: node.id,
          project: request.project,
        }),
      this.settings.get<number>('workers.maxTtlSeconds', {
        nodeId: node.id,
        project: request.project,
      }),
    )
    this.store.tx(() => {
      this.store.addWorker({
        id: workerId,
        nodeId: node.id,
        accountId: account.id,
        adapter: account.adapter,
        purpose: (request.purpose ?? request.prompt).slice(0, 200),
        scopeJson: JSON.stringify(scope),
        // What the settings say now is what this worker keeps, whatever changes later.
        settingsJson: JSON.stringify(
          this.settings.snapshot({ nodeId: node.id, project: request.project }),
        ),
        ttlSeconds,
        spawnedBy: request.spawnedBy,
        project: request.project,
        keep: request.keep ?? false,
        loopId: request.loopId,
        model,
        effort,
        modelFrom: request.model !== undefined ? 'chat' : fallback.modelFrom,
        effortFrom: request.effort !== undefined ? 'chat' : fallback.effortFrom,
      })
      this.store.addTask(taskId, workerId, this.store.addText(newId('txt'), request.prompt))
      this.store.audit(request.spawnedBy, 'worker.spawned', workerId, {
        node: node.label,
        account: account.id,
        tier: scope.tier,
      })
    })
    void this.launch(workerId, taskId, request.prompt)
    return { ok: true, workerId, taskId, node: node.label, account: account.id }
  }

  /**
   * Skills a new worker loads (PLAN 5.16): what `skills.enabled` names, or every skill the node
   * reported. The node keeps only those its own policy lists; a setting never widens that.
   */
  private skillsFor(nodeId: string, enabled: unknown): string[] {
    const metrics = this.store.node(nodeId)?.last_metrics_json
    const installed = ((metrics ? JSON.parse(metrics) : {}).skills ?? []) as Array<{ name: string }>
    const names = installed.map((skill) => skill.name)
    return Array.isArray(enabled) ? names.filter((name) => enabled.includes(name)) : names
  }

  private async launch(workerId: string, taskId: string, prompt: string): Promise<void> {
    const worker = this.store.worker(workerId) as WorkerRow
    const account = this.accounts.get(worker.account_id)
    let credential: Credential | undefined
    let connections: ConnectionSpec[]
    try {
      credential = this.hooks.credential(worker)
      connections = await this.hooks.connections(worker)
    } catch (error) {
      if (this.closed) return
      return this.failed(workerId, taskId, 'credential_refused', (error as Error).message)
    }
    if (this.closed) return
    // What the settings said when the worker was created: its node acts on these.
    const recorded = JSON.parse(worker.effective_settings_json) as Record<string, unknown>
    const spawned = await this.hub.instruct(worker.node_id, {
      op: 'worker.spawn',
      workerId,
      credential,
      mcp: this.hooks.mcp(worker),
      connections,
      settings: {
        omitAi: recorded['attribution.omitAi'] !== false,
        allowBranded: (recorded['attribution.allowBranded'] as string[] | undefined) ?? [],
        allowTerms: (recorded['attribution.allowTerms'] as string[] | undefined) ?? [],
        gitIdentity: (recorded['git.identity'] as string | null | undefined) ?? undefined,
        chatLanguage: (recorded['chat.language'] as string | undefined) ?? 'en',
        outputLanguage: (recorded['output.language'] as string | undefined) ?? 'en',
      },
      contextPack: this.hooks.contextPack(worker, prompt),
      skills: this.skillsFor(worker.node_id, recorded['skills.enabled']),
      accountId: worker.account_id,
      adapter: worker.adapter,
      ttlSeconds: worker.ttl_seconds,
      limits: {
        ...(this.config.workers.cpuSeconds ? { cpuSeconds: this.config.workers.cpuSeconds } : {}),
        ...(this.config.workers.memoryMB ? { memoryMB: this.config.workers.memoryMB } : {}),
      },
      classification: account?.caps.classification ?? 'personal',
      artifactRule: account?.caps.artifacts ?? { leaveHome: true },
      model: worker.model ?? undefined,
      effort: worker.effort ?? undefined,
    })
    if (this.closed) return
    if (!spawned.ok) {
      // A copy the node holds from an earlier attempt (`duplicate_worker`) is stopped there too.
      return this.failed(workerId, taskId, spawned.code, spawned.message)
    }
    if (this.closed || this.store.worker(workerId)?.state !== 'starting') return
    this.store.setWorkerState(workerId, 'running')
    await this.dispatch(workerId, taskId, prompt, false)
    // The conductor may have stopped while that was in flight: its store is closed then.
    if (this.closed) return
    // Follow-ups that arrived while the worker was still starting go out now, in order.
    for (const task of this.store.tasks(workerId)) {
      const text = task.state === 'queued' ? this.store.text(task.prompt_ref) : undefined
      if (text !== undefined) await this.dispatch(workerId, task.id, text, true)
    }
  }

  private async dispatch(
    workerId: string,
    taskId: string,
    prompt: string,
    followUp: boolean,
  ): Promise<void> {
    const worker = this.store.worker(workerId) as WorkerRow
    const adapter = this.adapters.get(worker.adapter) as ProviderAdapter
    const scope = this.hooks.scopeOf(worker)
    let secrets: Record<string, string>
    try {
      // The vault releases each secret by name, for this worker, sealed to its node.
      secrets = await this.hooks.secrets(worker, scope)
    } catch (error) {
      if (this.closed) return
      return this.failed(workerId, taskId, 'secret_refused', (error as Error).message)
    }
    if (this.closed) return
    const sent = await this.hub.instruct(worker.node_id, {
      op: 'worker.task',
      workerId,
      taskId,
      prompt,
      scope,
      secrets,
      permissions: adapter.permissions(scope),
      resume: worker.session_ref ?? undefined,
      followUp,
      // Read now, not at spawn: a change from the chat applies from the next turn on.
      model: this.store.worker(workerId)?.model ?? undefined,
      effort: this.store.worker(workerId)?.effort ?? undefined,
    })
    if (this.closed) return
    if (!sent.ok) return this.failed(workerId, taskId, sent.code, sent.message)
    if (this.store.task(taskId)?.state === 'queued') this.store.setTaskState(taskId, 'running')
  }

  /** The node refused or did not answer: the task fails and the worker ends with it. */
  private failed(workerId: string, taskId: string, code: string, message: string): void {
    this.log.warn('a node refused or did not answer an instruction', { worker: workerId, code })
    this.store.audit('node', 'instruction.refused', workerId, { code, message })
    this.finishTask(workerId, taskId, false, message)
    const worker = this.store.worker(workerId)
    if (worker && (worker.state === 'starting' || !worker.keep)) {
      // The node may hold it anyway (started, or the answer was lost): it is not left idle there.
      void this.hub.instruct(worker.node_id, {
        op: 'worker.stop',
        workerId,
        mode: 'kill',
        reason: code,
      })
      this.end(worker, 'failed', code)
    }
  }

  /** Sends another task to a worker that was kept, or a correction to a busy one. */
  send(
    workerId: string,
    prompt: string,
    options: { followUp?: boolean; actor: string },
  ): { ok: true; taskId: string } | { ok: false; rule: string; message: string } {
    const worker = this.store.worker(workerId)
    if (worker?.state !== 'running' && worker?.state !== 'starting') {
      return { ok: false, rule: 'not_running', message: r('worker.notRunning') }
    }
    // A task that was sent but not yet confirmed by the node counts: the worker is taken.
    const busy = this.store
      .tasks(workerId)
      .some((task) => task.state === 'running' || task.state === 'queued')
    if (busy && !options.followUp) {
      return { ok: false, rule: 'busy', message: r('worker.busy') }
    }
    const taskId = newId('tsk')
    this.store.addTask(taskId, workerId, this.store.addText(newId('txt'), prompt))
    this.store.audit(options.actor, 'worker.task', workerId, { followUp: busy })
    // A worker that is still starting gets it right after its first task (see `launch`).
    if (worker.state === 'running') void this.dispatch(workerId, taskId, prompt, busy)
    return { ok: true, taskId }
  }

  /** Ends a worker. The row changes at once; the node is told in the background. */
  stop(workerId: string, mode: 'graceful' | 'kill', actor: string, reason = 'stopped'): boolean {
    const worker = this.store.worker(workerId)
    if (worker?.state === 'lost') {
      // Its node is away: given up now, so reconciliation stops it there instead of taking it back.
      this.store.audit(actor, 'worker.stop', workerId, { mode, reason })
      this.abandon(workerId, reason)
      return true
    }
    if (!worker || (worker.state !== 'starting' && worker.state !== 'running')) return false
    this.store.audit(actor, 'worker.stop', workerId, { mode, reason })
    void this.hub.instruct(worker.node_id, { op: 'worker.stop', workerId, mode, reason })
    this.end(worker, 'stopped', reason)
    return true
  }

  /**
   * Moves a running thread's work off a node: set by the threads. Returns false for a worker
   * that is not part of a thread, which is then stopped like with `now`.
   */
  relocate: (worker: WorkerRow, from: string, to: string | undefined, actor: string) => boolean =
    () => false

  /**
   * Pauses a node: placement skips it until it is resumed. Its running workers finish (`finish`),
   * are stopped at once (`now`), or save their work and continue on another node (`move`, to
   * `to` or wherever placement allows). Pausing only narrows what may run: no approval.
   */
  pauseNode(label: string, how: PauseHow, actor: string, request?: string, to?: string): string {
    const node = this.store.nodeByLabel(label)
    if (!node) throw new Error(`there is no node named ${label}`)
    if (to !== undefined && (to === label || !this.store.nodeByLabel(to)))
      throw new Error(r('node.badMoveTarget', { node: to }))
    const running = this.store.activeWorkers({ nodeId: node.id })
    if (node.paused_at === null) {
      this.store.setNodePaused(node.id, actor)
      const now = how === 'now'
      this.store.audit(actor, 'node.paused', node.id, {
        now,
        how,
        to,
        running: running.length,
        request,
      })
    }
    if (how === 'finish') return r('node.pausedFinish', { node: label, n: running.length })
    let moving = 0
    for (const worker of running) {
      if (how === 'move' && this.relocate(worker, label, to, actor)) moving++
      else this.stop(worker.id, 'graceful', actor, 'node paused')
    }
    if (how === 'now') return r('node.pausedStopped', { node: label, n: running.length })
    const where = to ?? r('node.anotherNode')
    return r('node.pausedMoving', {
      node: label,
      n: moving,
      where,
      stopped: running.length - moving,
    })
  }

  resumeNode(label: string, actor: string, request?: string): string {
    const node = this.store.nodeByLabel(label)
    if (!node) throw new Error(`there is no node named ${label}`)
    if (node.paused_at === null) return r('node.notPaused', { node: label })
    this.store.setNodePaused(node.id, null)
    this.store.audit(actor, 'node.resumed', node.id, { request })
    return r('node.resumed', { node: label })
  }

  /**
   * The job is over: tell the node to end the worker. The row changes when the node reports
   * the end, so a worker that expired or crashed at the same moment keeps its real reason.
   */
  /** A reported reset time, no further ahead than any provider window lasts. */
  private clampReset(at: number): number {
    return Math.min(at, this.store.now() + MAX_RESET_AHEAD_MS)
  }

  private release(worker: WorkerRow): void {
    void this.hub.instruct(worker.node_id, {
      op: 'worker.stop',
      workerId: worker.id,
      mode: 'graceful',
      reason: 'job done',
    })
  }

  logs(workerId: string, last = 50): EventRow[] {
    return this.store.events(workerId, { last })
  }

  // --- what nodes report ----------------------------------------------------------------------

  private onEvent(nodeId: string, frame: NodeFrameOf<'worker.event'>): void {
    const worker = this.store.worker(frame.workerId)
    // A node can only speak for its own workers.
    if (worker && worker.node_id !== nodeId) return
    if (!worker) {
      // Not in this store (it was restored, or the row is gone): tell the node to drop it.
      this.hub.sendFrame(nodeId, { t: 'ack', workerId: frame.workerId, seq: frame.seq })
      void this.hub.instruct(nodeId, {
        op: 'worker.stop',
        workerId: frame.workerId,
        mode: 'kill',
        reason: 'unknown to the conductor',
      })
      return
    }
    // The conductor failed it (a start or task whose answer timed out), yet the node runs it:
    // told once to stop, so it does not work on until its time to live. (A `stop` the
    // conductor sent is left to finish gracefully.)
    if (frame.event.type === 'ended') this.stopsSent.delete(worker.id)
    else if (worker.state === 'failed' && !this.stopsSent.has(worker.id)) {
      this.stopsSent.add(worker.id)
      void this.hub.instruct(nodeId, {
        op: 'worker.stop',
        workerId: worker.id,
        mode: 'kill',
        reason: 'not active in the conductor',
      })
    }
    try {
      // One transaction per event: the event, the task and thread it finishes and the reply it
      // queues are stored together or not at all. If the conductor dies in between, nothing of
      // it is stored, the node sends the event again, and it is handled from the start.
      this.store.tx(() => this.apply(worker, frame))
    } catch (error) {
      // Not acknowledged: the node keeps the event and sends it again when it reconnects.
      // shortcut: acks are cumulative, so a later event's ack drops it on the node too; a
      // per-worker retry queue would close that if storing ever fails for passing reasons.
      this.log.error('handling a worker event failed', { worker: worker.id, err: error })
      return
    }
    // Acknowledged last: an event the conductor did not finish handling is sent again.
    this.hub.sendFrame(nodeId, { t: 'ack', workerId: frame.workerId, seq: frame.seq })
  }

  private apply(worker: WorkerRow, frame: NodeFrameOf<'worker.event'>): void {
    const { event } = frame
    const fresh = this.store.addEvent({
      workerId: worker.id,
      taskId: frame.taskId,
      seq: frame.seq,
      ts: frame.ts,
      type: event.type,
      payload: event,
    })
    if (fresh) this.emit('event', worker, this.store.events(worker.id, { last: 1 })[0] as EventRow)

    // What follows is safe to run twice. A conductor that died right after storing an event
    // gets it again from the node and finishes what it had started.
    if (event.type === 'done') {
      if (typeof event.sessionRef === 'string') {
        this.store.setWorkerSession(worker.id, event.sessionRef)
      }
      const usage = event.usage ? JSON.stringify(event.usage) : undefined
      const summary = typeof event.result === 'string' ? event.result : undefined
      this.finishTask(worker.id, frame.taskId, event.ok === true, summary, usage)
      // A worker is one job: it ends with its task unless it was kept for follow-ups.
      const current = this.store.worker(worker.id) as WorkerRow
      if (current.state === 'running' && !current.keep && !this.unfinished(worker.id)) {
        this.release(current)
      }
    } else if (event.type === 'ended') {
      const state = event.state === 'expired' || event.state === 'failed' ? event.state : 'stopped'
      this.end(worker, state, typeof event.reason === 'string' ? event.reason : state)
    } else if (fresh && event.type === 'limits' && Array.isArray(event.windows)) {
      const known = new Set(
        this.store
          .accountUsage(worker.account_id)
          .filter((row) => row.node_id === worker.node_id)
          .map((row) => row.window),
      )
      for (const window of (event.windows as unknown[]).slice(0, 8)) {
        const { window: name, usedPercent, resetAt } = (window ?? {}) as Record<string, unknown>
        // `session`, `weekly`, or a per-model window such as `weekly:opus`.
        if (typeof name !== 'string' || !/^[\w-]{1,32}(:[\w-]{1,32})?$/.test(name)) continue
        // A worker's stream is not trusted to grow the table without end.
        if (!known.has(name) && known.size >= MAX_USAGE_WINDOWS) continue
        known.add(name)
        this.store.setAccountUsage(worker.account_id, worker.node_id, {
          window: name,
          usedPercent:
            typeof usedPercent === 'number' && usedPercent >= 0 && usedPercent <= 100
              ? usedPercent
              : undefined,
          resetAt: typeof resetAt === 'number' ? this.clampReset(resetAt) : undefined,
        })
      }
    } else if (fresh && event.type === 'limit_hit') {
      // A reset already passed (a skewed clock, a stale message) counts as none: no wait at all
      // would let every retry run into the limit again.
      const reported = typeof event.resetAt === 'number' && event.resetAt > this.store.now()
      const until = reported
        ? this.clampReset(event.resetAt as number)
        : this.store.now() + DEFAULT_LIMIT_MS
      this.accounts.limit(worker.account_id, until)
      this.emit('limit', worker.account_id, until, reported)
    } else if (fresh && event.type === 'error' && event.code === 'permission_denied') {
      // A worker reached for something its permission settings do not allow (PLAN 5.10).
      const detail = (event.detail ?? {}) as { tool?: unknown; input?: unknown }
      this.store.audit(`worker:${worker.id}`, 'worker.denied', worker.id, {
        tool: detail.tool,
        input: JSON.stringify(detail.input ?? null).slice(0, 300),
      })
    }
  }

  /** A queued or running task, or an access request the operator has not answered yet. */
  private unfinished(workerId: string): boolean {
    return (
      this.store
        .tasks(workerId)
        .some((task) => task.state === 'queued' || task.state === 'running') ||
      this.store.pendingAccessRequests(workerId).length > 0
    )
  }

  private finishTask(
    workerId: string,
    taskId: string,
    ok: boolean,
    summary?: string,
    usageJson?: string,
  ): void {
    const task = this.store.task(taskId)
    // A node names the task in its own report: one of another worker's is not its to finish.
    if (!task || task.worker_id !== workerId) return
    if (task.state === 'done' || task.state === 'failed') return
    this.store.setTaskState(taskId, ok ? 'done' : 'failed', {
      summary: summary?.slice(0, SUMMARY_LENGTH),
      usageJson,
    })
    const worker = this.store.worker(workerId)
    if (worker) this.emit('task', worker, this.store.task(taskId) as TaskRow)
  }

  /** Moves a worker to an end state once, fails what it left unfinished, and says so. */
  private end(
    worker: WorkerRow,
    state: 'stopped' | 'failed' | 'expired' | 'lost',
    reason: string,
  ): void {
    const current = this.store.worker(worker.id)
    if (!current || (current.state !== 'starting' && current.state !== 'running')) return
    this.store.setWorkerState(worker.id, state, reason)
    if (state !== 'lost') {
      for (const task of this.store.tasks(worker.id)) {
        if (task.state === 'queued' || task.state === 'running') {
          this.finishTask(worker.id, task.id, false, r('worker.taskEnded', { state, reason }))
        }
      }
    }
    this.store.audit('conductor', 'worker.ended', worker.id, { state, reason })
    this.emit('ended', this.store.worker(worker.id) as WorkerRow)
  }

  /**
   * Gives up on a lost worker, so that what it was doing can be handed to another one. If its
   * node returns still running it, reconciliation stops it there instead of taking it back.
   */
  abandon(workerId: string, reason: string): void {
    const worker = this.store.worker(workerId)
    if (worker?.state !== 'lost') return
    this.store.setWorkerState(workerId, 'stopped', reason)
    for (const task of this.store.tasks(workerId)) {
      if (task.state === 'queued' || task.state === 'running') {
        this.finishTask(workerId, task.id, false, r('worker.taskLost', { reason }))
      }
    }
    this.store.audit('conductor', 'worker.abandoned', workerId, { reason })
  }

  /** A node went away: its workers are `lost` until it comes back and says what it still runs. */
  private onOffline(nodeId: string): void {
    for (const worker of this.store.activeWorkers({ nodeId }))
      this.end(worker, 'lost', 'node offline')
  }

  /**
   * A node (re)connected and listed its workers. What it still runs is running again at once.
   * Everything else is settled a moment later, after the node has re-sent the events it was
   * holding: only then is it known whether a task ended while nobody was listening.
   */
  private reconcile(nodeId: string, state: NodeFrameOf<'state'>): void {
    const reported = new Map(state.workers.map((worker) => [worker.workerId, worker.busy]))
    for (const worker of this.store.workersOnNode(nodeId, ['lost'])) {
      if (!reported.has(worker.id)) continue
      // Still on the node: the connection dropped, the job did not.
      this.store.setWorkerState(worker.id, 'running')
      this.store.audit('conductor', 'worker.reattached', worker.id)
    }
    for (const workerId of reported.keys()) {
      const worker = this.store.worker(workerId)
      if (worker?.node_id === nodeId && ACTIVE_WORKER_STATES.includes(worker.state)) continue
      // The node runs something this store considers over, or never knew.
      void this.hub.instruct(nodeId, {
        op: 'worker.stop',
        workerId,
        mode: 'kill',
        reason: 'not active in the conductor',
      })
    }
    const generation = (this.generations.get(nodeId) ?? 0) + 1
    this.generations.set(nodeId, generation)
    const at = this.store.now()
    const timer = setTimeout(() => {
      if (this.generations.get(nodeId) === generation && this.hub.isOnline(nodeId)) {
        this.settle(nodeId, reported, at)
      }
    }, this.settleMs)
    timer.unref()
  }

  private readonly generations = new Map<string, number>()
  /** Workers already told to stop because they ended here; one stop each is enough. */
  private readonly stopsSent = new Set<string>()
  /** How long a reconnecting node gets to re-send held events before the rest is decided. */
  settleMs = 1000
  /** Set while the master moves to another machine (PLAN 5.19): nothing new starts. */
  frozen = false

  /** Second half of reconciliation: repair what a crash or a lost answer left half done. */
  private settle(nodeId: string, reported: Map<string, boolean>, at: number): void {
    for (const worker of this.store.workersOnNode(nodeId, ['starting', 'running', 'lost'])) {
      // Started after the node listed its workers: the list says nothing about this one.
      if (worker.created_at >= at) continue
      const tasks = this.store.tasks(worker.id)
      const queued = tasks.find((task) => task.state === 'queued')
      const prompt = queued ? this.store.text(queued.prompt_ref) : undefined
      if (!reported.has(worker.id)) {
        if (worker.state === 'starting' && queued && prompt !== undefined) {
          // The spawn never reached the node (the conductor died first): do it now.
          void this.launch(worker.id, queued.id, prompt)
        } else if (worker.state === 'lost') {
          // Gone for good: fail whatever it was doing.
          for (const task of tasks) {
            if (task.state === 'queued' || task.state === 'running') {
              this.finishTask(worker.id, task.id, false, r('worker.taskLostNode'))
            }
          }
        } else {
          this.end(worker, 'lost', 'not on the node after reconnect')
        }
        continue
      }
      // The node has it. A spawn whose answer was lost counts as done.
      if (worker.state === 'starting') this.store.setWorkerState(worker.id, 'running')
      if (queued && prompt !== undefined) {
        // Busy: the task did reach the node. Idle: it never did, so it goes out now.
        if (reported.get(worker.id)) this.store.setTaskState(queued.id, 'running')
        else void this.dispatch(worker.id, queued.id, prompt, false)
      } else if (!worker.keep && !this.unfinished(worker.id)) {
        // Its job ended while the conductor was away and the stop never went out.
        this.release(worker)
      }
    }
  }

  /** Time-to-live watchdog for workers whose node never reported the end. */
  sweep(graceMs = 30_000): void {
    const now = this.store.now()
    for (const worker of this.store.activeWorkers()) {
      if (now < worker.created_at + worker.ttl_seconds * 1000 + graceMs) continue
      void this.hub.instruct(worker.node_id, {
        op: 'worker.stop',
        workerId: worker.id,
        mode: 'kill',
        reason: 'time to live reached',
      })
      this.end(worker, 'expired', 'time to live reached')
    }
    // A lost worker past its time to live is over even if its node never returns (the node ends
    // it by itself at TTL); its thread fails instead of waiting for good.
    for (const node of this.store.nodes()) {
      for (const worker of this.store.workersOnNode(node.id, ['lost'])) {
        if (now < worker.created_at + worker.ttl_seconds * 1000 + graceMs) continue
        this.abandon(worker.id, 'time to live reached')
      }
    }
  }
}

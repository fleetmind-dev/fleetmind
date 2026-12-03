import { EventEmitter } from 'node:events'
import { newId } from '@fleetmind/core'
import type { Approvals } from './approvals.js'
import { Config, durationMs } from './config.js'
import type { Policies } from './policies.js'
import { r } from './replies.js'
import type { Store } from './store.js'

export type ScopeKind = 'global' | 'node' | 'project'
/** Where a value is set. `id` is a node id or a project name; empty for global. */
export interface SettingScope {
  kind: ScopeKind
  id: string
}
/** What a value is resolved for: a worker on this node, working on this project. */
export interface Where {
  nodeId?: string
  project?: string
}

interface Definition {
  scopes: ScopeKind[]
  /** A change applies to the next spawn at once; other keys stay as a worker was started with. */
  live?: true
  /** Needs the operator's confirmation in the chat: always, or only when the value goes up. */
  sensitive?: 'always' | 'raised'
  about: string
}

const ALL: ScopeKind[] = ['global', 'node', 'project']

/**
 * The settings of PLAN 5.16. A key is a path into the configuration schema, which validates its
 * values and holds its shipped default; what is listed here is where it may be overridden.
 */
export const SETTINGS: Record<string, Definition> = {
  'continuous.enabled': { scopes: ALL, live: true, about: 'whether loops may run' },
  'continuous.maxLoopWorkers': {
    scopes: ['global', 'node'],
    live: true,
    about: 'workers loops may hold per node',
  },
  'continuous.reportAt': {
    scopes: ['global', 'project'],
    live: true,
    about: 'hour of the daily loop report',
  },
  'continuous.budget': {
    scopes: ['global', 'project'],
    live: true,
    about: 'tasks a day and hours of the day for loops',
  },
  'approvals.mode': { scopes: ['global'], sensitive: 'always', about: 'off, chat or cli' },
  'approvals.grantTtl': { scopes: ALL, sensitive: 'raised', about: 'how long a grant lasts' },
  'artifacts.default': { scopes: ALL, about: 'stay or home:<node>' },
  'artifacts.retention': { scopes: ALL, about: 'keep, ttl:<duration> or job+<duration>' },
  'notifications.level': { scopes: ALL, about: 'all, progress, results or blockers' },
  'notifications.quietHours': {
    scopes: ['global'],
    about: 'hours in which only blockers are sent',
  },
  'limits.maxWorkers': { scopes: ['global', 'node'], live: true, about: 'workers per node' },
  'limits.minFreeMemMB': {
    scopes: ['global', 'node'],
    live: true,
    about: 'free memory a node needs before a spawn',
  },
  'limits.maxConcurrentPerAccount': {
    scopes: ['global', 'project'],
    live: true,
    sensitive: 'raised',
    about: 'workers per account',
  },
  'limits.usageSoftCap': {
    scopes: ['global'],
    live: true,
    about: 'tasks a day before you are told',
  },
  'limits.usageSoftPercent': {
    scopes: ['global'],
    live: true,
    about: 'past this % of a usage window, placement prefers another account',
  },
  'limits.usageHardPercent': {
    scopes: ['global'],
    live: true,
    sensitive: 'raised',
    about: 'past this % of a usage window, the account takes no new work',
  },
  'limits.usageHardCap': {
    scopes: ['global'],
    live: true,
    about: 'tasks a day before spawns stop',
  },
  'chat.defaultTarget': {
    scopes: ['global'],
    about: 'what a new web chat talks to: master or node:<label>',
  },
  'skills.enabled': {
    scopes: ['global', 'project'],
    about: 'skills a worker loads; narrows what the node policy has on',
  },
  'surfaces.telegram.topics': {
    scopes: ['global'],
    live: true,
    about: 'one topic per task in a Telegram group with topics',
  },
  'surfaces.telegram.voiceReplies': {
    scopes: ['global'],
    live: true,
    about: 'spoken replies in Telegram: off, on-voice or always',
  },
  'voice.stt': {
    scopes: ['global'],
    live: true,
    about: 'speech-to-text: none, whisper-local or http',
  },
  'voice.tts': {
    scopes: ['global'],
    live: true,
    about: 'text-to-speech: none, piper-local or http',
  },
  'chat.language': {
    scopes: ['global', 'project'],
    about: 'language the master and workers reply to the operator in',
  },
  'output.language': {
    scopes: ['global', 'project'],
    about: 'language of produced content: code, comments, commits, docs',
  },
  'backup.target': {
    scopes: ['global'],
    sensitive: 'always',
    about: 'where encrypted backups go: path, s3 or git',
  },
  'backup.schedule': { scopes: ['global'], about: 'daily time of the backup, HH:MM' },
  'backup.keep': { scopes: ['global'], about: 'archives kept: { daily, weekly }' },
  'master.model': {
    scopes: ['global'],
    live: true,
    about: "the master's model; empty: its account's default",
  },
  'master.effort': {
    scopes: ['global'],
    live: true,
    about: "the master's effort; empty: its account's default",
  },
  'workers.model': {
    scopes: ['node', 'project'],
    live: true,
    about: 'model of new tasks unless the chat picks one; empty: the next default',
  },
  'workers.effort': {
    scopes: ['node', 'project'],
    live: true,
    about: 'effort of new tasks unless the chat picks one; empty: the next default',
  },
  'ui.language': { scopes: ['global'], about: 'interface language: en, pt-BR or es' },
  'chat.ackSeconds': { scopes: ['global'], about: 'seconds until the receipt' },
  'chat.triageTimeoutSeconds': { scopes: ['global'], about: 'hard limit of one triage step' },
  'git.identity': { scopes: ALL, about: 'who workers commit as: Name <address>' },
  'attribution.omitAi': { scopes: ALL, sensitive: 'always', about: 'omit AI attribution' },
  'attribution.allowBranded': {
    scopes: ALL,
    sensitive: 'always',
    about: 'services where a branded write route is accepted',
  },
  'attribution.allowTerms': { scopes: ALL, about: 'words the attribution check lets through' },
  'web.linkTtlMinutes': { scopes: ['global'], live: true, about: 'minutes a sign-in link lives' },
  'voice.confirmBelow': {
    scopes: ['global'],
    live: true,
    about: 'word confidence under which the master asks before acting',
  },
  'workers.defaultTtlSeconds': {
    scopes: ALL,
    live: true,
    about: 'seconds a task runs when it does not ask for more',
  },
  'workers.maxTtlSeconds': { scopes: ALL, live: true, about: 'longest a task may run, in seconds' },
}
// No prototype: a name typed in a chat or sent by the master, such as `constructor`, is not a key.
Object.setPrototypeOf(SETTINGS, null)

export interface Effective {
  key: string
  value: unknown
  source: ScopeKind | 'default'
  /** Set when the node policy allows less than the setting asks for. */
  capped?: { wanted: unknown; by: string }
}

/** Who asks for a change, and from where. Only an operator's own request can apply at once. */
export interface SettingActor {
  actor: string
  surface: 'chat' | 'cli' | 'web' | 'master'
  operator: boolean
}

export interface SettingChange {
  key: string
  /** As typed or as JSON. Left out to remove the override. */
  value?: unknown
  scope: SettingScope
}

export type SettingOutcome = { state: 'applied' | 'pending'; message: string }

interface Events {
  changed: [key: string, scope: SettingScope]
}

const read = (object: unknown, key: string): unknown =>
  key.split('.').reduce<unknown>((at, part) => (at as Record<string, unknown>)?.[part], object)

function nest(key: string, value: unknown): Record<string, unknown> {
  const parts = key.split('.')
  return parts.reduceRight<unknown>((inner, part) => ({ [part]: inner }), value) as Record<
    string,
    unknown
  >
}

export const show = (value: unknown): string =>
  value === undefined
    ? r('setting.none')
    : typeof value === 'string'
      ? value
      : JSON.stringify(value)

/**
 * Settings (PLAN 5.16): the operator's preferences, global and overridable per node and per
 * project. They live inside policy and never widen it: where a node policy allows less, the
 * policy's value applies and the answer says so.
 */
const MASTER_PICKS = new Set(['master.model', 'master.effort'])

export class Settings extends EventEmitter<Events> {
  /** Asks the operator to confirm in the chat. Set by the conductor; false when nobody is paired. */
  confirm: (text: string, proposalId: string) => boolean = () => false
  /** Why a parsed value may not be set, beyond its shape (a model nobody offers). Set by the conductor. */
  check: (key: string, value: unknown) => string | undefined = () => undefined

  constructor(
    private readonly store: Store,
    private readonly config: Config,
    private readonly policies: Policies,
    approvals: Approvals,
  ) {
    super()
    approvals.on('setting', (id, approve, by) => this.decide(id, approve, by))
  }

  /** Validates a value with the schema the configuration loader uses, and returns it parsed. */
  parse(key: string, raw: unknown): unknown {
    if (!SETTINGS[key]) throw new Error(r('setting.noSetting', { key }))
    // Chat and forms send text: a number, a switch, a list or a JSON value may be meant.
    const candidates: unknown[] = []
    let json = typeof raw !== 'string'
    if (typeof raw === 'string') {
      const text = raw.trim()
      try {
        candidates.push(JSON.parse(text))
        json = true
      } catch {
        // not JSON: one of the readings below
      }
      if (text === 'on' || text === 'off') candidates.push(text === 'on')
      candidates.push(
        text
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean),
      )
      candidates.push(text)
    } else {
      candidates.push(raw)
    }
    // The complaint shown is about the plainest reading: the value as JSON when it is JSON,
    // otherwise the text as typed.
    const problems: string[] = []
    for (const candidate of candidates) {
      if (candidate === undefined || candidate === null) continue
      const parsed = Config.safeParse(nest(key, candidate))
      if (parsed.success) return read(parsed.data, key)
      problems.push(parsed.error.issues[0]?.message ?? r('setting.invalidValue'))
    }
    const problem = (json ? problems[0] : problems.at(-1)) ?? r('setting.invalidValue')
    throw new Error(r('setting.invalidValueFor', { key, problem }))
  }

  private stored(scope: SettingScope, key: string): unknown {
    const row = this.store.setting(scope.kind, scope.id, key)
    return row ? JSON.parse(row.value_json) : undefined
  }

  /** The most specific value set: project, then node, then global, then the shipped default. */
  private resolve(key: string, where: Where): { value: unknown; source: Effective['source'] } {
    const scopes: SettingScope[] = [
      ...(where.project ? [{ kind: 'project' as const, id: where.project }] : []),
      ...(where.nodeId ? [{ kind: 'node' as const, id: where.nodeId }] : []),
      { kind: 'global', id: '' },
    ]
    for (const scope of scopes) {
      if (!SETTINGS[key]?.scopes.includes(scope.kind)) continue
      const value = this.stored(scope, key)
      if (value !== undefined) return { value, source: scope.kind }
    }
    return { value: read(this.config, key), source: 'default' }
  }

  /** What the node policy allows for this key, when it has a say. */
  private ceiling(key: string, value: unknown, nodeId: string): unknown {
    const master = this.policies.active(nodeId)?.policy.master
    if (!master) return value
    if (key === 'limits.maxWorkers') return Math.min(value as number, master.maxWorkers)
    if (key === 'continuous.maxLoopWorkers') {
      return Math.min(value as number, master.maxLoopWorkers, master.maxWorkers)
    }
    if (key === 'continuous.enabled') return value === true && master.loops
    return value
  }

  effective(key: string, where: Where = {}): Effective {
    if (!SETTINGS[key]) throw new Error(r('setting.noSetting', { key }))
    const { value, source } = this.resolve(key, where)
    const allowed = where.nodeId ? this.ceiling(key, value, where.nodeId) : value
    if (allowed === value) return { key, value, source }
    const node = this.store.node(where.nodeId as string)?.label
    return {
      key,
      value: allowed,
      source,
      capped: { wanted: value, by: r('setting.policyCap', { node }) },
    }
  }

  /** The effective value, already capped by policy where a node is named. */
  get<T = unknown>(key: string, where: Where = {}): T {
    return this.effective(key, where).value as T
  }

  all(where: Where = {}): Effective[] {
    return Object.keys(SETTINGS).map((key) => this.effective(key, where))
  }

  /** Every effective value for one worker, as recorded on its row when it starts. */
  snapshot(where: Where): Record<string, unknown> {
    return Object.fromEntries(this.all(where).map((item) => [item.key, item.value ?? null]))
  }

  isLive(key: string): boolean {
    return SETTINGS[key]?.live === true
  }

  private sensitive(key: string, before: unknown, after: unknown): boolean {
    const kind = SETTINGS[key]?.sensitive
    if (kind !== 'raised') return kind === 'always'
    const size = (value: unknown) =>
      typeof value === 'string' ? durationMs(value) : ((value as number | undefined) ?? 0)
    return size(after) > size(before)
  }

  /**
   * Changes or removes an override. Applied at once for the operator's own request on an
   * ordinary key; a sensitive key, and anything the master proposes, waits for the operator's
   * confirmation in the chat. Refusals are audited and thrown.
   */
  request(change: SettingChange, by: SettingActor): SettingOutcome {
    const { key, scope } = change
    // Clearing the master's model or effort means its account's default; an unset alone would
    // fall back to the configuration file's first value, which stays once it is set there.
    if (change.value === undefined && MASTER_PICKS.has(key) && read(this.config, key)) {
      change = { ...change, value: '' }
    }
    const refuse = (reason: string): never => {
      this.store.audit(by.actor, 'setting.refused', key, { reason, surface: by.surface })
      throw new Error(reason)
    }
    const definition = SETTINGS[key]
    if (!definition) return refuse(r('setting.noSetting', { key }))
    if (!definition.scopes.includes(scope.kind)) {
      return refuse(r('setting.noScope', { key, kind: scope.kind }))
    }
    if (scope.kind === 'node' && !this.store.node(scope.id)) return refuse(r('setting.noSuchNode'))
    if (scope.kind === 'project' && !/^[\w.-]{1,80}$/.test(scope.id)) {
      return refuse(r('setting.projectName'))
    }
    let value: unknown
    if (change.value !== undefined) {
      try {
        value = this.parse(key, change.value)
      } catch (error) {
        return refuse((error as Error).message)
      }
      const problem = this.check(key, value)
      if (problem) return refuse(problem)
    }
    const where = {
      nodeId: scope.kind === 'node' ? scope.id : undefined,
      project: scope.kind === 'project' ? scope.id : undefined,
    }
    const before = this.resolve(key, where).value
    // Removing an override brings back whatever the next scope says.
    const after = value ?? this.withoutOverride(key, scope, where)
    const needsOperator = !by.operator || this.sensitive(key, before, after)
    if (!needsOperator) {
      this.apply(key, scope, value, by.actor, by.surface)
      return { state: 'applied', message: this.applied(key, scope, value, where) }
    }

    const id = newId('set')
    const target =
      scope.kind === 'global'
        ? r('setting.everywhere')
        : r('setting.forScope', { kind: scope.kind, name: this.name(scope) })
    const text = [
      r('setting.askLine', {
        who: by.operator ? r('setting.askYou') : r('setting.askOther', { actor: by.actor }),
        target,
        from: by.surface === 'chat' ? '' : r('setting.askFrom', { surface: by.surface }),
      }),
      r('setting.change', { key, before: show(before), after: show(after) }),
      definition.sensitive ? r('setting.sensitive') : '',
    ].filter(Boolean)
    const asked = this.store.tx(() => {
      this.store.addProposal({
        id,
        proposedBy: by.actor,
        targetKind: 'setting',
        targetId: key,
        // `before` is what the question showed: a decision on a changed setting is refused.
        diffJson: JSON.stringify({
          scope,
          value,
          before: before ?? null,
          surface: by.surface,
          risks: [text[1]],
        }),
        reason: r('setting.reason', { surface: by.surface }),
      })
      this.store.audit(by.actor, 'setting.proposed', key, {
        proposal: id,
        scope,
        old: before ?? null,
        new: after ?? null,
        surface: by.surface,
      })
      return this.confirm(text.join('\n'), id)
    })
    if (!asked) {
      this.store.decideProposal(id, 'denied', 'conductor')
      return refuse(r('setting.noChatPaired'))
    }
    return {
      state: 'pending',
      message: r('setting.pending', { key, id }),
    }
  }

  private withoutOverride(key: string, scope: SettingScope, where: Where): unknown {
    if (scope.kind === 'global') return read(this.config, key)
    return this.resolve(key, {
      ...where,
      [scope.kind === 'node' ? 'nodeId' : 'project']: undefined,
    }).value
  }

  private name(scope: SettingScope): string {
    return scope.kind === 'node' ? (this.store.node(scope.id)?.label ?? scope.id) : scope.id
  }

  private applied(key: string, scope: SettingScope, value: unknown, where: Where): string {
    const target =
      scope.kind === 'global'
        ? ''
        : r('setting.forScopeSpaced', { kind: scope.kind, name: this.name(scope) })
    const now = this.effective(key, where)
    const said =
      value === undefined
        ? r('setting.backTo', {
            key,
            target,
            value: show(now.capped?.wanted ?? now.value),
            source: now.source,
          })
        : r('setting.nowIs', { key, target, value: show(value) })
    // A setting never widens policy: say which one won.
    const cap = now.capped
      ? r('setting.capped', {
          first: now.capped.by[0]?.toUpperCase(),
          rest: now.capped.by.slice(1),
          value: show(now.value),
        })
      : ''
    return said + cap
  }

  private apply(
    key: string,
    scope: SettingScope,
    value: unknown,
    actor: string,
    surface: string,
  ): void {
    const old = this.stored(scope, key)
    this.store.tx(() => {
      if (value === undefined) this.store.deleteSetting(scope.kind, scope.id, key)
      else this.store.putSetting(scope.kind, scope.id, key, JSON.stringify(value), actor)
      this.store.audit(actor, 'setting.changed', key, {
        scope,
        old: old ?? null,
        new: value ?? null,
        surface,
      })
    })
    this.emit('changed', key, scope)
  }

  /** The operator's answer in the chat to a pending change. */
  private decide(id: string, approve: boolean, by: string): string {
    const proposal = this.store.proposal(id)
    if (proposal?.target_kind !== 'setting') throw new Error(r('setting.unknownChange'))
    const key = proposal.target_id
    const diff = JSON.parse(proposal.diff_json) as {
      scope: SettingScope
      value?: unknown
      before?: unknown
      surface: string
    }
    const where = {
      nodeId: diff.scope.kind === 'node' ? diff.scope.id : undefined,
      project: diff.scope.kind === 'project' ? diff.scope.id : undefined,
    }
    // The question said "from A to B"; once the value is no longer A, B may be a raise nobody saw.
    const now = JSON.stringify(this.resolve(key, where).value ?? null)
    if (approve && 'before' in diff && now !== JSON.stringify(diff.before)) {
      if (!this.store.decideProposal(id, 'denied', 'conductor')) return r('setting.alreadyDecided')
      this.store.audit(by, 'setting.stale', key, { proposal: id })
      return r('setting.stale', { key })
    }
    if (!this.store.decideProposal(id, approve ? 'approved' : 'denied', by)) {
      return r('setting.alreadyDecided')
    }
    this.store.audit(by, approve ? 'setting.confirmed' : 'setting.cancelled', key, { proposal: id })
    if (!approve) return r('setting.cancelled')
    this.apply(key, diff.scope, diff.value, by, diff.surface)
    return r('setting.applied', { result: this.applied(key, diff.scope, diff.value, where) })
  }
}

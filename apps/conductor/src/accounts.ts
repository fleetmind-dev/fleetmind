import type { ProviderAdapter } from '@fleetmind/adapter-sdk'
import { ArtifactRule, Label } from '@fleetmind/protocol'
import { z } from 'zod'
import type { Config } from './config.js'
import { r } from './replies.js'
import type { AccountRow, AccountUsageRow, Store } from './store.js'

/** What an account adds to the node policy: labels, placement of what it produces, usage caps. */
/** How long a usage report that names no reset time is believed. */
const NO_RESET_STALE_MS = 24 * 3_600_000

export const AccountCaps = z.strictObject({
  /** Label for artifacts and context written under this account, for example `work`. */
  classification: z.string().min(1).optional(),
  artifacts: ArtifactRule.optional(),
  context: z
    .strictObject({
      read: z.array(z.string().min(1)).default([]),
      write: z.array(z.string().min(1)).default([]),
    })
    .optional(),
  /** Tasks in 24 hours: at the soft cap the operator is told, at the hard cap spawns stop. */
  softTasksPerDay: z.number().int().positive().optional(),
  hardTasksPerDay: z.number().int().positive().optional(),
  /** Models this account offers; unset: every model its provider takes (PLAN 5.18). */
  models: z.array(z.string().min(1)).optional(),
  /** Model and effort of this account's workers when nothing more specific names one (PLAN 5.18). */
  defaultModel: z.string().min(1).optional(),
  defaultEffort: z.string().min(1).optional(),
})
export type AccountCaps = z.infer<typeof AccountCaps>

export const AccountInput = z.strictObject({
  id: Label,
  /** Adapter id. */
  provider: z.string().min(1).default('claude-code'),
  kind: z.enum(['subscription', 'apiKey']).default('subscription'),
  label: z.string().min(1).optional(),
  credentialMode: z.enum(['node-login', 'vault-token', 'apiKey']).default('node-login'),
  /** The credential is created on one machine and never leaves it (PLAN 5.5). */
  pinned: z.boolean().default(false),
  maxConcurrent: z.number().int().positive().default(1),
  /** Node labels this account may run on. Empty: nowhere. */
  allowedNodes: z.array(Label).default([]),
  caps: AccountCaps.prefault({}),
})
export type AccountInput = z.input<typeof AccountInput>

export interface Account {
  id: string
  provider: string
  kind: AccountRow['kind']
  label: string
  credentialMode: AccountRow['credential_mode']
  pinned: boolean
  maxConcurrent: number
  caps: AccountCaps
  health: AccountRow['health']
  healthUntil: number | null
  expiresAt: number | null
  /** The account's allowedNodes, as node ids. */
  nodeIds: string[]
}

/** Accounts (PLAN 5.5): one subscription or API key each, bound to the nodes it may run on. */
export interface UsageWindowState {
  window: string
  usedPercent: number | null
  resetAt: number | null
  reportedAt: number
  nodes: string[]
}

export class Accounts {
  constructor(
    private readonly store: Store,
    private readonly config: Config,
    private readonly adapters: Map<string, ProviderAdapter>,
  ) {}

  get(id: string): Account | undefined {
    const row = this.store.account(id)
    return row && this.read(row)
  }

  list(): Account[] {
    return this.store.accounts().map((row) => this.read(row))
  }

  private read(row: AccountRow): Account {
    return {
      id: row.id,
      provider: row.provider,
      kind: row.kind,
      label: row.label,
      credentialMode: row.credential_mode,
      pinned: row.pinned === 1,
      maxConcurrent: row.max_concurrent,
      caps: AccountCaps.parse(JSON.parse(row.caps_json)),
      health: row.health,
      healthUntil: row.health_until,
      expiresAt: row.expires_at,
      nodeIds: this.store.accountNodes(row.id),
    }
  }

  /** Creates an account. Only the operator's surfaces call this. */
  add(input: AccountInput, actor: string): Account {
    const account = AccountInput.parse(input)
    if (this.store.account(account.id)) throw new Error(r('account.exists', { id: account.id }))
    const adapter = this.adapters.get(account.provider)
    if (!adapter) throw new Error(r('account.unknownProvider', { provider: account.provider }))
    if (!adapter.capabilities().auth.includes(account.kind)) {
      throw new Error(r('account.noKind', { provider: account.provider, kind: account.kind }))
    }
    if ((account.kind === 'apiKey') !== (account.credentialMode === 'apiKey')) {
      throw new Error(r('account.apiKeyMode'))
    }
    if (account.pinned && account.credentialMode !== 'node-login') {
      throw new Error(r('account.pinnedNodeLogin'))
    }
    if (account.pinned && account.allowedNodes.length !== 1) {
      throw new Error(r('account.pinnedOneNode'))
    }
    if (account.credentialMode === 'vault-token' && !this.config.accounts.allowVaultToken) {
      throw new Error(r('account.vaultOff'))
    }
    const nodeIds = this.nodeIds(account.allowedNodes)
    this.store.tx(() => {
      this.store.addAccount({
        id: account.id,
        provider: account.provider,
        kind: account.kind,
        label: account.label ?? account.id,
        credentialMode: account.credentialMode,
        pinned: account.pinned,
        maxConcurrent: account.maxConcurrent,
        capsJson: JSON.stringify(account.caps),
      })
      this.store.setAccountNodes(account.id, nodeIds)
      this.store.audit(actor, 'account.added', account.id, {
        provider: account.provider,
        credentialMode: account.credentialMode,
        pinned: account.pinned,
        allowedNodes: account.allowedNodes,
      })
    })
    return this.get(account.id) as Account
  }

  /** Replaces the account's allowedNodes. Callers hold the operator's approval. */
  setAllowedNodes(id: string, labels: string[], actor: string): void {
    const account = this.get(id)
    if (!account) throw new Error(r('account.unknownAccount', { id }))
    if (account.pinned && labels.length !== 1) {
      throw new Error(r('account.pinnedOneNode'))
    }
    this.store.setAccountNodes(id, this.nodeIds(labels))
    this.store.audit(actor, 'account.nodes', id, { allowedNodes: labels })
  }

  /** Replaces where the account may run and whether it is pinned, after the operator approved. */
  setBinding(id: string, labels: string[], pinned: boolean, actor: string): void {
    const account = this.get(id)
    if (!account) throw new Error(r('account.unknownAccount', { id }))
    if (pinned && labels.length !== 1) throw new Error(r('account.pinnedOneNode'))
    // A pinned credential never leaves its machine, so the conductor must not hold it (5c).
    if (pinned && account.credentialMode !== 'node-login') {
      throw new Error(r('account.pinnedNodeLogin'))
    }
    this.store.tx(() => {
      this.store.setAccountPinned(id, pinned)
      this.store.setAccountNodes(id, this.nodeIds(labels))
      this.store.audit(actor, 'account.nodes', id, { allowedNodes: labels, pinned })
    })
  }

  /**
   * The models and efforts this account may run with anywhere: what its provider offers,
   * narrowed by `caps.models`. A node policy narrows it further (Workers.choices).
   */
  offers(id: string): { models: string[]; efforts: string[] } {
    const account = this.get(id)
    const offered = this.adapters.get(account?.provider ?? '')?.capabilities()
    const listed = account?.caps.models
    return {
      models: (offered?.models ?? []).filter((name) => !listed || listed.includes(name)),
      efforts: offered?.efforts ?? [],
    }
  }

  /** Sets or clears the account's default model and effort; undefined keeps, null clears. */
  setDefaults(
    id: string,
    choice: { model?: string | null; effort?: string | null },
    actor: string,
  ): void {
    const account = this.get(id)
    if (!account) throw new Error(r('account.unknownAccount', { id }))
    const { models, efforts } = this.offers(id)
    if (choice.model && !models.includes(choice.model)) {
      throw new Error(r('account.noModel', { id, model: choice.model }))
    }
    if (choice.effort && !efforts.includes(choice.effort)) {
      throw new Error(r('account.noEffort', { id, effort: choice.effort }))
    }
    const caps = { ...account.caps }
    if (choice.model !== undefined) caps.defaultModel = choice.model || undefined
    if (choice.effort !== undefined) caps.defaultEffort = choice.effort || undefined
    this.store.tx(() => {
      this.store.updateAccount(id, { capsJson: JSON.stringify(caps) })
      this.store.audit(actor, 'account.model', id, {
        from: {
          model: account.caps.defaultModel ?? null,
          effort: account.caps.defaultEffort ?? null,
        },
        to: { model: caps.defaultModel ?? null, effort: caps.defaultEffort ?? null },
      })
    })
  }

  private nodeIds(labels: string[]): string[] {
    return labels.map((label) => {
      const node = this.store.nodeByLabel(label)
      if (!node) throw new Error(r('account.unknownNode', { label }))
      return node.id
    })
  }

  /** A usage limit pauses the account until the reset the provider gave (PLAN 5.5). */
  limit(id: string, until: number): void {
    this.store.setAccountHealth(id, 'limited', until)
    this.store.audit('conductor', 'account.limited', id, { until })
  }

  /**
   * How full each usage window of the account is (PLAN 5.24). Provider limits belong to the
   * account, not to a machine, so every node reports the same windows: the newest report
   * counts, and a window whose reset has passed is empty again (decision 200).
   */
  usage(accountId: string): UsageWindowState[] {
    const now = this.store.now()
    const byWindow = new Map<string, AccountUsageRow[]>()
    for (const row of this.store.accountUsage(accountId)) {
      byWindow.set(row.window, [...(byWindow.get(row.window) ?? []), row])
    }
    return [...byWindow.entries()].map(([window, rows]) => {
      const newest = rows.reduce((a, b) => (b.reported_at > a.reported_at ? b : a))
      const reset = newest.reset_at !== null && newest.reset_at <= now
      // Without a reset time a full window would block the account for good (no worker runs
      // to report again): such a report is unknown once a day old.
      const stale = newest.reset_at === null && newest.reported_at + NO_RESET_STALE_MS <= now
      return {
        window,
        usedPercent: reset ? 0 : stale ? null : newest.used_percent,
        resetAt: reset ? null : newest.reset_at,
        reportedAt: newest.reported_at,
        nodes: rows.map((row) => this.store.node(row.node_id)?.label ?? row.node_id).sort(),
      }
    })
  }

  /**
   * The fullest account-wide window that has a number, or null when nothing is known. A
   * window of one model (`weekly:opus`) is shown but does not hold the whole account back.
   */
  fullest(accountId: string): number | null {
    const known = this.usage(accountId)
      .filter((window) => !window.window.includes(':'))
      .map((window) => window.usedPercent)
      .filter((value): value is number => value !== null)
    return known.length ? Math.max(...known) : null
  }

  /** Why the account cannot start a worker right now, or null when it can. */
  unavailable(account: Account): string | null {
    if (account.health === 'revoked') return r('account.revoked', { id: account.id })
    if (account.health === 'limited') {
      if (account.healthUntil !== null && account.healthUntil <= this.store.now()) {
        this.store.setAccountHealth(account.id, 'ok')
        return null
      }
      const until = account.healthUntil
        ? new Date(account.healthUntil).toISOString()
        : r('account.later')
      return r('account.limited', { id: account.id, until })
    }
    return null
  }
}

import { checkScope, checkSpawn, type NodePolicy, type Scope } from '@fleetmind/protocol'
import { r } from './replies.js'

export interface PlacementNode {
  id: string
  label: string
  online: boolean
  /** The operator paused it: no new work until resumed. */
  paused?: boolean
  policy: NodePolicy | null
  metrics: { freeMemMB: number; totalMemMB: number; load1: number; cores: number } | null
  /** 0 to 1: how much the operator wants this machine used. */
  preference: number
  /** Workers that hold a slot on this node right now. */
  activeWorkers: number
  /** Of those, the ones started by loops. */
  loopWorkers: number
  /** What the operator's settings say for this node; each stays inside the policy. */
  limits?: {
    maxWorkers: number
    /** Replaces what the adapter asks for. */
    minFreeMemMB?: number
    loops: boolean
    maxLoopWorkers: number
  }
}

export interface PlacementAccount {
  id: string
  adapter: string
  nodeIds: string[]
  maxConcurrent: number
  activeWorkers: number
  /** Why the account cannot run now (limit, revoked), or null. */
  unavailable: string | null
  /** True when the conductor would hand a credential to the node (vault-token, apiKey). */
  deliversCredential: boolean
  minFreeMemMB: number
  /** Past `limits.usageSoftPercent` of a usage window: used only when nothing else fits. */
  nearLimit?: boolean
}

export interface PlacementRequest {
  /** Node label. When set, only that node is considered. */
  node?: string
  /** Account id. When set, only that account is considered. */
  account?: string
  /** Node labels the job may use (a profile's allowed nodes); empty or missing means any. */
  nodes?: string[]
  scope: Scope
  /** The job is an iteration of a loop: the node must allow loops and have a loop slot. */
  loop?: boolean
  /** The job's project, when it pins nodes or accounts (empty lists pin nothing). */
  project?: { name: string; nodeIds: string[]; accountIds: string[]; archived: boolean }
}

export interface PlacementWeights {
  weightMem: number
  weightLoad: number
  weightPreference: number
}

export interface Refused {
  node: string
  account: string
  rule: string
  message: string
}

export type Placement =
  | { ok: true; node: PlacementNode; account: PlacementAccount; score: number }
  | { ok: false; rule: string; message: string; transient: boolean; refused: Refused[] }

/** Rules that can pass later without anyone changing policy: a job may wait for them. */
const TRANSIENT = new Set([
  'node_offline',
  'node_paused',
  'no_metrics',
  'not_enough_memory',
  'max_workers',
  'max_loop_workers',
  'continuous_disabled',
  'account_busy',
  'account_unavailable',
])

/** PLAN 5.4: memory headroom, load headroom and the operator's preference. */
export function score(node: PlacementNode, weights: PlacementWeights): number {
  const metrics = node.metrics
  if (!metrics) return 0
  const memory = metrics.freeMemMB / metrics.totalMemMB
  const load = 1 - Math.min(1, metrics.load1 / metrics.cores)
  return (
    weights.weightMem * memory +
    weights.weightLoad * load +
    weights.weightPreference * node.preference
  )
}

function check(
  node: PlacementNode,
  account: PlacementAccount,
  request: PlacementRequest,
): Refused | null {
  const { scope } = request
  const refuse = (rule: string, message: string) => ({
    node: node.label,
    account: account.id,
    rule,
    message,
  })
  // A project pin narrows the choice; it never makes a node or account allowed.
  const pin = request.project
  if (pin?.nodeIds.length && !pin.nodeIds.includes(node.id)) {
    return refuse(
      'project_pin',
      r('placement.projectNode', { project: pin.name, node: node.label }),
    )
  }
  if (pin?.accountIds.length && !pin.accountIds.includes(account.id)) {
    return refuse(
      'project_pin',
      r('placement.projectAccount', { project: pin.name, account: account.id }),
    )
  }
  // The core rule, account half: its allowedNodes must list the node.
  if (!account.nodeIds.includes(node.id)) {
    return refuse(
      'account_not_bound',
      r('placement.accountNotBound', { account: account.id, node: node.label }),
    )
  }
  // The core rule, node half, and the rest of the node policy.
  const spawn = checkSpawn(node.policy, {
    accountId: account.id,
    adapter: account.adapter,
    runningWorkers: node.activeWorkers,
    deliversCredential: account.deliversCredential,
  })
  if (!spawn.ok && spawn.rule !== 'max_workers') return refuse(spawn.rule, spawn.message)
  const scoped = checkScope(node.policy, scope)
  if (!scoped.ok) return refuse(scoped.rule, scoped.message)
  if (request.loop && !node.policy?.master.loops) {
    return refuse('loops_disabled', r('placement.noLoops', { node: node.label }))
  }
  // From here on, things that change by themselves (or when the operator resumes the node).
  if (node.paused) return refuse('node_paused', r('node.isPaused', { node: node.label }))
  if (account.unavailable) return refuse('account_unavailable', account.unavailable)
  if (account.activeWorkers >= account.maxConcurrent) {
    const max = account.maxConcurrent
    return refuse('account_busy', r('placement.accountBusy', { account: account.id, max }))
  }
  if (!node.online) return refuse('node_offline', r('placement.offline', { node: node.label }))
  if (!spawn.ok) return refuse(spawn.rule, spawn.message)
  const limits = node.limits
  if (limits && node.activeWorkers >= limits.maxWorkers) {
    const max = limits.maxWorkers
    return refuse('max_workers', r('placement.nodeBusy', { node: node.label, max }))
  }
  if (request.loop && node.policy) {
    if (limits && !limits.loops) {
      const message = r('placement.continuousOff', { node: node.label })
      return refuse('continuous_disabled', message)
    }
    // Loops never take every slot: jobs the operator asks for directly keep theirs.
    const { maxLoopWorkers, maxWorkers } = node.policy.master
    const cap = Math.min(maxLoopWorkers, maxWorkers, limits?.maxLoopWorkers ?? maxLoopWorkers)
    if (node.loopWorkers >= cap) {
      return refuse('max_loop_workers', r('placement.loopWorkers', { node: node.label, cap }))
    }
  }
  if (!node.metrics) return refuse('no_metrics', r('placement.noMetrics', { node: node.label }))
  const needed = limits?.minFreeMemMB ?? account.minFreeMemMB
  if (node.metrics.freeMemMB < needed) {
    const free = Math.floor(node.metrics.freeMemMB)
    return refuse('not_enough_memory', r('placement.memory', { node: node.label, free, needed }))
  }
  return null
}

/**
 * Picks the node with the most headroom among those that pass every rule (PLAN 5.4). With no
 * candidate it refuses and says which rule failed for each node and account; it never falls
 * back to an account a node's policy forbids and never overcommits.
 */
export function place(
  request: PlacementRequest,
  nodes: PlacementNode[],
  accounts: PlacementAccount[],
  weights: PlacementWeights,
): Placement {
  const fail = (rule: string, message: string, refused: Refused[] = []): Placement => ({
    ok: false,
    rule,
    message,
    transient: TRANSIENT.has(rule),
    refused,
  })
  const listed = request.nodes?.length
    ? nodes.filter((node) => request.nodes?.includes(node.label))
    : nodes
  const wantedNodes = request.node ? listed.filter((node) => node.label === request.node) : listed
  const wantedAccounts = request.account
    ? accounts.filter((account) => account.id === request.account)
    : accounts
  if (request.node && !nodes.some((node) => node.label === request.node)) {
    return fail('unknown_node', r('placement.noNode', { node: request.node }))
  }
  if (request.nodes?.length && wantedNodes.length === 0) {
    const allowed = request.nodes.join(', ')
    return fail('profile_nodes', r('placement.profileNodes', { allowed }))
  }
  if (request.account && wantedAccounts.length === 0) {
    return fail('unknown_account', r('placement.noAccount', { account: request.account }))
  }
  if (request.project?.archived) {
    return fail('project_archived', r('placement.archived', { project: request.project.name }))
  }
  if (wantedNodes.length === 0) return fail('no_nodes', r('placement.noNodes'))
  if (wantedAccounts.length === 0) return fail('no_accounts', r('placement.noAccounts'))

  let best: { node: PlacementNode; account: PlacementAccount; score: number } | undefined
  const refused: Refused[] = []
  for (const node of wantedNodes) {
    for (const account of wantedAccounts) {
      const reason = check(node, account, request)
      if (reason) {
        refused.push(reason)
        continue
      }
      // An account near its provider limit loses to any other that fits (PLAN 5.24).
      const value = score(node, weights) - (account.nearLimit ? 1000 : 0)
      if (!best || value > best.score) best = { node, account, score: value }
    }
  }
  if (best) return { ok: true, ...best }

  // The most useful single reason: one that will pass by itself, if there is any.
  const lead = refused.find((item) => TRANSIENT.has(item.rule)) ?? (refused[0] as Refused)
  const lines = [...new Set(refused.map((item) => `${item.node}: ${item.message}`))]
  return fail(lead.rule, r('placement.none', { reasons: lines.join('; ') }), refused)
}

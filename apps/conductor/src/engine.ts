import type { ProviderAdapter } from '@fleetmind/adapter-sdk'
import { newId } from '@fleetmind/core'
import {
  type ApprovalKind,
  checkScope,
  NodePolicy,
  Scope,
  Tier,
  tierWithin,
} from '@fleetmind/protocol'
import type { Account, Accounts } from './accounts.js'
import type { Approvals } from './approvals.js'
import { durationMs } from './config.js'
import type { Hub } from './hub.js'
import type { Policies } from './policies.js'
import { r } from './replies.js'
import type { Settings } from './settings.js'
import type { AccessRequestRow, ProposalRow, Store, WorkerRow } from './store.js'

export type AccessKind =
  | 'secret'
  | 'fs_root'
  | 'network'
  | 'tier'
  | 'connection'
  | 'account'
  | 'node'

const APPROVAL_KIND: Partial<Record<AccessKind, ApprovalKind>> = {
  secret: 'new_secret',
  fs_root: 'new_fs_root',
  network: 'new_network',
  tier: 'tier_up',
}

export interface AccessOutcome {
  id: string
  state: AccessRequestRow['state']
  message: string
}

const MAX_PENDING_PER_WORKER = 3

const added = (before: string[], after: string[]): string[] =>
  after.filter((item) => !before.includes(item))

/**
 * What a node policy change lets happen that could not happen before, in plain words. The
 * operator sees this next to the Approve button (PLAN 5.6, acceptance 5e).
 */
export function policyRisks(before: NodePolicy, after: NodePolicy, accounts: Account[]): string[] {
  const node = after.node
  const risks: string[] = []
  for (const id of added(before.allowedAccounts, after.allowedAccounts)) {
    const account = accounts.find((item) => item.id === id)
    const label = account?.caps.classification
    const mismatch =
      label && after.classification && label !== after.classification
        ? r('risk.mismatch', { label, classification: after.classification })
        : ''
    risks.push(r('risk.accountOnNode', { id, node, mismatch }))
  }
  for (const pattern of added(after.deniedAccounts, before.deniedAccounts)) {
    risks.push(r('risk.denyRuleRemoved', { pattern, node }))
  }
  const a = before.master
  const b = after.master
  if (!a.spawnWorkers && b.spawnWorkers) risks.push(r('risk.masterSpawns', { node }))
  if (b.maxWorkers > a.maxWorkers) risks.push(r('risk.maxWorkers', { node, max: b.maxWorkers }))
  if (!tierWithin(b.permissionTierMax, a.permissionTierMax)) {
    const bypass = b.permissionTierMax === 'bypass' ? r('risk.tierBypass') : r('risk.tierEdit')
    risks.push(r('risk.tier', { node, tier: b.permissionTierMax, bypass }))
  }
  for (const path of added(a.fsRoots, b.fsRoots)) risks.push(r('risk.fsRoot', { path }))
  for (const host of added(a.network, b.network)) {
    risks.push(host === '*' ? r('risk.anyHost') : r('risk.host', { host }))
  }
  for (const name of added(a.secrets, b.secrets)) {
    risks.push(r('risk.secret', { name, node }))
  }
  for (const id of added(a.adapters, b.adapters)) risks.push(r('risk.adapter', { id, node }))
  // An empty model list means any model, so emptying a list widens it.
  if (a.models.length > 0 && b.models.length === 0) risks.push(r('risk.anyModel', { node }))
  else if (a.models.length > 0) {
    for (const model of added(a.models, b.models)) risks.push(r('risk.model', { node, model }))
  }
  for (const name of added(a.skills, b.skills)) {
    risks.push(name === '*' ? r('risk.allSkills', { node }) : r('risk.skill', { node, name }))
  }
  for (const id of added(a.connections, b.connections)) {
    risks.push(r('risk.connection', { id, node }))
  }
  if (!a.loops && b.loops) risks.push(r('risk.loopsStart', { node }))
  if (b.loops && a.loops && b.maxLoopWorkers > a.maxLoopWorkers) {
    risks.push(r('risk.loopWorkers', { node, max: b.maxLoopWorkers }))
  }
  for (const kind of added(b.requireApprovalFor, a.requireApprovalFor)) {
    risks.push(r('risk.noAsk', { kind }))
  }
  if (!before.residency.credentialsLeaveNode && after.residency.credentialsLeaveNode) {
    risks.push(r('risk.credentials', { node }))
  }
  for (const peer of added(before.artifacts.maySendTo, after.artifacts.maySendTo)) {
    risks.push(r('risk.artifactsOut', { node, peer: peer === '*' ? r('risk.anyNode') : peer }))
  }
  for (const peer of added(before.artifacts.mayReceiveFrom, after.artifacts.mayReceiveFrom)) {
    risks.push(r('risk.artifactsIn', { node, peer: peer === '*' ? r('risk.anyNode') : peer }))
  }
  const classes = added(
    before.artifacts.classificationsAllowedIn,
    after.artifacts.classificationsAllowedIn,
  )
  for (const label of classes) risks.push(r('risk.classStored', { label, node }))
  if (before.classification !== after.classification) {
    const label = (value: string | undefined) => value ?? r('risk.unlabelled')
    risks.push(
      r('risk.classification', {
        node,
        from: label(before.classification),
        to: label(after.classification),
      }),
    )
  }
  if (before.artifacts.metadataPrivate && !after.artifacts.metadataPrivate) {
    risks.push(r('risk.metadataShown', { node }))
  }
  const limits = [
    ['maxSizeMB', r('risk.maxSize')],
    ['maxDiskMB', r('risk.maxDisk')],
  ] as const
  for (const [key, limit] of limits) {
    const was = before.artifacts[key]
    const now = after.artifacts[key]
    if (was !== undefined && (now === undefined || now > was)) {
      const value = now === undefined ? r('risk.noLimit') : `${now} MB`
      risks.push(r('risk.artifactLimit', { node, limit, value }))
    }
  }
  for (const label of added(before.context.read, after.context.read)) {
    risks.push(r('risk.contextRead', { node, label }))
  }
  for (const label of added(before.context.write, after.context.write)) {
    risks.push(r('risk.contextWrite', { node, label }))
  }
  return risks
}

/**
 * The policy engine (PLAN 5.6). Policy lives in the store and changes only here, and only with
 * the operator's decision: the master and workers can ask, never decide.
 */
export class PolicyEngine {
  approvals?: Approvals
  /** Called after a grant, so the worker can be told. */
  onGrant: (worker: WorkerRow, kind: string, name: string) => void = () => {}
  /** Called when a policy change leaves a running worker outside the policy. */
  stopWorker: (workerId: string, reason: string) => void = () => {}

  constructor(
    private readonly store: Store,
    private readonly policies: Policies,
    private readonly accounts: Accounts,
    private readonly hub: Hub,
    private readonly adapters: Map<string, ProviderAdapter>,
    private readonly settings: Settings,
  ) {}

  /** The scope a worker has right now: what it was spawned with plus its live grants. */
  scopeOf(worker: WorkerRow): Scope {
    const scope = Scope.parse(JSON.parse(worker.effective_scope_json))
    for (const grant of this.store.activeGrants(worker.id))
      this.widen(scope, grant.kind, grant.name)
    return scope
  }

  private widen(scope: Scope, kind: string, name: string): void {
    const push = (list: string[]) => {
      if (!list.includes(name)) list.push(name)
    }
    if (kind === 'secret') push(scope.secrets)
    else if (kind === 'fs_root') push(scope.fsRoots)
    else if (kind === 'network') push(scope.network)
    else if (kind === 'tier') {
      const tier = Tier.safeParse(name)
      if (tier.success && !tierWithin(tier.data, scope.tier)) scope.tier = tier.data
    }
  }

  // --- policy changes -------------------------------------------------------------------------

  /** Rules no approval can waive. Throws with the reason. */
  private checkPolicy(nodeId: string, policy: NodePolicy): void {
    const node = this.store.node(nodeId)
    if (node?.status !== 'active') throw new Error(r('engine.unknownNode'))
    if (policy.node !== node.label) throw new Error(r('engine.policyFor', { node: policy.node }))
    for (const id of policy.allowedAccounts) {
      const account = this.accounts.get(id)
      // A pinned account runs on its own node only. Moving it means editing the account first.
      if (account?.pinned && !account.nodeIds.includes(nodeId)) {
        throw new Error(r('engine.pinnedElsewhere', { id }))
      }
    }
  }

  /**
   * Stores a new policy version and pushes it to the node. Callers hold the operator's
   * decision: the CLI on the conductor host, or an approved proposal.
   */
  setPolicy(nodeId: string, input: unknown, actor: string): NodePolicy {
    const policy = NodePolicy.parse(input)
    this.checkPolicy(nodeId, policy)
    const { version } = this.policies.set(nodeId, policy, actor)
    void this.hub.instruct(nodeId, { op: 'policy.set', version, policy })
    // A worker the new policy would not have allowed does not keep running under the old one.
    for (const worker of this.store.activeWorkers({ nodeId })) {
      const allowed =
        policy.allowedAccounts.includes(worker.account_id) &&
        checkScope(policy, this.scopeOf(worker)).ok
      if (!allowed) this.stopWorker(worker.id, 'the node policy changed')
    }
    return policy
  }

  /** A proposal to change a node policy. Anyone may propose; nothing changes until approval. */
  proposePolicy(
    nodeLabel: string,
    after: unknown,
    reason: string,
    proposedBy: string,
  ): ProposalRow {
    const node = this.store.nodeByLabel(nodeLabel)
    if (!node) throw new Error(r('engine.noNode', { name: nodeLabel }))
    const next = NodePolicy.parse(after)
    this.checkPolicy(node.id, next)
    const before = this.policies.active(node.id)?.policy ?? NodePolicy.parse({ node: nodeLabel })
    const risks = policyRisks(before, next, this.accounts.list())
    return this.propose(
      'node_policy',
      node.id,
      { before, after: next, risks },
      reason,
      proposedBy,
      [
        r('proposal.policyHead', { nodeLabel, proposedBy }),
        ...(risks.length > 0
          ? [r('proposal.whatItAllows'), ...risks.map((risk) => `- ${risk}`)]
          : []),
        ...(risks.length === 0 ? [r('proposal.allowsNothing')] : []),
      ],
    )
  }

  /** A proposal to change where an account may run, or to pin or unpin it. */
  proposeAccount(
    accountId: string,
    change: { allowedNodes: string[]; pinned?: boolean },
    reason: string,
    proposedBy: string,
  ): ProposalRow {
    const account = this.accounts.get(accountId)
    if (!account) throw new Error(r('engine.noAccount', { id: accountId }))
    const label = (id: string) => this.store.node(id)?.label ?? id
    const before = { allowedNodes: account.nodeIds.map(label), pinned: account.pinned }
    const after = { allowedNodes: change.allowedNodes, pinned: change.pinned ?? account.pinned }
    for (const name of after.allowedNodes) {
      if (!this.store.nodeByLabel(name)) throw new Error(r('engine.noNode', { name }))
    }
    if (after.pinned && after.allowedNodes.length !== 1) {
      throw new Error(r('engine.pinnedOneNode'))
    }
    if (after.pinned && account.credentialMode !== 'node-login') {
      throw new Error(r('engine.pinNodeLogin'))
    }
    const risks = added(before.allowedNodes, after.allowedNodes).map((name) =>
      r('risk.accountUsable', { accountId, name }),
    )
    if (account.pinned) {
      risks.push(r('risk.accountPinned', { id: accountId, nodes: before.allowedNodes.join(', ') }))
    }
    if (account.pinned && !after.pinned) {
      risks.push(r('risk.unpin', { id: accountId }))
    }
    return this.propose('account', accountId, { before, after, risks }, reason, proposedBy, [
      r('proposal.accountHead', {
        id: accountId,
        by: proposedBy,
        nodes: after.allowedNodes.join(', ') || 'none',
      }),
      ...(risks.length > 0
        ? [r('proposal.whatItAllows'), ...risks.map((risk) => `- ${risk}`)]
        : []),
    ])
  }

  private propose(
    kind: ProposalRow['target_kind'],
    targetId: string,
    diff: object,
    reason: string,
    proposedBy: string,
    lines: string[],
  ): ProposalRow {
    const id = newId('prop')
    this.store.addProposal({
      id,
      proposedBy,
      targetKind: kind,
      targetId,
      diffJson: JSON.stringify(diff),
      reason,
    })
    this.store.audit(proposedBy, 'policy.proposed', targetId, { proposal: id, kind, reason })
    this.approvals?.request('proposal', id, [...lines, r('proposal.reason', { reason })].join('\n'))
    return this.store.proposal(id) as ProposalRow
  }

  /** Applies or drops a proposal. `by` is an operator; only the approvals path calls this. */
  decideProposal(id: string, approve: boolean, by: string): string {
    return this.store.tx(() => this.applyProposal(id, approve, by))
  }

  private applyProposal(id: string, approve: boolean, by: string): string {
    const proposal = this.store.proposal(id)
    if (!proposal) throw new Error(r('engine.unknownProposal'))
    // The operator approved the change and the risks shown against the state it was made from.
    // Once that state has changed, applying the stored whole would undo the change made since.
    if (approve && proposal.state === 'pending' && this.proposalStale(proposal)) {
      this.store.decideProposal(id, 'denied', 'conductor')
      this.store.audit('conductor', 'policy.stale', proposal.target_id, { proposal: id })
      return r('engine.proposalStale')
    }
    if (!this.store.decideProposal(id, approve ? 'approved' : 'denied', by)) {
      return r('engine.proposalDecided')
    }
    this.store.audit(by, approve ? 'policy.approved' : 'policy.denied', proposal.target_id, {
      proposal: id,
    })
    if (!approve) return r('engine.deniedNothing')
    const diff = JSON.parse(proposal.diff_json) as { after: unknown }
    if (proposal.target_kind === 'node_policy') {
      this.setPolicy(proposal.target_id, diff.after, by)
      return r('engine.approvedPolicy')
    }
    const after = diff.after as { allowedNodes: string[]; pinned: boolean }
    this.setBinding(proposal.target_id, after.allowedNodes, after.pinned, by)
    return r('engine.approvedAccount')
  }

  private proposalStale(proposal: ProposalRow): boolean {
    const { before } = JSON.parse(proposal.diff_json) as { before: unknown }
    if (proposal.target_kind === 'node_policy') {
      const label = this.store.node(proposal.target_id)?.label ?? ''
      const now =
        this.policies.active(proposal.target_id)?.policy ?? NodePolicy.parse({ node: label })
      return JSON.stringify(NodePolicy.parse(before)) !== JSON.stringify(now)
    }
    const account = this.accounts.get(proposal.target_id)
    const was = before as { allowedNodes: string[]; pinned: boolean }
    const labels = (account?.nodeIds ?? []).map((id) => this.store.node(id)?.label ?? id)
    return (
      account?.pinned !== was.pinned ||
      [...labels].sort().join('\n') !== [...was.allowedNodes].sort().join('\n')
    )
  }

  /**
   * Replaces where an account may run. Callers hold the operator's decision. Its workers on a
   * node it no longer may use are stopped, and with them the credential they hold there.
   */
  setBinding(accountId: string, labels: string[], pinned: boolean, actor: string): void {
    this.accounts.setBinding(accountId, labels, pinned, actor)
    const allowed = this.accounts.get(accountId)?.nodeIds ?? []
    for (const worker of this.store.activeWorkers({ accountId })) {
      if (!allowed.includes(worker.node_id))
        this.stopWorker(worker.id, 'the account may no longer run here')
    }
  }

  // --- access requests and grants -----------------------------------------------------------

  /**
   * A worker or the master asks for more for one running worker. Nothing is released here
   * except, for the master only, an item the node policy already allows and does not list
   * under `requireApprovalFor`. Everything else waits for the operator or is denied.
   */
  requestAccess(request: {
    workerId: string
    kind: AccessKind
    name: string
    reason: string
    requestedBy: string
  }): AccessOutcome {
    const worker = this.store.worker(request.workerId)
    if (!worker || (worker.state !== 'starting' && worker.state !== 'running')) {
      this.store.audit(request.requestedBy, 'access.denied', request.workerId, {
        kind: request.kind,
        name: request.name,
        reason: 'unknown_worker',
      })
      return { id: '', state: 'denied', message: 'that worker is not running' }
    }
    // One question per thing, and a few at most per worker: a looping worker cannot flood the
    // operator's chat and phone with approvals.
    // The master is not held to this: what the policy lets it hand out, it gets at once.
    const pending =
      request.requestedBy === 'master' ? [] : this.store.pendingAccessRequests(worker.id)
    const same = pending.find((row) => row.kind === request.kind && row.name === request.name)
    if (same)
      return { id: same.id, state: 'pending', message: 'already asked; nothing is granted yet' }
    if (pending.length >= MAX_PENDING_PER_WORKER) {
      this.store.audit(request.requestedBy, 'access.denied', worker.id, {
        kind: request.kind,
        name: request.name,
        reason: 'too_many_pending',
      })
      return {
        id: '',
        state: 'denied',
        message: 'the operator has not answered your earlier requests yet; wait for them',
      }
    }
    const id = newId('req')
    this.store.addAccessRequest({ id, ...request })
    this.store.audit(request.requestedBy, 'access.requested', worker.id, {
      request: id,
      kind: request.kind,
      name: request.name,
    })
    const deny = (reason: string, message: string): AccessOutcome => {
      this.store.decideAccessRequest(id, 'denied', 'conductor', reason)
      this.store.audit('conductor', 'access.denied', worker.id, { request: id, reason })
      return { id, state: 'denied', message }
    }
    const approvalKind = APPROVAL_KIND[request.kind]
    if (!approvalKind) {
      return deny(
        'needs_policy_change',
        request.kind === 'connection'
          ? 'a connection reaches a worker through the node policy and its own lists of accounts and nodes; only the operator can add one or widen one'
          : 'a worker is bound to one account on one node; this needs a policy change the operator approves',
      )
    }
    const policy = this.policies.active(worker.node_id)?.policy ?? null
    const scope = this.scopeOf(worker)
    this.widen(scope, request.kind, request.name)
    const verdict = checkScope(policy, scope)
    if (!verdict.ok) {
      return deny(
        'outside_node_policy',
        `${verdict.message}; this needs a policy change the operator approves`,
      )
    }
    try {
      this.adapters.get(worker.adapter)?.permissions(scope)
    } catch (error) {
      return deny('tool_not_allowed', (error as Error).message)
    }
    const asksOperator =
      request.requestedBy !== 'master' || policy?.master.requireApprovalFor.includes(approvalKind)
    if (!asksOperator) {
      this.decideAccess(id, true, 'policy')
      return { id, state: 'granted', message: 'granted: the node policy allows it without asking' }
    }
    if (this.settings.get('approvals.mode') === 'off') {
      return deny('approvals_off', 'approval of access requests is off on this install')
    }
    const node = this.store.node(worker.node_id)?.label
    const hours = Math.round(this.grantMs(worker) / 360_000) / 10
    this.approvals?.request(
      'access',
      id,
      [
        r('access.head', {
          by: request.requestedBy,
          worker: worker.id,
          node,
          account: worker.account_id,
        }),
        r('access.wants', { kind: request.kind, name: request.name, hours }),
        r('access.reason', { reason: request.reason }),
      ].join('\n'),
    )
    return { id, state: 'pending', message: 'the operator was asked; nothing is granted yet' }
  }

  /** Grants or denies a pending request. `by` is an operator, or `policy` for an automatic grant. */
  decideAccess(id: string, approve: boolean, by: string): string {
    return this.store.tx(() => this.applyAccess(id, approve, by))
  }

  private applyAccess(id: string, approve: boolean, by: string): string {
    const request = this.store.accessRequest(id)
    if (!request) throw new Error(r('engine.unknownRequest'))
    const worker = this.store.worker(request.worker_id)
    const active = worker && (worker.state === 'starting' || worker.state === 'running')
    if (!approve || !active) {
      const reason = approve ? 'worker_gone' : 'denied_by_operator'
      if (!this.store.decideAccessRequest(id, 'denied', by, reason))
        return r('engine.alreadyDecided')
      this.store.audit(by, 'access.denied', request.worker_id, { request: id, reason })
      return approve ? r('engine.workerGone') : r('engine.denied')
    }
    // The policy may have narrowed while the request waited: the grant must still fit it.
    const scope = this.scopeOf(worker)
    this.widen(scope, request.kind, request.name)
    if (!checkScope(this.policies.active(worker.node_id)?.policy ?? null, scope).ok) {
      if (!this.store.decideAccessRequest(id, 'denied', by, 'outside_node_policy'))
        return r('engine.alreadyDecided')
      this.store.audit(by, 'access.denied', worker.id, {
        request: id,
        reason: 'outside_node_policy',
      })
      return r('engine.outsidePolicyNow')
    }
    const expiresAt = this.store.now() + this.grantMs(worker)
    if (!this.store.decideAccessRequest(id, 'granted', by, null, expiresAt))
      return r('engine.alreadyDecided')
    this.store.addGrant({
      id: newId('grant'),
      workerId: worker.id,
      kind: request.kind,
      name: request.name,
      requestId: id,
      expiresAt,
    })
    this.store.audit(by, 'access.granted', worker.id, {
      request: id,
      kind: request.kind,
      name: request.name,
      expiresAt,
    })
    this.onGrant(worker, request.kind, request.name)
    return r('engine.granted', { until: new Date(expiresAt).toISOString() })
  }

  /** `approvals.grantTtl` for the worker's node and project. */
  private grantMs(worker: WorkerRow): number {
    const where = { nodeId: worker.node_id, project: worker.project ?? undefined }
    return durationMs(this.settings.get<string>('approvals.grantTtl', where))
  }

  revokeGrant(grantId: string, actor: string): boolean {
    const revoked = this.store.revokeGrant(grantId)
    if (revoked) this.store.audit(actor, 'access.revoked', grantId)
    return revoked
  }
}

import { type KeyPair, newId, signDetached, verifyDetached } from '@fleetmind/core'
import { NodePolicy } from '@fleetmind/protocol'
import { r } from './replies.js'
import type { PolicyRow, Store } from './store.js'

export const policyMessage = (nodeId: string, version: number, bodyJson: string): string =>
  JSON.stringify(['fleetmind-policy-v1', nodeId, version, bodyJson])

export type PolicyTemplate = 'deny-all' | 'personal' | 'single-account' | 'full-control'

/** Starting points the operator picks at enrolment (PLAN section 7). `deny-all` is the default. */
export function policyTemplate(
  name: PolicyTemplate,
  label: string,
  accounts: string[] = [],
): NodePolicy {
  if (name === 'deny-all') return NodePolicy.parse({ node: label })
  if (name === 'full-control') {
    // PLAN 5.26: the master acts here with no prompt on the machine. Secrets still need a
    // grant, and accounts stay those the operator allowed.
    return NodePolicy.parse({
      node: label,
      allowedAccounts: accounts,
      classification: 'personal',
      master: {
        spawnWorkers: true,
        maxWorkers: 4,
        permissionTierMax: 'bypass',
        fsRoots: ['/'],
        network: ['*'],
        adapters: ['claude-code'],
        loops: true,
        maxLoopWorkers: 2,
        skills: ['*'],
        // The operator's own browser, where the node has its token (PLAN 5.29).
        connections: ['browser'],
      },
      residency: { credentialsLeaveNode: true },
      artifacts: {
        mayReceiveFrom: ['*'],
        maySendTo: ['*'],
        classificationsAllowedIn: ['personal'],
      },
      context: { read: ['personal'], write: ['personal'] },
    })
  }
  if (name === 'single-account') {
    if (accounts.length !== 1) throw new Error(r('policy.singleAccount'))
    // One account, read-only tier, nothing leaves the machine.
    return NodePolicy.parse({
      node: label,
      allowedAccounts: accounts,
      master: { spawnWorkers: true, maxWorkers: 1, adapters: ['claude-code'] },
    })
  }
  return NodePolicy.parse({
    node: label,
    allowedAccounts: accounts,
    classification: 'personal',
    master: {
      spawnWorkers: true,
      maxWorkers: 2,
      permissionTierMax: 'edit',
      network: ['*'],
      adapters: ['claude-code'],
    },
    residency: { credentialsLeaveNode: true },
    artifacts: { mayReceiveFrom: ['*'], maySendTo: ['*'], classificationsAllowedIn: ['personal'] },
    context: { read: ['personal'], write: ['personal'] },
  })
}

export interface ActivePolicy {
  id: string
  version: number
  policy: NodePolicy
}

/** Node policies live only here: versioned, signed by the conductor, never edited in place. */
export class Policies {
  constructor(
    private readonly store: Store,
    private readonly identity: KeyPair,
  ) {}

  /** Stores a new signed version and makes it the active one. Callers check authority first. */
  set(nodeId: string, policy: NodePolicy, createdBy: string): ActivePolicy {
    const bodyJson = JSON.stringify(NodePolicy.parse(policy))
    const row = this.store.addPolicy({
      id: newId('pol'),
      nodeId,
      bodyJson,
      sign: (version) => signDetached(this.identity.priv, policyMessage(nodeId, version, bodyJson)),
      createdBy,
    })
    this.store.audit(createdBy, 'policy.set', nodeId, { version: row.version, policy })
    return this.read(row) as ActivePolicy
  }

  /** The active policy, or null when there is none or its signature does not verify. */
  active(nodeId: string): ActivePolicy | null {
    const row = this.store.activePolicy(nodeId)
    return row ? this.read(row) : null
  }

  private read(row: PolicyRow): ActivePolicy | null {
    const message = policyMessage(row.node_id, row.version, row.body_json)
    if (!verifyDetached(this.identity.pub, message, row.signature)) {
      // A row changed behind the conductor's back counts as no policy: everything is denied.
      this.store.audit('conductor', 'policy.signature_invalid', row.node_id, {
        version: row.version,
      })
      return null
    }
    return { id: row.id, version: row.version, policy: NodePolicy.parse(JSON.parse(row.body_json)) }
  }
}

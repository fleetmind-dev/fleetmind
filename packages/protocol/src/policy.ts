import { posix } from 'node:path'
import { z } from 'zod'

/** Node labels and account ids: short lowercase slugs the operator types in chat. */
export const Label = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'use lowercase letters, digits and dashes')

export const Tier = z.enum(['strict', 'edit', 'bypass'])
export type Tier = z.infer<typeof Tier>
const TIER_RANK: Record<Tier, number> = { strict: 0, edit: 1, bypass: 2 }
export const tierWithin = (tier: Tier, max: Tier): boolean => TIER_RANK[tier] <= TIER_RANK[max]

export const ApprovalKind = z.enum([
  'new_secret',
  'new_fs_root',
  'new_network',
  'tier_up',
  'new_account',
  'loop_start',
  'new_connection',
])
export type ApprovalKind = z.infer<typeof ApprovalKind>

export const Retention = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('keep') }),
  z.strictObject({ mode: z.literal('ttl'), seconds: z.number().int().positive() }),
  z.strictObject({ mode: z.literal('job_end'), seconds: z.number().int().nonnegative() }),
])
export type Retention = z.infer<typeof Retention>

const Peer = z.union([Label, z.literal('*')])

/** The primary configuration (PLAN 5.5a). Every list defaults to empty, which denies. */
export const NodePolicy = z.strictObject({
  node: Label,
  allowedAccounts: z.array(Label).default([]),
  /** Glob patterns over account ids. An explicit deny wins over `allowedAccounts`. */
  deniedAccounts: z.array(z.string().min(1)).default([]),
  /** Label for artifacts and context when the account sets none. */
  classification: z.string().min(1).optional(),
  master: z
    .strictObject({
      spawnWorkers: z.boolean().default(false),
      maxWorkers: z.number().int().min(0).max(64).default(1),
      permissionTierMax: Tier.default('strict'),
      fsRoots: z.array(z.string().min(1)).default([]),
      network: z.array(z.string().min(1)).default([]),
      secrets: z.array(z.string().min(1)).default([]),
      adapters: z.array(z.string().min(1)).default([]),
      /** Models workers here may run; empty: any the account offers (PLAN 5.18). */
      models: z.array(z.string().min(1)).default([]),
      /** Continuous mode (PLAN 5.14). */
      loops: z.boolean().default(false),
      /** Ceiling for workers started by loops; the lower of this and `maxWorkers` applies. */
      maxLoopWorkers: z.number().int().min(0).max(64).default(1),
      /** Tools and connectors usable here (PLAN 5.15). `repo:<name>` allows a repository's server. */
      connections: z.array(z.string().min(1)).default([]),
      /** Skills workers here may load, by name; `*` is every installed one (PLAN 5.16). */
      skills: z.array(z.string().min(1)).default([]),
      requireApprovalFor: z.array(ApprovalKind).default(ApprovalKind.options),
    })
    .prefault({}),
  residency: z
    .strictObject({
      /** false: accounts here log in on the node; no credential is delivered or taken. */
      credentialsLeaveNode: z.boolean().default(false),
    })
    .prefault({}),
  artifacts: z
    .strictObject({
      default: z
        .string()
        .regex(/^(stay|home:[a-z0-9][a-z0-9-]{0,62})$/)
        .default('stay'),
      mayReceiveFrom: z.array(Peer).default([]),
      maySendTo: z.array(Peer).default([]),
      classificationsAllowedIn: z.array(z.string().min(1)).default([]),
      metadataPrivate: z.boolean().default(false),
      maxSizeMB: z.number().positive().optional(),
      maxDiskMB: z.number().positive().optional(),
      retention: Retention.optional(),
    })
    .prefault({}),
  context: z
    .strictObject({
      read: z.array(z.string().min(1)).default([]),
      write: z.array(z.string().min(1)).default([]),
    })
    .prefault({}),
})
export type NodePolicy = z.infer<typeof NodePolicy>

/** What one worker may touch. Computed at spawn; it can only shrink (PLAN 5.6). */
export const Scope = z.strictObject({
  tier: Tier.default('strict'),
  fsRoots: z.array(z.string().min(1)).default([]),
  /** Hosts the worker may reach; `*` means any; empty means none beyond the provider. */
  network: z.array(z.string().min(1)).default([]),
  secrets: z.array(z.string().min(1)).default([]),
  tools: z.array(z.string().min(1)).default([]),
  /** Plain, non-secret variables. Secrets travel sealed, never here. */
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()).default({}),
})
export type Scope = z.infer<typeof Scope>

/** Where an artifact lives and whether it may leave (PLAN 5.12). */
export const ArtifactRule = z.strictObject({
  home: Label.optional(),
  leaveHome: z.boolean().default(true),
  retention: Retention.optional(),
})
export type ArtifactRule = z.infer<typeof ArtifactRule>

export type Verdict = { ok: true } | { ok: false; rule: string; message: string }
const deny = (rule: string, message: string): Verdict => ({ ok: false, rule, message })
const OK: Verdict = { ok: true }

export function globMatch(pattern: string, text: string): boolean {
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*')
  return new RegExp(`^${source}$`).test(text)
}

/** Half of the core rule: does this node's policy allow the account? */
export function policyAllowsAccount(policy: NodePolicy | null, accountId: string): Verdict {
  if (!policy) return deny('no_policy', 'the node has no policy')
  if (policy.deniedAccounts.some((pattern) => globMatch(pattern, accountId))) {
    return deny('account_denied', `policy of ${policy.node} denies account ${accountId}`)
  }
  if (!policy.allowedAccounts.includes(accountId)) {
    return deny('account_not_allowed', `policy of ${policy.node} does not allow ${accountId}`)
  }
  return OK
}

/** Normalizes an absolute or `~`-rooted path. Returns null for anything else. */
export function normalizeRoot(path: string): string | null {
  if (path.includes('\0')) return null
  const rooted = (text: string) => text.startsWith('/') || text === '~' || text.startsWith('~/')
  if (!rooted(path)) return null
  const normal = posix.normalize(path)
  // `~/../etc` normalizes to `etc`: a path that climbs out of its root is refused.
  if (!rooted(normal) || normal.split('/').includes('..')) return null
  return normal.length > 1 ? normal.replace(/\/+$/, '') : normal
}

export function pathWithin(path: string, root: string): boolean {
  const child = normalizeRoot(path)
  const parent = normalizeRoot(root)
  if (!child || !parent) return false
  return child === parent || child.startsWith(parent === '/' ? '/' : `${parent}/`)
}

export interface SpawnFacts {
  accountId: string
  adapter: string
  /** Workers already running on the node, not counting this one. */
  runningWorkers: number
  /** True when the instruction carries a credential from the conductor vault. */
  deliversCredential: boolean
}

/** Checked by the conductor before signing and again by the node before spawning. */
export function checkSpawn(policy: NodePolicy | null, facts: SpawnFacts): Verdict {
  const account = policyAllowsAccount(policy, facts.accountId)
  if (!account.ok || !policy) return account
  const { master } = policy
  if (!master.spawnWorkers) {
    return deny('spawn_disabled', `policy of ${policy.node} does not let the master spawn workers`)
  }
  if (facts.runningWorkers >= master.maxWorkers) {
    return deny('max_workers', `${policy.node} already runs ${master.maxWorkers} worker(s)`)
  }
  if (!master.adapters.includes(facts.adapter)) {
    return deny('adapter_not_allowed', `policy of ${policy.node} does not allow ${facts.adapter}`)
  }
  if (facts.deliversCredential && !policy.residency.credentialsLeaveNode) {
    return deny(
      'credential_residency',
      `${policy.node} only uses credentials created on the node; none may be delivered to it`,
    )
  }
  return OK
}

/** A model the node policy leaves out is refused; no model is the provider's default. */
export function checkModel(policy: NodePolicy | null, model: string | undefined): Verdict {
  if (!policy) return deny('no_policy', 'the node has no policy')
  const { models } = policy.master
  if (model === undefined || models.length === 0 || models.includes(model)) return OK
  return deny('model_not_allowed', `policy of ${policy.node} does not allow the model ${model}`)
}

/** A scope must sit inside the node policy envelope; nothing is trimmed silently. */
export function checkScope(policy: NodePolicy | null, scope: Scope): Verdict {
  if (!policy) return deny('no_policy', 'the node has no policy')
  const { master } = policy
  if (!tierWithin(scope.tier, master.permissionTierMax)) {
    return deny(
      'tier_exceeds_max',
      `tier ${scope.tier} is above ${master.permissionTierMax} allowed on ${policy.node}`,
    )
  }
  for (const root of scope.fsRoots) {
    if (!master.fsRoots.some((allowed) => pathWithin(root, allowed))) {
      return deny('fs_root_outside_policy', `path ${root} is outside the roots of ${policy.node}`)
    }
  }
  if (!master.network.includes('*')) {
    for (const host of scope.network) {
      if (!master.network.includes(host)) {
        return deny('network_outside_policy', `host ${host} is not allowed on ${policy.node}`)
      }
    }
  }
  for (const name of scope.secrets) {
    if (!master.secrets.includes(name)) {
      return deny('secret_outside_policy', `secret ${name} is not grantable on ${policy.node}`)
    }
  }
  return OK
}

const listed = (list: string[], label: string): boolean =>
  list.includes('*') || list.includes(label)

/** Node half of the connection rule (PLAN 5.15): its policy lists it, and the labels agree. */
export function checkConnection(
  policy: NodePolicy | null,
  connection: { id: string; classification?: string },
): Verdict {
  if (!policy) return deny('no_policy', 'the node has no policy')
  if (!policy.master.connections.includes(connection.id)) {
    return deny(
      'connection_not_allowed',
      `policy of ${policy.node} does not list the connection ${connection.id}`,
    )
  }
  const label = connection.classification
  // A classified connection only on a node of the same class: a node with none is not one.
  if (label && label !== policy.classification) {
    return deny(
      'connection_classification',
      `${connection.id} is a ${label} connection and ${policy.node} is ${policy.classification ? `a ${policy.classification} node` : 'not classified'}`,
    )
  }
  return OK
}

/**
 * PLAN 5.17: true when writes must not go through a connection, because what it writes is
 * (or may be) labelled as coming from an app and the operator has not accepted that.
 */
export function brandedRoute(
  connection: { service: string; brandsOutput: 'no' | 'yes' | 'unknown' },
  attribution: { omitAi: boolean; allowBranded: string[] },
): boolean {
  return (
    attribution.omitAi &&
    connection.brandsOutput !== 'no' &&
    !attribution.allowBranded.includes(connection.service)
  )
}

export interface ArtifactFacts {
  classification: string
  restricted: boolean
  rule: ArtifactRule
}

/** Source side of a transfer: may this node send the artifact to `dstLabel`? */
export function checkSend(
  policy: NodePolicy | null,
  artifact: ArtifactFacts,
  dstLabel: string,
): Verdict {
  if (!policy) return deny('no_policy', 'the node has no policy')
  if (artifact.restricted) {
    return deny('artifact_restricted', 'the artifact holds a secret value and must stay')
  }
  // Leaving is allowed only towards the home node; once there it stays.
  if (!artifact.rule.leaveHome && artifact.rule.home !== dstLabel) {
    return deny('leave_home_false', 'the artifact may not leave its home node')
  }
  if (!listed(policy.artifacts.maySendTo, dstLabel)) {
    return deny('send_not_allowed', `${policy.node} may not send artifacts to ${dstLabel}`)
  }
  return OK
}

/** Destination side of a transfer: may this node receive it from `srcLabel`? */
export function checkReceive(
  policy: NodePolicy | null,
  srcLabel: string,
  artifact: { classification: string; size: number },
): Verdict {
  if (!policy) return deny('no_policy', 'the node has no policy')
  if (!listed(policy.artifacts.mayReceiveFrom, srcLabel)) {
    return deny('receive_not_allowed', `${policy.node} may not receive artifacts from ${srcLabel}`)
  }
  if (!policy.artifacts.classificationsAllowedIn.includes(artifact.classification)) {
    return deny(
      'classification_not_allowed',
      `${policy.node} does not accept ${artifact.classification} artifacts`,
    )
  }
  const cap = policy.artifacts.maxSizeMB
  if (cap !== undefined && artifact.size > cap * 1024 * 1024) {
    return deny('size_cap', `the artifact is larger than the ${cap} MB cap of ${policy.node}`)
  }
  return OK
}

/** May a worker on this node load the skill? Only what the node's own policy lists. */
export const policyAllowsSkill = (policy: NodePolicy | null | undefined, skill: string): boolean =>
  !!policy && (policy.master.skills.includes('*') || policy.master.skills.includes(skill))

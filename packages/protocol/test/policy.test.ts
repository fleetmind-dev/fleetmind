import { describe, expect, it } from 'vitest'
import {
  ArtifactRule,
  checkModel,
  checkReceive,
  checkScope,
  checkSend,
  checkSpawn,
  globMatch,
  NodePolicy,
  normalizeRoot,
  pathWithin,
  policyAllowsAccount,
  Scope,
  type Verdict,
} from '../src/index.js'

const rule = (verdict: Verdict): string => (verdict.ok ? 'ok' : verdict.rule)

const work = NodePolicy.parse({
  node: 'work-pc',
  allowedAccounts: ['work-account'],
  deniedAccounts: ['*personal*'],
  master: {
    spawnWorkers: true,
    maxWorkers: 2,
    permissionTierMax: 'strict',
    fsRoots: ['~/work'],
    network: ['git.example.com', 'api.anthropic.com'],
    secrets: [],
    adapters: ['claude-code'],
  },
  artifacts: { classificationsAllowedIn: ['work'] },
})

const personal = NodePolicy.parse({
  node: 'nas',
  allowedAccounts: ['personal-account'],
  master: {
    spawnWorkers: true,
    permissionTierMax: 'edit',
    fsRoots: ['/srv/projects'],
    network: ['*'],
    secrets: ['GH_TOKEN'],
    adapters: ['claude-code'],
  },
  residency: { credentialsLeaveNode: true },
  artifacts: {
    mayReceiveFrom: ['vps'],
    maySendTo: ['*'],
    classificationsAllowedIn: ['personal'],
    maxSizeMB: 1,
  },
})

describe('NodePolicy', () => {
  it('denies everything by default', () => {
    const policy = NodePolicy.parse({ node: 'fresh' })
    expect(policy.allowedAccounts).toEqual([])
    expect(policy.master).toMatchObject({ spawnWorkers: false, permissionTierMax: 'strict' })
    expect(policy.master.requireApprovalFor).toHaveLength(7)
    expect(policy.master).toMatchObject({ loops: false, maxLoopWorkers: 1, connections: [] })
    expect(policy.residency.credentialsLeaveNode).toBe(false)
    expect(policy.artifacts.default).toBe('stay')
    expect(policy.context).toEqual({ read: [], write: [] })
  })

  it('rejects unknown fields and bad labels', () => {
    expect(() => NodePolicy.parse({ node: 'a', allowAll: true })).toThrow()
    expect(() => NodePolicy.parse({ node: 'Bad Label' })).toThrow()
    expect(() => NodePolicy.parse({ node: 'a', artifacts: { default: 'home:' } })).toThrow()
  })
})

describe('core rule, node half', () => {
  it.each([
    [work, 'work-account', 'ok'],
    [work, 'personal-account', 'account_denied'],
    [work, 'other-account', 'account_not_allowed'],
    [personal, 'personal-account', 'ok'],
    [personal, 'work-account', 'account_not_allowed'],
    [null, 'work-account', 'no_policy'],
    // An explicit deny wins even when the account is also listed as allowed.
    [
      NodePolicy.parse({
        node: 'x',
        allowedAccounts: ['a-personal'],
        deniedAccounts: ['*personal*'],
      }),
      'a-personal',
      'account_denied',
    ],
  ])('%#: account %s -> %s', (policy, account, expected) => {
    expect(rule(policyAllowsAccount(policy, account))).toBe(expected)
  })

  it('matches globs literally apart from the star', () => {
    expect(globMatch('*personal*', 'my-personal-max')).toBe(true)
    expect(globMatch('a.b', 'axb')).toBe(false)
    expect(globMatch('team-*', 'team-1')).toBe(true)
    expect(globMatch('team-*', 'xteam-1')).toBe(false)
  })
})

describe('checkSpawn', () => {
  const facts = {
    accountId: 'work-account',
    adapter: 'claude-code',
    runningWorkers: 0,
    deliversCredential: false,
  }
  it.each([
    [work, facts, 'ok'],
    [work, { ...facts, accountId: 'personal-account' }, 'account_denied'],
    [work, { ...facts, runningWorkers: 2 }, 'max_workers'],
    [work, { ...facts, adapter: 'codex' }, 'adapter_not_allowed'],
    // The work machine never accepts a credential from the conductor vault.
    [work, { ...facts, deliversCredential: true }, 'credential_residency'],
    [personal, { ...facts, accountId: 'personal-account', deliversCredential: true }, 'ok'],
    [NodePolicy.parse({ node: 'x', allowedAccounts: ['work-account'] }), facts, 'spawn_disabled'],
    [null, facts, 'no_policy'],
  ])('%#: -> %s', (policy, input, expected) => {
    expect(rule(checkSpawn(policy, input))).toBe(expected)
  })
})

describe('checkModel', () => {
  const pinned = NodePolicy.parse({ node: 'x', master: { models: ['small'] } })
  it.each([
    [work, 'any', 'ok'],
    [pinned, 'small', 'ok'],
    [pinned, 'large', 'model_not_allowed'],
    // No model: the provider's default, which the policy does not name.
    [pinned, undefined, 'ok'],
    [null, 'small', 'no_policy'],
  ])('%#: %s -> %s', (policy, model, expected) => {
    expect(rule(checkModel(policy, model))).toBe(expected)
  })
})

describe('checkScope', () => {
  const scope = (input: Record<string, unknown>) => Scope.parse(input)
  it.each([
    [work, {}, 'ok'],
    [work, { fsRoots: ['~/work/repo'] }, 'ok'],
    [work, { fsRoots: ['~/work/../.ssh'] }, 'fs_root_outside_policy'],
    [work, { fsRoots: ['~/workspace'] }, 'fs_root_outside_policy'],
    [work, { fsRoots: ['relative/path'] }, 'fs_root_outside_policy'],
    [work, { tier: 'edit' }, 'tier_exceeds_max'],
    [work, { network: ['api.anthropic.com'] }, 'ok'],
    [work, { network: ['evil.example'] }, 'network_outside_policy'],
    [work, { secrets: ['GH_TOKEN'] }, 'secret_outside_policy'],
    [
      personal,
      {
        tier: 'edit',
        fsRoots: ['/srv/projects/app'],
        network: ['any.example'],
        secrets: ['GH_TOKEN'],
      },
      'ok',
    ],
    [personal, { tier: 'bypass' }, 'tier_exceeds_max'],
    [personal, { secrets: ['AWS_KEY'] }, 'secret_outside_policy'],
    [null, {}, 'no_policy'],
  ])('%#: %j -> %s', (policy, input, expected) => {
    expect(rule(checkScope(policy, scope(input)))).toBe(expected)
  })

  it('normalizes roots and refuses traversal', () => {
    expect(normalizeRoot('/a/b/../c/')).toBe('/a/c')
    expect(normalizeRoot('~/work/')).toBe('~/work')
    expect(normalizeRoot('~/../etc')).toBeNull()
    expect(normalizeRoot('work')).toBeNull()
    expect(normalizeRoot('/a\0b')).toBeNull()
    expect(pathWithin('/srv/projects', '/srv/projects')).toBe(true)
    expect(pathWithin('/srv/projects-evil', '/srv/projects')).toBe(false)
    expect(pathWithin('/anything', '/')).toBe(true)
  })
})

describe('artifact moves', () => {
  const stay = ArtifactRule.parse({ home: 'work-pc', leaveHome: false })
  const free = ArtifactRule.parse({ home: 'nas' })
  const workFile = { classification: 'work', restricted: false, rule: stay }
  const personalFile = { classification: 'personal', restricted: false, rule: free }

  it.each([
    [work, workFile, 'nas', 'leave_home_false'],
    // Even without the account rule, the work machine may send to nobody.
    [work, { ...workFile, rule: ArtifactRule.parse({}) }, 'nas', 'send_not_allowed'],
    [personal, personalFile, 'vps', 'ok'],
    [personal, { ...personalFile, restricted: true }, 'vps', 'artifact_restricted'],
    // leaveHome false still allows the trip to the home node.
    [
      personal,
      { ...personalFile, rule: ArtifactRule.parse({ home: 'vps', leaveHome: false }) },
      'vps',
      'ok',
    ],
    [
      personal,
      { ...personalFile, rule: ArtifactRule.parse({ home: 'vps', leaveHome: false }) },
      'other',
      'leave_home_false',
    ],
    [null, personalFile, 'vps', 'no_policy'],
  ])('%#: send to %s -> %s', (policy, artifact, dst, expected) => {
    expect(rule(checkSend(policy, artifact, dst))).toBe(expected)
  })

  it.each([
    [personal, 'vps', { classification: 'personal', size: 10 }, 'ok'],
    [personal, 'work-pc', { classification: 'personal', size: 10 }, 'receive_not_allowed'],
    [personal, 'vps', { classification: 'work', size: 10 }, 'classification_not_allowed'],
    [personal, 'vps', { classification: 'personal', size: 2 * 1024 * 1024 }, 'size_cap'],
    [work, 'nas', { classification: 'work', size: 10 }, 'receive_not_allowed'],
    [null, 'vps', { classification: 'personal', size: 10 }, 'no_policy'],
  ])('%#: receive from %s -> %s', (policy, src, artifact, expected) => {
    expect(rule(checkReceive(policy, src, artifact))).toBe(expected)
  })
})

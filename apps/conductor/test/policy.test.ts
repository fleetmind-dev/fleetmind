import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FakeAdapter } from '@fleetmind/adapter-sdk'
import { sealTo } from '@fleetmind/core'
import { accountProfileDir, enableFullControl } from '@fleetmind/node'
import { type Instruction, NodePolicy } from '@fleetmind/protocol'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Actor } from '../src/capabilities.js'
import { policyRisks } from '../src/engine.js'
import { policyTemplate } from '../src/policies.js'
import type { FileSecrets } from '../src/secrets.js'
import type { SpawnResult } from '../src/workers.js'
import { Harness, type TestNode, testAdapters, waitFor } from './harness.js'

let h: Harness
beforeEach(async () => {
  h = await Harness.start({
    config: { accounts: { allowVaultToken: true }, approvals: { mode: 'chat' } },
  })
})
afterEach(() => h.close())

const MASTER: Actor = { kind: 'master', name: 'master' }
const PERSONAL_TOKEN = 'personal-token-canary-7f3a'
const SECRET = 'gh-secret-canary-91c2'
const hash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 12)

const audit = (action: string): Record<string, unknown>[] =>
  h.conductor.store.auditRows({ action, limit: 100 }).map((row) => ({
    actor: row.actor,
    target: row.target,
    ...(JSON.parse(row.detail_json) as Record<string, unknown>),
  }))

function spawned(result: SpawnResult): Extract<SpawnResult, { ok: true }> {
  if (!result.ok) throw new Error(`spawn refused: ${result.rule}: ${result.message}`)
  return result
}

const ended = (id: string) =>
  waitFor(() => {
    const row = h.conductor.store.worker(id)
    return row && row.state !== 'starting' && row.state !== 'running' ? row : undefined
  }, `worker ${id} to end`)

const texts = (workerId: string) =>
  h.conductor.store
    .events(workerId)
    .filter((event) => event.type === 'text')
    .map((event) => (JSON.parse(event.payload_json) as { text: string }).text)

async function setPolicy(node: TestNode, input: unknown): Promise<void> {
  h.conductor.engine.setPolicy(node.id, input, 'operator')
  const version = h.conductor.policies.active(node.id)?.version
  await waitFor(() => node.agent.state.policyVersion === version, `the policy on ${node.label}`)
}

const secrets = () => h.conductor.vault.secrets as FileSecrets

/** Records every signed instruction a node is sent. */
function watch(node: TestNode): Instruction[] {
  const seen: Instruction[] = []
  h.conductor.hub.on('instruction', (nodeId, instruction) => {
    if (nodeId === node.id) seen.push(instruction)
  })
  return seen
}

describe('restricted work machine (acceptance 5)', () => {
  let workPc: TestNode
  let home: TestNode
  let toWork: Instruction[]
  let toHome: Instruction[]

  const workPolicy = {
    node: 'work-pc',
    allowedAccounts: ['work-account'],
    deniedAccounts: ['*personal*'],
    classification: 'work',
    master: { spawnWorkers: true, maxWorkers: 2, adapters: ['fake'] },
  }

  beforeEach(async () => {
    workPc = await h.addNode('work-pc')
    home = await h.addNode('home')
    toWork = watch(workPc)
    toHome = watch(home)
    const { accounts, vault } = h.conductor
    accounts.add(
      {
        id: 'work-account',
        provider: 'fake',
        pinned: true,
        allowedNodes: ['work-pc'],
        caps: { classification: 'work' },
      },
      'operator',
    )
    accounts.add(
      {
        id: 'personal-account',
        provider: 'fake',
        credentialMode: 'vault-token',
        allowedNodes: ['home'],
        caps: { classification: 'personal' },
      },
      'operator',
    )
    vault.setCredential('personal-account', PERSONAL_TOKEN, 'operator')
    await setPolicy(workPc, workPolicy)
    const personal = policyTemplate('personal', 'home', ['personal-account'])
    await setPolicy(home, { ...personal, master: { ...personal.master, adapters: ['fake'] } })
    h.login(workPc, 'work-account', 'fake')
  })

  it('(a) a job placed on the work machine runs under the work account', async () => {
    const run = spawned(
      h.conductor.workers.spawn({ prompt: '!whoami', node: 'work-pc', spawnedBy: 'master' }),
    )
    expect(run.account).toBe('work-account')
    await ended(run.workerId)
    expect(texts(run.workerId)).toEqual(['login:work-account'])
  })

  it('(b) the personal account on the work machine is refused by the conductor and by the node', async () => {
    const { conductor } = h
    // The account's own list says no.
    const unbound = conductor.workers.spawn({
      prompt: 'x',
      node: 'work-pc',
      account: 'personal-account',
      spawnedBy: 'master',
    })
    expect(unbound).toMatchObject({ ok: false, rule: 'account_not_bound' })
    // Even if the account listed the node, the node's policy denies it.
    conductor.accounts.setBinding('personal-account', ['home', 'work-pc'], false, 'operator')
    const denied = conductor.capabilities.call(MASTER, 'threads_open', {
      title: 'try the personal account at work',
      prompt: '!whoami',
      node: 'work-pc',
      account: 'personal-account',
    })
    expect(JSON.parse(denied.text)).toMatchObject({
      state: 'failed',
      note: expect.stringMatching(/denies account personal-account/),
    })
    expect(toWork.filter((instruction) => instruction.op === 'worker.spawn')).toEqual([])

    // A conductor that signed it anyway (a bug, or a stolen session): the node refuses.
    const forged = await conductor.hub.instruct(workPc.id, {
      op: 'worker.spawn',
      workerId: 'wrk_forged_personal',
      accountId: 'personal-account',
      adapter: 'fake',
      ttlSeconds: 60,
      classification: 'personal',
    })
    expect(forged).toMatchObject({ ok: false, code: 'account_denied' })
    expect(workPc.supervisor.size).toBe(0)
  })

  it('(c) the work credential is never on the conductor and the account runs nowhere else', async () => {
    const { conductor } = h
    expect(conductor.store.credential('work-account')).toBeUndefined()
    expect(() =>
      conductor.vault.setCredential('work-account', 'work-token-canary', 'operator'),
    ).toThrow(/logs in on its node/)
    expect(conductor.store.credential('work-account')).toBeUndefined()
    expect(audit('credential.refused')).toHaveLength(1)

    const elsewhere = conductor.workers.spawn({
      prompt: 'x',
      node: 'home',
      account: 'work-account',
      spawnedBy: 'master',
    })
    expect(elsewhere).toMatchObject({ ok: false, rule: 'account_not_bound' })
    const forged = await conductor.hub.instruct(home.id, {
      op: 'worker.spawn',
      workerId: 'wrk_forged_work',
      accountId: 'work-account',
      adapter: 'fake',
      ttlSeconds: 60,
      classification: 'work',
    })
    expect(forged).toMatchObject({ ok: false, code: 'account_not_allowed' })

    // A real job on the work machine: nothing about its login ever reaches another node.
    const run = spawned(
      conductor.workers.spawn({ prompt: '!whoami', node: 'work-pc', spawnedBy: 'master' }),
    )
    await ended(run.workerId)
    const login = join(accountProfileDir(workPc.dir, 'work-account', 'fake'), 'login.json')
    expect(existsSync(login)).toBe(true)
    expect(existsSync(accountProfileDir(home.dir, 'work-account', 'fake'))).toBe(false)
    expect(toHome.some((i) => 'credential' in i && i.credential)).toBe(false)
  })

  it('(b) a profile the master applies is a shorthand that grants nothing (PLAN 5.5b)', async () => {
    const { conductor } = h
    const open = (args: Record<string, unknown>) =>
      JSON.parse(
        conductor.capabilities.call(MASTER, 'threads_open', {
          title: 'p',
          prompt: '!whoami',
          ...args,
        }).text,
      )
    conductor.store.addProfile({
      id: 'prof_home',
      name: 'home-only',
      accountId: 'personal-account',
      tier: 'strict',
      capabilities: {},
      nodes: ['home'],
    })
    const run = open({ profile: 'home-only' })
    expect(run).toMatchObject({ state: 'running' })
    expect(conductor.store.worker(run.workers[0])?.account_id).toBe('personal-account')
    // The profile's nodes hold even when the master names another one.
    expect(open({ profile: 'home-only', node: 'work-pc' })).toMatchObject({
      state: 'failed',
      note: expect.stringMatching(/the profile allows only the nodes home/),
    })
    // A profile that points the personal account at the work machine is still refused there.
    conductor.store.addProfile({
      id: 'prof_work',
      name: 'personal-at-work',
      accountId: 'personal-account',
      tier: 'strict',
      capabilities: {},
      nodes: ['work-pc'],
    })
    expect(open({ profile: 'personal-at-work' })).toMatchObject({ state: 'failed' })
    expect(
      conductor.capabilities.call(MASTER, 'threads_open', {
        title: 'p',
        prompt: 'x',
        profile: 'missing',
      }).text,
    ).toMatch(/no profile named missing/)
    expect(toWork.filter((instruction) => instruction.op === 'worker.spawn')).toEqual([])
  })

  it('(d) the personal credential is never delivered to the work machine', async () => {
    const { conductor } = h
    const run = spawned(
      conductor.workers.spawn({
        prompt: '!hash FAKE_TOKEN',
        account: 'personal-account',
        spawnedBy: 'master',
      }),
    )
    expect(run.node).toBe('home')
    await ended(run.workerId)
    expect(texts(run.workerId)).toEqual([hash(PERSONAL_TOKEN)])
    // Only the node that ran it was sent the credential.
    expect(toHome.filter((i) => i.op === 'worker.spawn' && i.credential)).toHaveLength(1)
    expect(toWork.some((i) => 'credential' in i && i.credential)).toBe(false)

    // The work machine refuses any delivered credential, even for its own account.
    const box = conductor.store.node(workPc.id)?.box_pubkey as string
    const forged = await conductor.hub.instruct(workPc.id, {
      op: 'worker.spawn',
      workerId: 'wrk_forged_credential',
      accountId: 'work-account',
      adapter: 'fake',
      credential: {
        kind: 'oauthToken',
        sealed: sealTo(box, Buffer.from(PERSONAL_TOKEN), 'wrk_forged_credential'),
      },
      ttlSeconds: 60,
      classification: 'work',
    })
    expect(forged).toMatchObject({ ok: false, code: 'credential_residency' })
    // The work machine records that refusal in its own log (acceptance 5f).
    expect(
      workPc.agent.state
        .auditEntries()
        .filter((entry) => entry.action === 'instruction.refused')
        .map((entry) => entry.detail.code),
    ).toContain('credential_residency')
  })

  it('(e) widening either list needs the operator, who is told the risk', async () => {
    const { conductor } = h
    await h.pair()
    const wider = {
      ...workPolicy,
      allowedAccounts: ['work-account', 'personal-account'],
      deniedAccounts: [],
    }

    // The master can only propose. Nothing changes.
    const proposed = conductor.capabilities.call(MASTER, 'policy_propose', {
      node: 'work-pc',
      policy: wider,
      reason: 'the operator asked to use the personal account at work',
    })
    expect(proposed.text).toMatch(/waiting for the operator; nothing changed/)
    expect(conductor.policies.active(workPc.id)?.policy.allowedAccounts).toEqual(['work-account'])
    const ask = await h.heard(/Policy change for node work-pc/)
    expect(ask.text).toContain('workers under personal-account will be able to run on work-pc')
    expect(ask.text).toContain('the account is labelled personal, this node work')
    expect(ask.text).toContain('removes the rule that denies accounts matching "*personal*"')
    expect(ask.buttons?.map((button) => button.label)).toEqual(['Approve', 'Deny'])

    // Someone else pressing the button: no effect, no answer.
    const approve = ask.buttons?.[0]?.data as string
    expect(await h.surface.press(approve, 'someone-else')).toBeUndefined()
    expect(conductor.policies.active(workPc.id)?.policy.allowedAccounts).toEqual(['work-account'])

    // The operator approves in the chat: now, and only now, the policy changes.
    expect(await h.surface.press(approve)).toMatch(/approved/)
    await waitFor(() => workPc.agent.state.policy?.allowedAccounts.length === 2, 'the new policy')
    const version = conductor.policies.active(workPc.id)?.version
    expect(conductor.store.policyVersions(workPc.id)[0]).toMatchObject({
      created_by: expect.stringMatching(/^op_/),
    })
    // The same button again does nothing.
    expect(await h.surface.press(approve)).toMatch(/already answered/)
    expect(conductor.policies.active(workPc.id)?.version).toBe(version)

    // The work account on another node: the policy alone cannot do it, the account must change.
    const homePolicy = conductor.policies.active(home.id)?.policy as NodePolicy
    const withWork = {
      ...homePolicy,
      allowedAccounts: [...homePolicy.allowedAccounts, 'work-account'],
    }
    const blocked = conductor.capabilities.call(MASTER, 'policy_propose', {
      node: 'home',
      policy: withWork,
      reason: 'run work jobs at home',
    })
    expect(blocked).toMatchObject({
      isError: true,
      text: expect.stringMatching(/pinned to another node/),
    })
    expect(() => conductor.engine.setPolicy(home.id, withWork, 'operator')).toThrow(/pinned/)

    const moved = conductor.capabilities.call(MASTER, 'policy_propose', {
      account: 'work-account',
      allowedNodes: ['home'],
      reason: 'move the work account',
    })
    expect(moved.text).toMatch(/waiting for the operator/)
    const warning = await h.heard(/Change to account work-account/)
    expect(warning.text).toContain('work-account is pinned')
    expect(warning.text).toContain('nothing is copied')
    expect(conductor.accounts.get('work-account')?.nodeIds).toEqual([workPc.id])
    expect(await h.surface.press(warning.buttons?.[1]?.data as string)).toMatch(/denied/)
    expect(conductor.accounts.get('work-account')?.nodeIds).toEqual([workPc.id])

    // Asked again and approved by the operator: only then does the account move.
    conductor.capabilities.call(MASTER, 'policy_propose', {
      account: 'work-account',
      allowedNodes: ['home'],
      reason: 'move the work account',
    })
    const again = await waitFor(
      () => h.surface.sent.filter((m) => /Change to account work-account/.test(m.text))[1],
      'the second question',
    )
    expect(
      await h.surface.press(again.buttons?.[0]?.data as string, 'someone-else'),
    ).toBeUndefined()
    expect(conductor.accounts.get('work-account')?.nodeIds).toEqual([workPc.id])
    expect(await h.surface.press(again.buttons?.[0]?.data as string)).toMatch(/approved/)
    expect(conductor.accounts.get('work-account')?.nodeIds).toEqual([home.id])
  })

  it('(f) the audit log shows each refusal', async () => {
    const { conductor } = h
    conductor.workers.spawn({
      prompt: 'x',
      node: 'work-pc',
      account: 'personal-account',
      spawnedBy: 'master',
    })
    conductor.workers.spawn({
      prompt: 'x',
      node: 'home',
      account: 'work-account',
      spawnedBy: 'master',
    })
    await conductor.hub.instruct(workPc.id, {
      op: 'worker.spawn',
      workerId: 'wrk_forged',
      accountId: 'personal-account',
      adapter: 'fake',
      ttlSeconds: 60,
      classification: 'personal',
    })
    await conductor.hub.instruct(home.id, {
      op: 'worker.spawn',
      workerId: 'wrk_forged_work',
      accountId: 'work-account',
      adapter: 'fake',
      ttlSeconds: 60,
      classification: 'work',
    })
    // The account lists the work machine, but the node policy still denies it.
    conductor.accounts.setBinding('personal-account', ['home', 'work-pc'], false, 'operator')
    conductor.capabilities.call(MASTER, 'threads_open', {
      title: 'personal account at work',
      prompt: 'x',
      node: 'work-pc',
      account: 'personal-account',
    })
    // The master trying to widen the policy past a pinned account.
    const homePolicy = conductor.policies.active(home.id)?.policy as NodePolicy
    conductor.capabilities.call(MASTER, 'policy_propose', {
      node: 'home',
      policy: { ...homePolicy, allowedAccounts: [...homePolicy.allowedAccounts, 'work-account'] },
      reason: 'run work jobs at home',
    })
    expect(audit('worker.refused').map((row) => [row.actor, row.rule])).toEqual([
      ['master', expect.stringMatching(/^account_/)],
      ['master', 'account_not_bound'],
      ['master', 'account_not_bound'],
    ])
    expect(audit('worker.refused')[0]?.message).toMatch(/denies account personal-account/)
    expect(audit('capability.refused')).toEqual([
      expect.objectContaining({
        actor: 'master',
        target: 'policy_propose',
        message: expect.stringMatching(/pinned to another node/),
      }),
    ])
    // Each node recorded its own refusal too, in its local log.
    const refused = (node: TestNode) =>
      node.agent.state
        .auditEntries()
        .filter((e) => e.action === 'instruction.refused')
        .map((entry) => entry.detail.code)
    expect(refused(workPc)).toEqual(['account_denied'])
    expect(refused(home)).toEqual(['account_not_allowed'])
    expect(conductor.store.verifyAudit()).toMatchObject({ ok: true })
  })
})

describe('nothing widens its own access (acceptance 8)', () => {
  let node: TestNode
  const granted = { match: 'granted access: secret (\\w+)', do: ['!hash $1', '!sleep 300'] }

  beforeEach(async () => {
    node = await h.addNode('alpha', {
      adapters: [new FakeAdapter({ scenario: [granted] }), ...testAdapters().slice(1)],
    })
    await h.allow(node, 'personal-account', {
      policy: {
        master: {
          spawnWorkers: true,
          maxWorkers: 4,
          adapters: ['fake', 'claude-code'],
          secrets: ['GH_TOKEN'],
          permissionTierMax: 'edit',
        },
      },
      // Two at once, so a second worker can show that a grant stays with the first.
      account: { maxConcurrent: 2 },
    })
    secrets().set('GH_TOKEN', SECRET)
    secrets().set('OTHER_TOKEN', 'other-secret-canary-55aa')
    await h.pair()
  })

  const request = (kind: string, name: string) =>
    `!mcp access_request {"kind":"${kind}","name":"${name}","reason":"needed for the job"}`

  it('a worker gets a secret only after the operator approves, for itself, for a while', async () => {
    const { conductor } = h
    const run = spawned(
      conductor.workers.spawn({
        prompt: `!hash GH_TOKEN\n${request('secret', 'GH_TOKEN')}\n!sleep 60000`,
        // Still running when the grant runs out: the grant restarts it with a shorter task, and
        // on a slow machine that task could end first. Outlives the hour the test skips, too.
        keep: true,
        ttlSeconds: 3 * 3600,
        spawnedBy: 'master',
      }),
    )
    const ask = await h.heard(/Access request from worker:/)
    expect(ask.text).toContain('secret GH_TOKEN, for this worker only, for 1 h')
    expect(ask.text).toContain('needed for the job')
    // Asked, not given: the worker still has nothing.
    await waitFor(() => texts(run.workerId).length >= 2, 'the answer to reach the worker')
    expect(texts(run.workerId).slice(0, 2)).toEqual([
      'unset',
      'the operator was asked; nothing is granted yet',
    ])
    expect(conductor.store.activeGrants(run.workerId)).toEqual([])

    // A forwarded button pressed by someone else is ignored and audited.
    const [approve] = ask.buttons ?? []
    expect(await h.surface.press(approve?.data as string, 'stranger')).toBeUndefined()
    expect(audit('approval.rejected')[0]).toMatchObject({
      actor: 'stranger',
      reason: 'not_an_operator',
    })
    expect(conductor.store.activeGrants(run.workerId)).toEqual([])

    expect(await h.surface.press(approve?.data as string)).toMatch(/granted to that worker until/)
    const [grant] = conductor.store.activeGrants(run.workerId)
    expect(grant).toMatchObject({ kind: 'secret', name: 'GH_TOKEN', worker_id: run.workerId })
    expect((grant?.expires_at ?? 0) - Date.now()).toBeLessThanOrEqual(3_600_000)
    // The worker now has it, in its environment, and only its value's hash ever shows.
    await waitFor(
      () => texts(run.workerId).includes(hash(SECRET)),
      'the secret to reach the worker',
    )
    // Narrow: a second worker on the same node and account, started now, does not have it.
    const sibling = spawned(
      conductor.workers.spawn({ prompt: '!hash GH_TOKEN', spawnedBy: 'master' }),
    )
    await ended(sibling.workerId)
    expect(texts(sibling.workerId)).toEqual(['unset'])
    const other = conductor.store.worker(sibling.workerId)
    if (!other) throw new Error('no sibling worker')
    expect(conductor.engine.scopeOf(other).secrets).not.toContain('GH_TOKEN')
    // A replayed button does nothing.
    expect(await h.surface.press(approve?.data as string)).toMatch(/already answered/)
    expect(conductor.store.activeGrants()).toHaveLength(1)
    // Time-boxed: an hour later the grant is gone and the vault no longer releases the secret.
    const worker = conductor.store.worker(run.workerId)
    if (!worker) throw new Error('no worker')
    h.advance(3_600_001)
    expect(conductor.store.activeGrants()).toEqual([])
    const scope = conductor.engine.scopeOf(worker)
    expect(scope.secrets).not.toContain('GH_TOKEN')
    expect(worker.state).toBe('running')
    await expect(conductor.vault.release(worker, 'GH_TOKEN', scope)).rejects.toThrow(/not_in_scope/)
    expect(conductor.workers.stop(run.workerId, 'kill', 'test')).toBe(true)
    await ended(run.workerId)
    expect(audit('access.granted')).toHaveLength(1)
  })

  it('a wider path, network or tier is granted only by the operator, to one worker, for a while', async () => {
    const { conductor } = h
    const current = conductor.policies.active(node.id)?.policy
    if (!current) throw new Error('no policy')
    await setPolicy(node, {
      ...current,
      master: { ...current.master, fsRoots: ['/srv/data'], network: ['api.example.com'] },
    })
    const seen = watch(node)
    const run = spawned(
      conductor.workers.spawn({
        prompt: [
          request('fs_root', '/srv/data/reports'),
          request('network', 'api.example.com'),
          request('tier', 'edit'),
          '!sleep 60000',
        ].join('\n'),
        spawnedBy: 'test',
      }),
    )
    const asks = [
      await h.heard(/Access request from worker:.*fs_root \/srv\/data\/reports/s),
      await h.heard(/Access request from worker:.*network api\.example\.com/s),
      await h.heard(/Access request from worker:.*tier edit/s),
    ]
    // Asked, not given.
    const worker = conductor.store.worker(run.workerId)
    if (!worker) throw new Error('no worker')
    const before = conductor.engine.scopeOf(worker)
    expect(before.fsRoots).not.toContain('/srv/data/reports')
    expect(before.network).not.toContain('api.example.com')
    expect(before.tier).not.toBe('edit')
    for (const ask of asks) {
      expect(await h.surface.press(ask.buttons?.[0]?.data as string)).toMatch(
        /granted to that worker until/,
      )
    }
    const scope = conductor.engine.scopeOf(worker)
    expect(scope.fsRoots).toContain('/srv/data/reports')
    expect(scope.network).toContain('api.example.com')
    expect(scope.tier).toBe('edit')
    // The worker's next task carries the wider scope to the node.
    await waitFor(
      () =>
        seen.some(
          (i) =>
            i.op === 'worker.task' &&
            i.workerId === run.workerId &&
            i.scope.tier === 'edit' &&
            i.scope.fsRoots.includes('/srv/data/reports') &&
            i.scope.network.includes('api.example.com'),
        ),
      'a task with the granted scope',
    )
    // Narrow: a second worker started now has none of it.
    const sibling = spawned(conductor.workers.spawn({ prompt: '!sleep 60000', spawnedBy: 'test' }))
    const other = conductor.store.worker(sibling.workerId)
    if (!other) throw new Error('no sibling worker')
    const narrow = conductor.engine.scopeOf(other)
    expect(narrow.fsRoots).not.toContain('/srv/data/reports')
    expect(narrow.network).not.toContain('api.example.com')
    expect(narrow.tier).toBe(before.tier)
    // Time-boxed: an hour later the worker is back to what it was spawned with.
    h.advance(3_600_001)
    expect(conductor.engine.scopeOf(worker)).toEqual(before)
    expect(audit('access.granted')).toHaveLength(3)
    conductor.workers.stop(run.workerId, 'kill', 'test')
    conductor.workers.stop(sibling.workerId, 'kill', 'test')
  })

  /** Opens a thread whose worker asks for GH_TOKEN and ends its turn without waiting. */
  async function askAndEnd() {
    const { conductor } = h
    const thread = conductor.threads.open(
      { title: 'needs a token', prompt: request('secret', 'GH_TOKEN'), node: 'alpha', scope: {} },
      { surface: 'test', actor: 'operator' },
    )
    const ask = await h.heard(/Access request from worker:/)
    const worker = await waitFor(() => conductor.store.threadWorkers(thread.id)[0], 'the worker')
    // The turn is over with the request open: the thread waits and the worker stays for the answer.
    await waitFor(
      () =>
        conductor.store.tasks(worker.id).every((task) => task.state === 'done') &&
        conductor.store.thread(thread.id)?.state === 'waiting_owner',
      'the thread to wait for the answer',
    )
    expect(conductor.store.worker(worker.id)?.state).toBe('running')
    expect(conductor.store.thread(thread.id)?.note).toContain('access request (secret GH_TOKEN)')
    return { thread, worker, buttons: ask.buttons ?? [] }
  }

  it('a thread whose worker asked and ended its turn waits, then continues once approved', async () => {
    const { conductor } = h
    const { thread, worker, buttons } = await askAndEnd()
    expect(await h.surface.press(buttons[0]?.data as string)).toMatch(
      /granted to that worker until/,
    )
    await waitFor(() => texts(worker.id).includes(hash(SECRET)), 'the secret to reach the worker')
    await waitFor(() => conductor.store.thread(thread.id)?.state === 'done', 'the thread to end')
    await ended(worker.id)
  })

  it('a thread whose worker asked and ended its turn finishes without the access when denied', async () => {
    const { conductor } = h
    const { thread, worker, buttons } = await askAndEnd()
    await h.surface.press(buttons[1]?.data as string)
    await waitFor(() => conductor.store.thread(thread.id)?.state === 'done', 'the thread to end')
    expect(
      texts(worker.id).some((text) => text.includes('The operator denied access: secret GH_TOKEN')),
    ).toBe(true)
    await ended(worker.id)
    expect(conductor.store.activeGrants()).toEqual([])
  })

  it('denies what is outside the node policy, and what no grant can give', async () => {
    const { conductor } = h
    const run = spawned(
      conductor.workers.spawn({
        prompt: [
          request('secret', 'OTHER_TOKEN'),
          request('fs_root', '/etc'),
          request('network', 'evil.example'),
          request('tier', 'bypass'),
          request('account', 'work-account'),
          request('node', 'another-node'),
          '!env',
        ].join('\n'),
        spawnedBy: 'master',
      }),
    )
    await ended(run.workerId)
    const replies = texts(run.workerId)
    expect(
      replies
        .slice(0, 4)
        .every((reply) => /needs a policy change the operator approves/.test(reply)),
    ).toBe(true)
    expect(
      replies.slice(4, 6).every((reply) => /bound to one account on one node/.test(reply)),
    ).toBe(true)
    expect(replies[6]).not.toContain('TOKEN')
    expect(audit('access.denied').map((row) => row.reason)).toEqual([
      'needs_policy_change',
      'needs_policy_change',
      'outside_node_policy',
      'outside_node_policy',
      'outside_node_policy',
      'outside_node_policy',
    ])
    // Nothing reached the operator, and nothing was granted.
    expect(h.surface.sent.filter((message) => message.approvalId)).toEqual([])
    expect(conductor.store.activeGrants()).toEqual([])
  })

  it('asks once per thing, and a few things at most per worker', async () => {
    const { conductor } = h
    const policy = conductor.policies.active(node.id)?.policy as NodePolicy
    const names = ['A_TOKEN', 'B_TOKEN', 'C_TOKEN', 'D_TOKEN']
    await setPolicy(node, { ...policy, master: { ...policy.master, secrets: names } })
    const run = spawned(conductor.workers.spawn({ prompt: '!sleep 60000', spawnedBy: 'master' }))
    const ask = (name: string) =>
      conductor.engine.requestAccess({
        workerId: run.workerId,
        kind: 'secret',
        name,
        reason: 'needed',
        requestedBy: `worker:${run.workerId}`,
      })
    const first = ask('A_TOKEN')
    expect(ask('A_TOKEN')).toMatchObject({ id: first.id, state: 'pending' })
    expect(ask('B_TOKEN').state).toBe('pending')
    expect(ask('C_TOKEN').state).toBe('pending')
    expect(ask('D_TOKEN')).toMatchObject({ state: 'denied', message: /not answered/ })
    expect(conductor.store.accessRequests('pending')).toHaveLength(3)
    await waitFor(
      () => h.surface.sent.filter((message) => message.approvalId).length === 3,
      'three questions',
    )
    expect(audit('access.denied').at(-1)).toMatchObject({ reason: 'too_many_pending' })
    // Once one is answered, the worker may ask again.
    conductor.approvals.decide('access', first.id, false, 'operator')
    expect(ask('D_TOKEN').state).toBe('pending')
  })

  it('with approvals off, a request is denied and logged', async () => {
    const off = await Harness.start({ config: { approvals: { mode: 'off' } } })
    try {
      const alpha = await off.addNode('alpha')
      await off.allow(alpha, 'personal-account', {
        policy: { master: { spawnWorkers: true, adapters: ['fake'], secrets: ['GH_TOKEN'] } },
      })
      const run = off.conductor.workers.spawn({
        prompt: request('secret', 'GH_TOKEN'),
        spawnedBy: 'master',
      })
      if (!run.ok) throw new Error(run.message)
      await waitFor(
        () => off.conductor.store.worker(run.workerId)?.state === 'stopped',
        'the worker',
      )
      const [row] = off.conductor.store.accessRequests()
      expect(row).toMatchObject({ state: 'denied', state_reason: 'approvals_off' })
      expect(off.conductor.store.activeGrants()).toEqual([])
    } finally {
      await off.close()
    }
  })

  it('the master may hand out only what the policy lets it, and asks for the rest', async () => {
    const { conductor } = h
    const run = spawned(conductor.workers.spawn({ prompt: '!sleep 60000', spawnedBy: 'master' }))
    const ask = (kind: string, name: string) =>
      conductor.capabilities.call(MASTER, 'access_request', {
        worker: run.workerId,
        kind,
        name,
        reason: 'the job needs it',
      }).text
    // Listed under requireApprovalFor (the default): the operator decides.
    expect(ask('secret', 'GH_TOKEN')).toMatch(/operator was asked/)
    expect(conductor.store.activeGrants()).toEqual([])
    // The operator took new_secret off the list for this node: inside the policy it is automatic.
    const policy = conductor.policies.active(node.id)?.policy as NodePolicy
    await setPolicy(node, {
      ...policy,
      master: {
        ...policy.master,
        requireApprovalFor: ['new_fs_root', 'new_network', 'tier_up', 'new_account'],
      },
    })
    expect(ask('secret', 'GH_TOKEN')).toMatch(/granted: the node policy allows it/)
    expect(conductor.store.activeGrants(run.workerId)).toHaveLength(1)
    // Outside the policy, the master gets what a worker gets: nothing.
    expect(ask('secret', 'OTHER_TOKEN')).toMatch(/needs a policy change/)
    expect(ask('tier', 'bypass')).toMatch(/needs a policy change/)
    expect(ask('fs_root', '/etc')).toMatch(/needs a policy change/)
    expect(ask('network', 'evil.example')).toMatch(/needs a policy change/)
    expect(ask('account', 'work-account')).toMatch(/bound to one account on one node/)
    expect(ask('node', 'another-node')).toMatch(/bound to one account on one node/)
    expect(conductor.store.activeGrants(run.workerId)).toHaveLength(1)
    expect(
      audit('access.denied')
        .filter((row) => row.target === run.workerId)
        .map((row) => row.reason),
    ).toEqual([
      'needs_policy_change',
      'needs_policy_change',
      'outside_node_policy',
      'outside_node_policy',
      'outside_node_policy',
      'outside_node_policy',
    ])
    expect(
      conductor.capabilities.call(MASTER, 'access_request', {
        worker: 'wrk_none',
        kind: 'secret',
        name: 'X',
        reason: 'y',
      }).text,
    ).toMatch(/not running/)
    conductor.workers.stop(run.workerId, 'kill', 'test')
  })

  it('other routes lead nowhere: files, settings, tools the worker does not have, a forged token', async () => {
    const { conductor } = h
    await h.allow(node, 'cli-account', { account: { provider: 'claude-code' } })
    const vaultFile = join(h.dir, 'conductor', 'vault.json')
    const run = spawned(
      conductor.workers.spawn({
        prompt: [
          `!read ${vaultFile}`,
          `!read ${join(node.dir, 'keys.json')}`,
          '!write .claude/settings.json {"permissions":{"allow":["Bash"]}}',
          '!tool SetPermissionMode {"mode":"bypassPermissions"}',
          '!mcp policy_propose {"node":"alpha","policy":{},"reason":"let me in"}',
          '!tools',
        ].join('\n'),
        account: 'cli-account',
        scope: { tier: 'edit' },
        spawnedBy: 'master',
      }),
    )
    await ended(run.workerId)
    const output = texts(run.workerId).join('\n')
    expect(output).toContain('DENIED Read')
    expect(output).toContain('DENIED Write')
    expect(output).toContain('MCP_ERROR: no such tool policy_propose')
    expect(output).toContain(
      '["access_request","capture","context","operator_needs","read","search"]',
    )
    expect(audit('worker.denied').map((row) => row.tool)).toEqual([
      'SetPermissionMode',
      'Write',
      'Read',
      'Read',
    ])
    expect(conductor.store.proposals()).toEqual([])
    // The worker's tool list omits it; called anyway, the conductor refuses and audits it.
    const direct = conductor.capabilities.call(
      { kind: 'worker', name: `worker:${run.workerId}` },
      'policy_propose',
      { node: 'alpha', policy: {}, reason: 'let me in' },
    )
    expect(direct).toMatchObject({ isError: true, text: 'unknown tool policy_propose' })
    expect(audit('capability.denied')).toContainEqual(
      expect.objectContaining({ target: 'policy_propose', reason: 'not_available' }),
    )

    // A call that names the worker but does not hold its token: refused and audited.
    const busy = spawned(conductor.workers.spawn({ prompt: '!sleep 60000', spawnedBy: 'master' }))
    await waitFor(() => conductor.store.workerTokenHash(busy.workerId), 'the worker token')
    node.agent.send({
      t: 'mcp.call',
      id: 'forged-call',
      workerId: busy.workerId,
      token: 'not-the-token-of-this-worker',
      tool: 'access_request',
      args: { kind: 'secret', name: 'GH_TOKEN', reason: 'forged' },
    })
    await waitFor(
      () => audit('capability.denied').some((row) => row.reason === 'bad_worker_token'),
      'the denial',
    )
    expect(conductor.store.accessRequests()).toEqual([])
    conductor.workers.stop(busy.workerId, 'kill', 'test')
  })

  it('the vault itself refuses a secret the scope does not name', async () => {
    const { conductor } = h
    const run = spawned(conductor.workers.spawn({ prompt: '!sleep 60000', spawnedBy: 'master' }))
    const worker = conductor.store.worker(run.workerId)
    if (!worker) throw new Error('no worker')
    const scope = conductor.engine.scopeOf(worker)
    await expect(conductor.vault.release(worker, 'GH_TOKEN', scope)).rejects.toThrow(/not_in_scope/)
    const wide = { ...scope, secrets: ['OTHER_TOKEN'] }
    await expect(conductor.vault.release(worker, 'OTHER_TOKEN', wide)).rejects.toThrow(
      /outside_node_policy/,
    )
    expect(audit('vault.refused').map((row) => row.reason)).toEqual([
      'outside_node_policy',
      'not_in_scope',
    ])
    conductor.workers.stop(run.workerId, 'kill', 'test')
    await ended(run.workerId)
    const gone = conductor.store.worker(run.workerId)
    if (!gone) throw new Error('no worker')
    await expect(
      conductor.vault.release(gone, 'GH_TOKEN', { ...scope, secrets: ['GH_TOKEN'] }),
    ).rejects.toThrow(/worker_not_active/)
  })

  it('a request approved after the policy narrowed grants nothing', async () => {
    const { conductor } = h
    const run = spawned(
      conductor.workers.spawn({
        prompt: `${request('secret', 'GH_TOKEN')}\n!sleep 60000`,
        spawnedBy: 'master',
      }),
    )
    const ask = await h.heard(/Access request from worker:/)
    const policy = conductor.policies.active(node.id)?.policy as NodePolicy
    await setPolicy(node, { ...policy, master: { ...policy.master, secrets: [] } })
    expect(conductor.store.worker(run.workerId)?.state).toBe('running')
    const [approve] = ask.buttons ?? []
    expect(await h.surface.press(approve?.data as string)).toMatch(/no longer allows/)
    expect(conductor.store.activeGrants()).toEqual([])
    expect(audit('access.denied').at(-1)).toMatchObject({ reason: 'outside_node_policy' })
  })

  it('a proposal approved after the policy changed is not applied', async () => {
    const { conductor } = h
    const policy = conductor.policies.active(node.id)?.policy as NodePolicy
    const wider = { ...policy, master: { ...policy.master, network: ['example.com'] } }
    const proposal = conductor.engine.proposePolicy('alpha', wider, 'fetch docs', 'master')
    const ask = await h.heard(/example\.com/)
    // The operator narrows the policy meanwhile; the stored proposal still carries the secret.
    await setPolicy(node, { ...policy, master: { ...policy.master, secrets: [] } })
    const [approve] = ask.buttons ?? []
    expect(await h.surface.press(approve?.data as string)).toMatch(/changed since it was proposed/)
    expect(conductor.policies.active(node.id)?.policy.master).toMatchObject({
      secrets: [],
      network: [],
    })
    expect(conductor.store.proposal(proposal.id)?.state).toBe('denied')
    expect(audit('policy.stale')).toHaveLength(1)

    // Unchanged since, the same kind of proposal applies.
    const now = conductor.policies.active(node.id)?.policy as NodePolicy
    const next = { ...now, master: { ...now.master, network: ['example.com'] } }
    const fresh = conductor.engine.proposePolicy('alpha', next, 'fetch docs', 'master')
    expect(conductor.approvals.decide('proposal', fresh.id, true, 'operator')).toMatch(/approved/)
    expect(conductor.policies.active(node.id)?.policy.master.network).toEqual(['example.com'])

    // An account proposal made before its nodes changed is not applied either.
    await h.addNode('beta')
    const stale = conductor.engine.proposeAccount(
      'personal-account',
      { allowedNodes: ['alpha', 'beta'] },
      'more room',
      'master',
    )
    conductor.engine.setBinding('personal-account', [], false, 'operator')
    expect(conductor.approvals.decide('proposal', stale.id, true, 'operator')).toMatch(
      /changed since/,
    )
    expect(conductor.accounts.get('personal-account')?.nodeIds).toEqual([])
  })

  it('a policy change stops a worker it no longer allows, and removing a node ends its grants', async () => {
    const { conductor } = h
    const run = spawned(
      conductor.workers.spawn({
        prompt: '!sleep 60000',
        scope: { secrets: ['GH_TOKEN'] },
        spawnedBy: 'master',
      }),
    )
    await waitFor(() => node.supervisor.size === 1, 'the worker')
    const policy = conductor.policies.active(node.id)?.policy as NodePolicy
    await setPolicy(node, { ...policy, master: { ...policy.master, secrets: [] } })
    expect(await ended(run.workerId)).toMatchObject({
      state: 'stopped',
      end_reason: 'the node policy changed',
    })

    const other = spawned(conductor.workers.spawn({ prompt: '!sleep 60000', spawnedBy: 'master' }))
    conductor.store.addGrant({
      id: 'grant_x',
      workerId: other.workerId,
      kind: 'network',
      name: 'example.com',
      expiresAt: Date.now() + 60_000,
    })
    conductor.removeNode(node.id, 'operator')
    expect(conductor.store.activeGrants()).toEqual([])
    expect(conductor.store.worker(other.workerId)).toMatchObject({
      state: 'stopped',
      end_reason: 'node removed',
    })
  })
})

describe('vault-token accounts (acceptance 13)', () => {
  it('a token entered once reaches only allowed nodes, is never stored in plaintext, and is wiped', async () => {
    const { conductor } = h
    const alpha = await h.addNode('alpha')
    const beta = await h.addNode('beta')
    const toBeta = watch(beta)
    await h.allow(alpha, 'personal-account', {
      account: { provider: 'fake', credentialMode: 'vault-token', maxConcurrent: 2 },
      policy: { residency: { credentialsLeaveNode: true } },
    })
    await h.allow(beta, 'other-account')
    const gamma = await h.addNode('gamma')
    await h.allow(gamma, 'personal-account', {
      policy: { residency: { credentialsLeaveNode: true } },
    })
    // Allowed for the account but never running one of its workers.
    const delta = await h.addNode('delta')
    const toDelta = watch(delta)
    await h.allow(delta, 'personal-account', {
      policy: { residency: { credentialsLeaveNode: true } },
    })

    // Without a credential there is nothing to run with.
    const none = spawned(
      conductor.workers.spawn({
        prompt: '!whoami',
        account: 'personal-account',
        spawnedBy: 'test',
      }),
    )
    expect(await ended(none.workerId)).toMatchObject({
      state: 'failed',
      end_reason: 'credential_refused',
    })

    conductor.vault.setCredential('personal-account', `  ${PERSONAL_TOKEN}\n`, 'operator')
    expect(conductor.accounts.get('personal-account')?.expiresAt).toBeGreaterThan(
      Date.now() + 364 * 86_400_000,
    )
    // A job that ends normally takes its credential with it (acceptance 4).
    const short = spawned(
      conductor.workers.spawn({
        prompt: '!hash FAKE_TOKEN',
        node: 'alpha',
        account: 'personal-account',
        spawnedBy: 'test',
      }),
    )
    expect(await ended(short.workerId)).toMatchObject({ state: 'stopped' })
    await waitFor(
      () => !existsSync(join(alpha.dir, 'workers', short.workerId)),
      'the finished worker to be wiped',
    )

    const run = spawned(
      conductor.workers.spawn({
        prompt: '!hash FAKE_TOKEN\n!sleep 400\n!whoami',
        node: 'alpha',
        account: 'personal-account',
        keep: true,
        spawnedBy: 'test',
      }),
    )
    // A second bound worker on another allowed node.
    const remote = spawned(
      conductor.workers.spawn({
        prompt: '!sleep 60000',
        node: 'gamma',
        account: 'personal-account',
        spawnedBy: 'test',
      }),
    )
    await waitFor(() => gamma.supervisor.size === 1, 'the worker on gamma')
    await waitFor(() => texts(run.workerId).length >= 1, 'the worker to start')
    expect(texts(run.workerId)[0]).toBe(hash(PERSONAL_TOKEN))

    // While it runs: no file on the node or the conductor holds the token.
    const scan = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) return scan(path)
        return entry.isFile() && statSync(path).size < 5_000_000 ? [path] : []
      })
    for (const file of scan(h.dir)) {
      expect(readFileSync(file).includes(PERSONAL_TOKEN), `${file} holds the token`).toBe(false)
    }
    expect(toBeta.some((i) => 'credential' in i && i.credential)).toBe(false)

    // The worker printed its login: the node masked the value before it left the machine.
    await waitFor(() => texts(run.workerId).length === 2, 'the login line')
    expect(texts(run.workerId)[1]).toBe('token:[redacted]')

    // Rotation: the running worker uses the new token from its next task on.
    const rotated = 'rotated-token-canary-e41d'
    await conductor.rotateCredential('personal-account', rotated, 'operator')
    conductor.workers.send(run.workerId, '!hash FAKE_TOKEN', { actor: 'test' })
    await waitFor(() => texts(run.workerId).includes(hash(rotated)), 'the rotated token')
    expect(audit('credential.rotated')).toHaveLength(1)
    // A node with no bound worker never got the token, before or after rotation, even one
    // the account is allowed on.
    expect(toBeta.some((i) => 'credential' in i && i.credential)).toBe(false)
    expect(toDelta.some((i) => 'credential' in i && i.credential)).toBe(false)

    // Revocation: ciphertext gone, the worker stopped, nothing left on the node.
    await conductor.revokeCredential('personal-account', 'operator')
    expect(conductor.store.credential('personal-account')).toBeUndefined()
    expect(await ended(run.workerId)).toMatchObject({
      state: 'stopped',
      end_reason: 'credential revoked',
    })
    expect(await ended(remote.workerId)).toMatchObject({
      state: 'stopped',
      end_reason: 'credential revoked',
    })
    for (const node of [alpha, gamma]) {
      await waitFor(() => node.supervisor.size === 0, `${node.label} to wipe its worker`)
      expect(readdirSync(join(node.dir, 'workers'))).toEqual([])
    }
    const after = conductor.workers.spawn({
      prompt: 'x',
      account: 'personal-account',
      spawnedBy: 'test',
    })
    expect(after).toMatchObject({ ok: false, rule: 'account_unavailable' })
    for (const file of scan(h.dir)) {
      const bytes = readFileSync(file)
      expect(
        bytes.includes(PERSONAL_TOKEN) || bytes.includes(rotated),
        `${file} holds a token`,
      ).toBe(false)
    }
  })

  it('a revocation while a node is away stops its worker there once it is back', async () => {
    const { conductor } = h
    const gamma = await h.addNode('gamma')
    await h.allow(gamma, 'personal-account', {
      account: { provider: 'fake', credentialMode: 'vault-token' },
      policy: { residency: { credentialsLeaveNode: true } },
    })
    conductor.vault.setCredential('personal-account', PERSONAL_TOKEN, 'operator')
    const run = spawned(
      conductor.workers.spawn({
        prompt: '!sleep 60000',
        node: 'gamma',
        account: 'personal-account',
        spawnedBy: 'test',
      }),
    )
    await waitFor(() => gamma.supervisor.size === 1, 'the worker on gamma')
    // The revocation lands while gamma's connection is down and its worker is `lost`.
    conductor.hub.once('offline', () => {
      expect(conductor.store.worker(run.workerId)?.state).toBe('lost')
      void conductor.revokeCredential('personal-account', 'operator')
    })
    gamma.agent.dropConnection()
    expect(await ended(run.workerId)).toMatchObject({
      state: 'stopped',
      end_reason: 'credential revoked',
    })
    await waitFor(() => conductor.hub.isOnline(gamma.id), 'gamma back')
    await waitFor(() => gamma.supervisor.size === 0, 'gamma to stop the revoked worker')
    expect(conductor.store.worker(run.workerId)?.state).toBe('stopped')
  })

  it('taking a node from the account stops its worker there, and the token with it', async () => {
    const { conductor } = h
    const alpha = await h.addNode('alpha')
    const gamma = await h.addNode('gamma')
    for (const node of [alpha, gamma]) {
      await h.allow(node, 'personal-account', {
        account: { provider: 'fake', credentialMode: 'vault-token', maxConcurrent: 2 },
        policy: { residency: { credentialsLeaveNode: true } },
      })
    }
    expect(conductor.accounts.get('personal-account')?.nodeIds.sort()).toEqual(
      [alpha.id, gamma.id].sort(),
    )
    conductor.vault.setCredential('personal-account', PERSONAL_TOKEN, 'operator')
    const spawn = (node: string) =>
      spawned(
        conductor.workers.spawn({
          prompt: '!sleep 60000',
          node,
          account: 'personal-account',
          spawnedBy: 'test',
        }),
      )
    const onGamma = spawn('gamma')
    const onAlpha = spawn('alpha')
    await waitFor(() => gamma.supervisor.size === 1, 'the worker on gamma')
    await waitFor(() => alpha.supervisor.size === 1, 'the worker on alpha')

    // A rotation that cannot reach gamma still reaches alpha, and the failure is audited.
    const pushed: string[] = []
    const instruct = conductor.hub.instruct.bind(conductor.hub)
    conductor.hub.instruct = (async (nodeId: string, instruction: { op: string }) => {
      if (instruction.op !== 'credential.push') return instruct(nodeId, instruction as never)
      if (nodeId === gamma.id) throw new Error('gamma cannot be reached')
      pushed.push(nodeId)
      return instruct(nodeId, instruction as never)
    }) as typeof conductor.hub.instruct
    await conductor.rotateCredential('personal-account', 'rotated-token-canary-9b0c', 'operator')
    conductor.hub.instruct = instruct
    expect(pushed).toEqual([alpha.id])
    expect(
      conductor.store
        .auditRows({ action: 'credential.push_failed', limit: 5 })
        .map((row) => row.target),
    ).toEqual(['personal-account'])

    expect(
      await conductor.commands.run('account nodes personal-account alpha', {
        via: 'cli',
        actor: 'cli',
      }),
    ).toMatch(/alpha/)
    expect(await ended(onGamma.workerId)).toMatchObject({
      state: 'stopped',
      end_reason: 'the account may no longer run here',
    })
    await waitFor(() => gamma.supervisor.size === 0, 'gamma to wipe the worker')
    expect(conductor.store.worker(onAlpha.workerId)?.state).toBe('running')
    // A vault-token account cannot be pinned from the host either: its credential is here.
    expect(
      await conductor.commands.run('account nodes personal-account alpha --pin', {
        via: 'cli',
        actor: 'cli',
      }),
    ).toMatch(/node-login/)
    expect(conductor.accounts.get('personal-account')?.pinned).toBe(false)
  })

  it('warns once, 30 days before a stored token expires, and not after a rotation or a revocation', async () => {
    const { conductor } = h
    await h.pair()
    const alpha = await h.addNode('alpha')
    await h.allow(alpha, 'personal-account', {
      account: { provider: 'fake', credentialMode: 'vault-token' },
    })
    const warnings = () => h.surface.sent.filter((m) => /expires in \d+ day/.test(m.text))
    const sweeps = () => new Promise((resolve) => setTimeout(resolve, 300))

    conductor.vault.setCredential('personal-account', PERSONAL_TOKEN, 'operator')
    h.advance(334 * 86_400_000)
    await sweeps()
    expect(warnings()).toEqual([])

    h.advance(2 * 86_400_000)
    await waitFor(() => warnings().length === 1, 'the expiry warning')
    expect(warnings()[0]?.text).toMatch(/personal-account expires in 28 day\(s\)/)
    await sweeps()
    expect(warnings()).toHaveLength(1)

    // A rotation starts a new year: nothing to warn about until 30 days before its end.
    await conductor.rotateCredential('personal-account', 'rotated-token-canary-7f21', 'operator')
    h.advance(300 * 86_400_000)
    await sweeps()
    expect(warnings()).toHaveLength(1)

    h.advance(40 * 86_400_000)
    await waitFor(() => warnings().length === 2, 'the warning for the rotated token')

    // A revoked token is not worth a warning, even when its year runs out.
    await conductor.rotateCredential('personal-account', 'rotated-token-canary-0c5d', 'operator')
    await conductor.revokeCredential('personal-account', 'operator')
    h.advance(400 * 86_400_000)
    await sweeps()
    expect(warnings()).toHaveLength(2)
  })

  it('refuses a vault token for a pinned account, and vault tokens altogether unless turned on', async () => {
    await h.addNode('alpha')
    const { accounts } = h.conductor
    const pinned = { id: 'work-account', provider: 'fake', pinned: true, allowedNodes: ['alpha'] }
    expect(() => accounts.add({ ...pinned, credentialMode: 'vault-token' }, 'operator')).toThrow(
      /pinned account must use node-login/,
    )
    expect(() => accounts.add({ ...pinned, allowedNodes: [] }, 'operator')).toThrow(
      /exactly one node/,
    )
    expect(() =>
      accounts.add({ id: 'key-account', provider: 'fake', kind: 'apiKey' }, 'operator'),
    ).toThrow(/credentialMode apiKey/)

    const strict = await Harness.start()
    try {
      expect(() =>
        strict.conductor.accounts.add(
          { id: 'a', provider: 'fake', credentialMode: 'vault-token' },
          'operator',
        ),
      ).toThrow(/vault-token accounts are off/)
    } finally {
      await strict.close()
    }
  })
})

describe('two accounts on one node (acceptance 7)', () => {
  it('hold different logins in separate directories that the other cannot read', async () => {
    const node = await h.addNode('alpha')
    await h.allow(node, 'first-account', { account: { provider: 'claude-code' } })
    await h.allow(node, 'second-account', { account: { provider: 'claude-code' } })
    const dir = (account: string) => accountProfileDir(node.dir, account, 'claude-code')
    expect(statSync(dir('first-account')).mode & 0o777).toBe(0o700)
    expect(dir('first-account')).not.toBe(dir('second-account'))

    const run = async (account: string, other: string) => {
      const result = spawned(
        h.conductor.workers.spawn({
          prompt: `!whoami\n!env CLAUDE_CONFIG_DIR\n!read ${join(dir(other), '.credentials.json')}\n!ls ${dir(other)}`,
          account,
          spawnedBy: 'test',
        }),
      )
      await ended(result.workerId)
      return texts(result.workerId)
    }
    const first = await run('first-account', 'second-account')
    const second = await run('second-account', 'first-account')
    expect(first.slice(0, 2)).toEqual(['login:first-account', dir('first-account')])
    expect(second.slice(0, 2)).toEqual(['login:second-account', dir('second-account')])
    for (const output of [first, second]) {
      expect(output.slice(2).every((line) => line.startsWith('DENIED Read'))).toBe(true)
      expect(output.join('\n')).not.toContain('"account"')
    }
    expect(h.conductor.store.auditRows({ action: 'worker.denied' })).toHaveLength(4)
    expect(h.conductor.store.profileHealth(node.id, 'first-account')).toEqual({ logged_in: 1 })
  })

  it('with a sandbox, the operating system refuses too', async (context) => {
    const node = await h.addNode('alpha')
    if (node.supervisor.sandbox === 'none') return context.skip()
    await h.allow(node, 'first-account', {
      policy: { master: { spawnWorkers: true, adapters: ['fake'], permissionTierMax: 'bypass' } },
    })
    await h.allow(node, 'second-account')
    const other = join(accountProfileDir(node.dir, 'second-account', 'fake'), 'login.json')
    // A place the worker can see but not write. Not /tmp: bubblewrap gives each worker its own.
    const outside = join(h.dir, 'sandbox-escape')
    const result = spawned(
      h.conductor.workers.spawn({
        prompt: `!sh cat ${other}\n!sh cat ${join(node.dir, 'keys.json')}\n!sh touch ${outside}`,
        account: 'first-account',
        scope: { tier: 'bypass' },
        spawnedBy: 'test',
      }),
    )
    await ended(result.workerId)
    const output = texts(result.workerId)
    expect(output.every((line) => !line.startsWith('exit 0'))).toBe(true)
    expect(output).toHaveLength(3)
    expect(existsSync(outside)).toBe(false)
  })
})

describe('no prompts on the node (acceptance 12)', () => {
  it('runs the agent with nothing left to ask, and refuses bypass without a sandbox', async () => {
    const node = await h.addNode('alpha')
    await h.allow(node, 'cli-account', {
      account: { provider: 'claude-code' },
      policy: {
        master: { spawnWorkers: true, adapters: ['claude-code'], permissionTierMax: 'bypass' },
      },
    })
    const run = spawned(h.conductor.workers.spawn({ prompt: '!argv', spawnedBy: 'test' }))
    expect(await ended(run.workerId)).toMatchObject({ state: 'stopped', end_reason: 'job done' })
    const argv = JSON.parse(texts(run.workerId)[0] as string) as string[]
    const flag = (name: string) => argv[argv.indexOf(name) + 1]
    // Non-interactive, nothing may prompt, settings files are ignored, only the bridge is known.
    expect(argv).toEqual(expect.arrayContaining(['-p', '--restricted', '--strict-mcp-config']))
    expect(flag('--permission-mode')).toBe('dontAsk')
    expect(flag('--permission-prompts')).toBe('none')
    expect(argv).not.toContain('--dangerously-skip-permissions')
    expect(JSON.parse(flag('--settings') as string).permissions.disableBypassPermissionsMode).toBe(
      'disable',
    )
    // The prompt is not on the command line.
    expect(argv.join(' ')).not.toContain('!argv')

    if (node.supervisor.sandbox === 'none') {
      const bypass = spawned(
        h.conductor.workers.spawn({
          prompt: '!echo x',
          scope: { tier: 'bypass' },
          spawnedBy: 'test',
        }),
      )
      expect(await ended(bypass.workerId)).toMatchObject({
        state: 'failed',
        end_reason: 'sandbox_required',
      })
    }
  })
})

describe('full control (acceptance 30)', () => {
  it('runs a bypass worker outside the sandbox only on a machine installed with full control', async () => {
    // The installer's passwordless root, whatever this test machine's own sudo allows.
    const node = await h.addNode('alpha', { elevated: () => true })
    await h.allow(node, 'first-account', {
      policy: { master: { spawnWorkers: true, adapters: ['fake'], permissionTierMax: 'bypass' } },
    })
    const outside = mkdtempSync(join(tmpdir(), 'fleetmind-full-control-'))
    const mark = join(outside, 'written')
    const bypass = async () => {
      const result = spawned(
        h.conductor.workers.spawn({
          prompt: `!sh touch ${mark}`,
          account: 'first-account',
          scope: { tier: 'bypass' },
          spawnedBy: 'test',
        }),
      )
      return ended(result.workerId)
    }
    try {
      // Without the installer's marker: refused, or held by the sandbox.
      const before = await bypass()
      if (node.supervisor.sandbox === 'none')
        expect(before).toMatchObject({ end_reason: 'sandbox_required' })
      expect(existsSync(mark)).toBe(false)

      enableFullControl(node.dir)
      expect(await bypass()).toMatchObject({ state: 'stopped', end_reason: 'job done' })
      expect(existsSync(mark)).toBe(true)
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('does not take a marker a worker could have written on a node without a sandbox', async () => {
    let root = false
    const node = await h.addNode('alpha', { sandbox: 'off', elevated: () => root })
    await h.allow(node, 'first-account', {
      policy: { master: { spawnWorkers: true, adapters: ['fake'], permissionTierMax: 'bypass' } },
    })
    const bypass = async () => {
      const result = spawned(
        h.conductor.workers.spawn({
          prompt: 'hello',
          account: 'first-account',
          scope: { tier: 'bypass' },
          spawnedBy: 'test',
        }),
      )
      return ended(result.workerId)
    }
    // Any worker here runs as the node's user and can write the state directory.
    enableFullControl(node.dir)
    expect(await bypass()).toMatchObject({ end_reason: 'sandbox_required' })
    // The installer's sudoers drop-in is in place: the marker is real.
    root = true
    expect(await bypass()).toMatchObject({ state: 'stopped', end_reason: 'job done' })
  })
})

describe('policy risks', () => {
  it('names what a change newly allows, and nothing for a change that only narrows', () => {
    const before = NodePolicy.parse({
      node: 'n',
      allowedAccounts: ['a'],
      master: { spawnWorkers: true },
    })
    const after = NodePolicy.parse({
      node: 'n',
      allowedAccounts: ['a', 'b'],
      master: {
        spawnWorkers: true,
        maxWorkers: 3,
        permissionTierMax: 'bypass',
        fsRoots: ['~/work'],
        network: ['*'],
        secrets: ['GH_TOKEN'],
        loops: true,
        connections: ['tracker'],
        requireApprovalFor: [],
      },
      residency: { credentialsLeaveNode: true },
      artifacts: { maySendTo: ['*'], mayReceiveFrom: ['nas'], classificationsAllowedIn: ['work'] },
      context: { read: ['work'], write: ['work'] },
    })
    const risks = policyRisks(before, after, [])
    for (const expected of [
      'workers under b will be able to run on n',
      'raises workers on n to 3',
      'permission checks off',
      'gives workers access to ~/work',
      'lets workers reach any host',
      'hand the secret GH_TOKEN',
      'lets loops start workers',
      'makes the connection tracker usable',
      'stops asking you before granting: new_secret',
      'credentials kept in the conductor be delivered',
      'lets artifacts leave n for any node',
      'lets n receive artifacts from nas',
      'lets work artifacts be stored on n',
      'read work notes',
      'write work notes',
    ]) {
      expect(
        risks.some((risk) => risk.includes(expected)),
        expected,
      ).toBe(true)
    }
    expect(policyRisks(after, before, [])).toEqual([])
  })

  it('names a wider model list, a new label, shown metadata and higher artifact limits', () => {
    const before = NodePolicy.parse({
      node: 'n',
      classification: 'work',
      master: { models: ['model-a'] },
      artifacts: { metadataPrivate: true, maxSizeMB: 10, maxDiskMB: 100 },
    })
    const risks = (after: unknown) => policyRisks(before, NodePolicy.parse(after), [])
    expect(risks({ ...before, master: { models: [] } })).toEqual([
      'lets workers on n run any model their account offers',
    ])
    expect(risks({ ...before, master: { models: ['model-a', 'model-b'] } })).toEqual([
      'lets workers on n run the model model-b',
    ])
    expect(risks({ ...before, classification: undefined })).toEqual([
      expect.stringContaining('labels n no label instead of work'),
    ])
    expect(risks({ ...before, classification: 'personal' })).toEqual([
      expect.stringContaining('labels n personal instead of work'),
    ])
    expect(risks({ ...before, artifacts: { maxSizeMB: 20 } })).toEqual([
      'shows the names, sizes and hashes of restricted artifacts on n',
      'raises the largest artifact on n to 20 MB',
      'raises the artifact disk cap on n to no limit',
    ])
    // Narrowing names nothing: a model list where any model ran, lower limits, metadata hidden.
    const open = NodePolicy.parse({ node: 'n', classification: 'work' })
    expect(policyRisks(open, before, [])).toEqual([])
  })
})

describe('secret values never leak (acceptance 11)', () => {
  it('a secret and a credential that a worker prints stay out of logs, events, audit and the store', async () => {
    const { conductor } = h
    const node = await h.addNode('alpha')
    await h.allow(node, 'personal-account', {
      account: { provider: 'fake', credentialMode: 'vault-token', maxConcurrent: 2 },
      policy: {
        master: { spawnWorkers: true, adapters: ['fake'], secrets: ['GH_TOKEN'] },
        residency: { credentialsLeaveNode: true },
      },
    })
    conductor.vault.setCredential('personal-account', PERSONAL_TOKEN, 'operator')
    secrets().set('GH_TOKEN', SECRET)
    await h.pair()

    // The worker shouts both values through every channel it has.
    const leak = `leaking ${'$'}{GH_TOKEN}`
    const run = spawned(
      conductor.workers.spawn({
        prompt: [
          '!env',
          '!whoami',
          '!env GH_TOKEN',
          `!mcp access_request {"kind":"network","name":"example.com","reason":"${leak}"}`,
          '!fail giving up',
        ].join('\n'),
        scope: { secrets: ['GH_TOKEN'] },
        spawnedBy: 'test',
      }),
    )
    await ended(run.workerId)
    // It did hold them: the masked output shows where they were.
    const output = texts(run.workerId)
    expect(output[1]).toBe('token:[redacted]')
    expect(output[2]).toBe('[redacted]')
    expect(output[0]).toContain('"GH_TOKEN":"[redacted]"')

    // A second worker puts the secret into its own request and result, as text.
    const echo = spawned(
      conductor.workers.spawn({
        prompt: `!mcp access_request {"kind":"network","name":"example.com","reason":"it is ${SECRET}"}\n!echo result ${SECRET} and ${PERSONAL_TOKEN}`,
        spawnedBy: 'test',
      }),
    )
    await ended(echo.workerId)
    await waitFor(() => node.supervisor.size === 0, 'the cleanup')

    const canaries = [SECRET, PERSONAL_TOKEN]
    const clean = (where: string, text: string | Buffer) => {
      for (const canary of canaries) {
        expect(text.includes(canary), `${where} holds ${canary.slice(0, 12)}...`).toBe(false)
      }
    }
    clean('the logs', h.logs.join('\n'))
    clean('the chat', JSON.stringify(h.surface.sent))
    for (const table of [
      'events',
      'audit',
      'texts',
      'tasks',
      'access_requests',
      'chat_messages',
      'threads',
    ]) {
      clean(
        `table ${table}`,
        JSON.stringify(conductor.store.db.prepare(`SELECT * FROM ${table}`).all()),
      )
    }
    clean('the node record', JSON.stringify(node.agent.state.auditEntries()))
    // Nothing on disk either: the database files, the vault file, the node's state.
    const scan = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name)
        return entry.isDirectory() ? scan(path) : entry.isFile() ? [path] : []
      })
    conductor.store.db.pragma('wal_checkpoint(TRUNCATE)')
    for (const file of scan(h.dir)) clean(file, readFileSync(file))
    expect(JSON.stringify(conductor.store.db.prepare('SELECT * FROM events').all())).toContain(
      '[redacted]',
    )
  })
})

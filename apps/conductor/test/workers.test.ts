import { type ChildProcess, execFile, spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { accountProfileDir, enrol, memoryLimit, NodeState } from '@fleetmind/node'
import { NodePolicy, Scope } from '@fleetmind/protocol'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SpawnResult } from '../src/workers.js'
import {
  Harness,
  listeningSockets,
  NODE_BUNDLE,
  STUB_CLAUDE,
  sleep,
  type TestNode,
  waitFor,
} from './harness.js'

let h: Harness
const children: ChildProcess[] = []
beforeEach(async () => {
  h = await Harness.start()
})
afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGKILL')
  await h.close()
})

const audit = (action: string): Record<string, unknown>[] =>
  h.conductor.store.auditRows({ action, limit: 50 }).map((row) => ({
    target: row.target,
    ...(JSON.parse(row.detail_json) as Record<string, unknown>),
  }))

function spawned(result: SpawnResult): Extract<SpawnResult, { ok: true }> {
  if (!result.ok) throw new Error(`spawn refused: ${result.rule}: ${result.message}`)
  return result
}

const worker = (id: string) => h.conductor.store.worker(id)
const texts = (workerId: string) =>
  h.conductor.store
    .events(workerId)
    .filter((event) => event.type === 'text')
    .map((event) => (JSON.parse(event.payload_json) as { text: string }).text)
const ended = (id: string) =>
  waitFor(() => {
    const row = worker(id)
    return row && row.state !== 'starting' && row.state !== 'running' ? row : undefined
  }, `worker ${id} to end`)

describe('worker lifecycle (acceptance 4)', () => {
  let node: TestNode
  beforeEach(async () => {
    node = await h.addNode('alpha')
    await h.allow(node, 'personal-account')
  })

  it('runs a job on a fresh node and leaves nothing behind', async () => {
    const run = spawned(
      h.conductor.workers.spawn({ prompt: '!echo hello from the worker\n!cwd', spawnedBy: 'test' }),
    )
    expect(run).toMatchObject({ node: 'alpha', account: 'personal-account' })
    const row = await ended(run.workerId)

    expect(row).toMatchObject({ state: 'stopped', end_reason: 'job done', spawned_by: 'test' })
    const [task] = h.conductor.store.tasks(run.workerId)
    expect(task).toMatchObject({ state: 'done' })
    expect(texts(run.workerId)[0]).toBe('hello from the worker')
    // The working directory was private to the worker, and it is gone, with the process.
    const workdir = texts(run.workerId)[1] as string
    expect(workdir).toBe(join(node.dir, 'workers', run.workerId, 'work'))
    await waitFor(() => !existsSync(join(node.dir, 'workers', run.workerId)), 'the cleanup')
    expect(node.supervisor.size).toBe(0)
    expect(audit('worker.spawned')[0]).toMatchObject({ target: run.workerId, node: 'alpha' })
    expect(audit('worker.ended')[0]).toMatchObject({ target: run.workerId, state: 'stopped' })
  })

  it('gives the worker a scrubbed environment and its own home', async () => {
    process.env.FLEETMIND_TEST_CANARY = 'parent-environment-canary'
    try {
      const run = spawned(
        h.conductor.workers.spawn({
          prompt: '!env',
          scope: { env: { PROJECT: 'demo', NODE_ENV: 'production' } },
          spawnedBy: 'test',
        }),
      )
      await ended(run.workerId)
      const env = JSON.parse(texts(run.workerId)[0] as string) as Record<string, string>
      // The shell that starts the agent adds its own bookkeeping variables, and macOS adds its
      // text encoding to every process; nothing else may.
      const shell = ['PWD', 'OLDPWD', 'SHLVL', '_', '__CF_USER_TEXT_ENCODING']
      expect(
        Object.keys(env)
          .filter((name) => !shell.includes(name))
          .sort(),
      ).toEqual(
        [
          'FLEETMIND_OUT',
          'HOME',
          'LANG',
          'LOGNAME',
          'NODE_ENV',
          'PATH',
          'PROJECT',
          'SHELL',
          'TERM',
          'TMPDIR',
          'USER',
        ].sort(),
      )
      expect(env.HOME).toBe(join(node.dir, 'workers', run.workerId, 'home'))
      expect(JSON.stringify(env)).not.toContain('parent-environment-canary')
    } finally {
      delete process.env.FLEETMIND_TEST_CANARY
    }
  })

  // GIT_CONFIG_* turns an allowed `git status` into any command; the others change which TLS
  // certificates the CLI trusts or which SSH agent the worker reaches (decision 417).
  it.each([
    'LD_PRELOAD',
    'GIT_CONFIG_KEY_0',
    'git_ssh_command',
    'NODE_TLS_REJECT_UNAUTHORIZED',
    'SSL_CERT_FILE',
    'SSH_AUTH_SOCK',
  ])('refuses a scope that tries to set the reserved variable %s', async (name) => {
    const run = spawned(
      h.conductor.workers.spawn({
        prompt: '!echo never runs',
        scope: { env: { [name]: '/tmp/evil' } },
        spawnedBy: 'test',
      }),
    )
    expect(await ended(run.workerId)).toMatchObject({ state: 'failed', end_reason: 'env_reserved' })
    expect(audit('instruction.refused')[0]).toMatchObject({ code: 'env_reserved' })
    expect(texts(run.workerId)).toEqual([])
    // The node had started it for the task it refused: it is not left there idle.
    await waitFor(() => node.supervisor.size === 0, 'the node to drop the worker')
  })

  it('stops a worker the node still runs after the conductor failed it', async () => {
    const run = spawned(
      h.conductor.workers.spawn({
        prompt: '!echo one\n!sleep 300\n!echo two\n!sleep 60000',
        spawnedBy: 'test',
      }),
    )
    await waitFor(() => texts(run.workerId).includes('one'), 'the job to be under way')
    // As after a start whose answer timed out: the conductor failed it, the node runs it.
    h.conductor.store.setWorkerState(run.workerId, 'failed', 'timeout')
    await waitFor(() => node.supervisor.size === 0, 'the node to be told to stop it')
    expect(texts(run.workerId)).toContain('two')
  })

  it('ends a worker at its time to live, wherever it is', async () => {
    // A helper the agent started, in its process group: it must go with the worker. Its pid
    // file is in the worker's own directory, the one place a sandboxed worker may write, and the
    // helper is found by that path: under bubblewrap the pid it writes is in another namespace.
    const run = spawned(
      h.conductor.workers.spawn({
        prompt: '!background helper.pid\n!sleep 60000',
        ttlSeconds: 2,
        spawnedBy: 'test',
      }),
    )
    const pidFile = join(node.dir, 'workers', run.workerId, 'work', 'helper.pid')
    const alive = () => spawnSync('pgrep', ['-f', `setInterval.* ${pidFile}$`]).status === 0
    await waitFor(() => alive(), 'the helper')
    expect(alive()).toBe(true)
    const row = await ended(run.workerId)
    expect(row).toMatchObject({ state: 'expired', end_reason: 'time to live reached' })
    expect(h.conductor.store.tasks(run.workerId)[0]).toMatchObject({ state: 'failed' })
    await waitFor(() => !existsSync(join(node.dir, 'workers', run.workerId)), 'the cleanup')
    expect(node.supervisor.size).toBe(0)
    await waitFor(() => !alive(), 'no process of the worker left')
  })

  it('keeps a worker for follow-up tasks when asked, with its session', async () => {
    const run = spawned(
      h.conductor.workers.spawn({ prompt: '!echo first', keep: true, spawnedBy: 'test' }),
    )
    await waitFor(() => h.conductor.store.task(run.taskId)?.state === 'done', 'the first task')
    expect(worker(run.workerId)).toMatchObject({ state: 'running' })

    const next = h.conductor.workers.send(run.workerId, '!history', { actor: 'test' })
    expect(next.ok).toBe(true)
    await waitFor(() => texts(run.workerId).length === 2, 'the second task')
    expect(texts(run.workerId)[1]).toBe(JSON.stringify(['!echo first']))

    expect(h.conductor.workers.stop(run.workerId, 'graceful', 'test')).toBe(true)
    expect(worker(run.workerId)).toMatchObject({ state: 'stopped' })
    await waitFor(() => node.supervisor.size === 0, 'the node to clean up')
    expect(h.conductor.workers.stop(run.workerId, 'kill', 'test')).toBe(false)
    expect(h.conductor.workers.send(run.workerId, '!echo late', { actor: 'test' })).toMatchObject({
      ok: false,
      rule: 'not_running',
    })
  })

  it('reports a crash as a failed task and still cleans up', async () => {
    const run = spawned(h.conductor.workers.spawn({ prompt: '!crash', spawnedBy: 'test' }))
    await ended(run.workerId)
    expect(h.conductor.store.tasks(run.workerId)[0]).toMatchObject({ state: 'failed' })
    const types = h.conductor.store.events(run.workerId).map((event) => event.type)
    expect(types).toEqual(['error', 'done', 'ended'])
    await waitFor(() => node.supervisor.size === 0, 'the cleanup')
  })

  it('pauses an account that hits its usage limit until the reset', async () => {
    const resetAt = Date.now() + 3_600_000
    const run = spawned(
      h.conductor.workers.spawn({ prompt: `!limit ${resetAt}`, spawnedBy: 'test' }),
    )
    await ended(run.workerId)
    expect(h.conductor.accounts.get('personal-account')).toMatchObject({
      health: 'limited',
      healthUntil: resetAt,
    })
    expect(audit('account.limited')).toHaveLength(1)

    const refused = h.conductor.workers.spawn({ prompt: '!echo no', spawnedBy: 'test' })
    expect(refused).toMatchObject({ ok: false, rule: 'account_unavailable', transient: true })
    expect(refused.ok ? '' : refused.message).toMatch(/usage limit/)
    // After the reset it resumes by itself.
    h.advance(3_600_001)
    const again = spawned(h.conductor.workers.spawn({ prompt: '!echo back', spawnedBy: 'test' }))
    await ended(again.workerId)
    expect(texts(again.workerId)).toEqual(['back'])
  })

  it('takes a reported reset that has already passed as no reset time', async () => {
    // The provider's reset is behind the conductor's clock (a skewed clock, a stale message).
    const resetAt = Date.now() + 3_600_000
    h.advance(2 * 3_600_000)
    const limits: [number, boolean][] = []
    h.conductor.workers.on('limit', (_account, until, reported) => limits.push([until, reported]))
    const run = spawned(
      h.conductor.workers.spawn({ prompt: `!limit ${resetAt}`, spawnedBy: 'test' }),
    )
    await ended(run.workerId)
    const now = h.conductor.store.now()
    // The default wait, not a reset in the past that would let every retry hit the limit again.
    expect(limits).toEqual([[expect.any(Number), false]])
    expect(limits[0]?.[0]).toBeGreaterThan(now + 4 * 60_000)
    expect(h.conductor.accounts.get('personal-account')?.health).toBe('limited')
  })

  it('delivers a correction into a running task when the adapter takes input', async () => {
    const run = spawned(
      h.conductor.workers.spawn({ prompt: '!input', keep: true, spawnedBy: 'test' }),
    )
    await waitFor(() => h.conductor.store.task(run.taskId)?.state === 'running', 'the task')
    const follow = h.conductor.workers.send(run.workerId, 'use the blue one', {
      followUp: true,
      actor: 'test',
    })
    await waitFor(() => h.conductor.store.task(run.taskId)?.state === 'done', 'the first task')
    expect(texts(run.workerId)).toContain('input: use the blue one')
    // The correction has no result of its own: it went into the task that was running.
    expect(follow.ok && h.conductor.store.task(follow.taskId)).toMatchObject({
      state: 'done',
      result_summary: null,
    })
    expect(h.conductor.workers.send(run.workerId, '!echo x', { actor: 'test' }).ok).toBe(true)
  })

  it('interrupts and resumes the session when the adapter cannot take input', async () => {
    await h.allow(node, 'cli-account', { account: { provider: 'claude-code' } })
    const run = spawned(
      h.conductor.workers.spawn({
        prompt: '!echo started\n!sleep 60000',
        account: 'cli-account',
        spawnedBy: 'test',
      }),
    )
    await waitFor(() => texts(run.workerId).includes('started'), 'the task to be under way')
    const follow = h.conductor.workers.send(run.workerId, '!history\n!echo corrected', {
      followUp: true,
      actor: 'test',
    })
    expect(follow.ok).toBe(true)
    await ended(run.workerId)

    // The first task was cut short; the correction ran in the same session and finished the job.
    const [first, second] = h.conductor.store.tasks(run.workerId)
    expect(first).toMatchObject({ state: 'failed' })
    expect(second).toMatchObject({ state: 'done', result_summary: 'corrected' })
    expect(texts(run.workerId)).toContain(JSON.stringify(['!echo started\n!sleep 60000']))
    expect(worker(run.workerId)).toMatchObject({ state: 'stopped', end_reason: 'job done' })
  })

  it('refuses a second task for a busy worker unless it is a follow-up', async () => {
    const run = spawned(
      h.conductor.workers.spawn({ prompt: '!sleep 60000', keep: true, spawnedBy: 'test' }),
    )
    await waitFor(() => h.conductor.store.task(run.taskId)?.state === 'running', 'the task')
    expect(h.conductor.workers.send(run.workerId, '!echo x', { actor: 'test' })).toMatchObject({
      ok: false,
      rule: 'busy',
    })
    h.conductor.workers.stop(run.workerId, 'kill', 'test')
  })
})

describe('worker limits', () => {
  it('stops a task that uses more CPU time than allowed', async () => {
    const limited = await Harness.start({ config: { workers: { cpuSeconds: 1 } } })
    try {
      const node = await limited.addNode('alpha')
      await limited.allow(node, 'personal-account')
      const run = limited.conductor.workers.spawn({ prompt: '!spin 20000', spawnedBy: 'test' })
      if (!run.ok) throw new Error(run.message)
      const row = await waitFor(
        () => {
          const current = limited.conductor.store.worker(run.workerId)
          return current && current.state !== 'starting' && current.state !== 'running'
            ? current
            : undefined
        },
        'the limit to stop the task',
        15_000,
      )
      expect(row.state).toBe('stopped')
      expect(limited.conductor.store.tasks(run.workerId)[0]).toMatchObject({ state: 'failed' })
      const error = limited.conductor.store.events(run.workerId).find((e) => e.type === 'error')
      expect(error?.payload_json).toMatch(/crashed/)
    } finally {
      await limited.close()
    }
  })

  it('caps memory only where the host can enforce it', () => {
    const prefix = memoryLimit(256)
    if (prefix.length > 0) {
      expect(prefix).toEqual(expect.arrayContaining(['systemd-run', '--scope', 'MemoryMax=256M']))
    } else {
      expect(prefix).toEqual([])
    }
  })
})

describe('placement and refusals (acceptance 6)', () => {
  it('uses the preferred node and states the rule when nothing can run', async () => {
    const small = await h.addNode('small')
    const big = await h.addNode('big')
    await h.allow(small, 'personal-account')
    await h.allow(big, 'personal-account')
    h.conductor.store.setNodePlacement(small.id, 0)
    h.conductor.store.setNodePlacement(big.id, 1)
    const run = spawned(h.conductor.workers.spawn({ prompt: '!echo hi', spawnedBy: 'test' }))
    expect(run.node).toBe('big')
    await ended(run.workerId)

    // The account is at its limit of one worker, so a second job waits rather than overcommit.
    const first = spawned(h.conductor.workers.spawn({ prompt: '!sleep 60000', spawnedBy: 'test' }))
    const second = h.conductor.workers.spawn({ prompt: '!echo no', spawnedBy: 'test' })
    expect(second).toMatchObject({ ok: false, rule: 'account_busy', transient: true })
    h.conductor.workers.stop(first.workerId, 'kill', 'test')

    const unknown = h.conductor.workers.spawn({ prompt: 'x', account: 'ghost', spawnedBy: 'test' })
    expect(unknown).toMatchObject({ ok: false, rule: 'unknown_account' })
    const outside = h.conductor.workers.spawn({
      prompt: 'x',
      scope: { tier: 'edit' },
      spawnedBy: 'test',
    })
    expect(outside).toMatchObject({ ok: false, rule: 'tier_exceeds_max', transient: false })
    expect(outside.ok ? '' : outside.message).toMatch(/small: tier edit is above strict/)
    expect(audit('worker.refused').map((row) => row.rule)).toEqual([
      'tier_exceeds_max',
      'unknown_account',
      'account_busy',
    ])
  })

  it('counts the memory of a worker it just started, before the node reports it', async () => {
    // Room for one fake worker (64 MB) on the preferred node; the node keeps reporting 100 MB free.
    const tight = await h.addNode('tight', {
      metrics: () => ({ freeMemMB: 100, totalMemMB: 200, load1: 0, cores: 4 }),
    })
    const roomy = await h.addNode('roomy')
    await h.allow(tight, 'personal-account', { account: { maxConcurrent: 4 } })
    await h.allow(roomy, 'personal-account')
    h.conductor.store.setNodePlacement(tight.id, 1)
    h.conductor.store.setNodePlacement(roomy.id, 0)
    const sleep = { prompt: '!sleep 60000', spawnedBy: 'test' }
    const first = spawned(h.conductor.workers.spawn(sleep))
    const second = spawned(h.conductor.workers.spawn(sleep))
    expect([first.node, second.node]).toEqual(['tight', 'roomy'])
    const pinned = h.conductor.workers.spawn({ ...sleep, node: 'tight' })
    expect(pinned).toMatchObject({ ok: false, rule: 'not_enough_memory', transient: true })
    for (const run of [first, second]) h.conductor.workers.stop(run.workerId, 'kill', 'test')
  })

  it('the node itself refuses what its policy does not allow, whatever it is sent', async () => {
    const node = await h.addNode('alpha')
    await h.allow(node, 'personal-account')
    const adapter = h.conductor.adapters.get('fake')
    const send = (body: Parameters<typeof h.conductor.hub.instruct>[1]) =>
      h.conductor.hub.instruct(node.id, body)
    const spawnFor = (accountId: string, workerId: string) =>
      send({
        op: 'worker.spawn',
        workerId,
        accountId,
        adapter: 'fake',
        ttlSeconds: 60,
        classification: 'personal',
      })

    // A signed spawn for an account the node's policy does not list.
    expect(await spawnFor('other-account', 'wrk_forged_1')).toMatchObject({
      ok: false,
      code: 'account_not_allowed',
    })
    // A valid worker, then a task whose scope or settings go beyond the policy.
    expect(await spawnFor('personal-account', 'wrk_forged_2')).toEqual({ ok: true })
    const task = (scopeInput: Record<string, unknown>, permissions?: Record<string, unknown>) => {
      const scope = Scope.parse(scopeInput)
      return send({
        op: 'worker.task',
        workerId: 'wrk_forged_2',
        taskId: 'tsk_forged',
        prompt: '!echo never',
        scope,
        permissions:
          permissions ?? adapter?.permissions(Scope.parse({ ...scopeInput, tier: 'strict' })) ?? {},
      })
    }
    expect(await task({ tier: 'edit' })).toMatchObject({ ok: false, code: 'tier_exceeds_max' })
    expect(await task({ secrets: ['GH_TOKEN'] })).toMatchObject({
      ok: false,
      code: 'secret_outside_policy',
    })
    expect(await task({ fsRoots: ['/etc'] })).toMatchObject({
      ok: false,
      code: 'fs_root_outside_policy',
    })
    const wide = adapter?.permissions(Scope.parse({ tier: 'bypass' }))
    expect(await task({}, wide)).toMatchObject({ ok: false, code: 'permissions_mismatch' })
    expect(
      node.agent.state.auditEntries().filter((e) => e.action === 'instruction.refused'),
    ).toHaveLength(5)
    expect(node.supervisor.size).toBe(1)
  })

  it('leaves nothing of a spawn that fails while it sets up', async () => {
    const node = await h.addNode('alpha')
    await h.allow(node, 'personal-account')
    const bridge = (node.supervisor as unknown as { bridge: { open: () => never } }).bridge
    bridge.open = () => {
      throw new Error('no socket')
    }
    const result = await h.conductor.hub.instruct(node.id, {
      op: 'worker.spawn',
      workerId: 'wrk_broken',
      accountId: 'personal-account',
      adapter: 'fake',
      ttlSeconds: 1,
      classification: 'personal',
    })
    expect(result.ok).toBe(false)
    expect(existsSync(join(node.agent.state.dir, 'workers', 'wrk_broken'))).toBe(false)
    // Its time to live does not fire later for a worker that never started.
    await new Promise((resolve) => setTimeout(resolve, 1300))
    expect(
      node.agent.state.auditEntries().filter((entry) => entry.action === 'worker.ended'),
    ).toHaveLength(0)
  })

  it('starts nothing for a worker whose time ran out while its task was starting', async () => {
    const node = await h.addNode('alpha')
    await h.allow(node, 'personal-account')
    const adapter = node.supervisor.adapter('fake')
    const started: string[] = []
    const stopped: string[] = []
    const start = adapter.start.bind(adapter)
    adapter.start = async (spec) => {
      await new Promise((resolve) => setTimeout(resolve, 1500))
      const handle = await start(spec)
      started.push(handle.id)
      return handle
    }
    const stop = adapter.stop.bind(adapter)
    adapter.stop = async (handle, mode) => {
      stopped.push(handle.id)
      return stop(handle, mode)
    }
    const send = (body: Parameters<typeof h.conductor.hub.instruct>[1]) =>
      h.conductor.hub.instruct(node.id, body)
    expect(
      await send({
        op: 'worker.spawn',
        workerId: 'wrk_race',
        accountId: 'personal-account',
        adapter: 'fake',
        // Ends while the task below is still starting: the time to live runs outside the queue.
        ttlSeconds: 1,
        classification: 'personal',
      }),
    ).toEqual({ ok: true })
    const scope = Scope.parse({ tier: 'strict' })
    const task = await send({
      op: 'worker.task',
      workerId: 'wrk_race',
      taskId: 'tsk_race',
      prompt: '!sleep 60000',
      scope,
      permissions: adapter.permissions(scope),
    })
    expect(task).toMatchObject({ ok: false, code: 'unknown_worker' })
    expect(started).toHaveLength(1)
    expect(stopped).toEqual(started)
  })

  it('follows symlinks before it trusts a path', async () => {
    const node = await h.addNode('alpha')
    const allowed = join(h.dir, 'allowed')
    mkdirSync(join(allowed, 'project'), { recursive: true })
    const { symlinkSync } = await import('node:fs')
    symlinkSync('/etc', join(allowed, 'escape'))
    await h.allow(node, 'personal-account', {
      policy: {
        master: { spawnWorkers: true, adapters: ['fake'], fsRoots: [allowed] },
      },
    })
    const inside = spawned(
      h.conductor.workers.spawn({
        prompt: '!ls .',
        scope: { fsRoots: [join(allowed, 'project')] },
        spawnedBy: 'test',
      }),
    )
    expect(await ended(inside.workerId)).toMatchObject({ state: 'stopped' })
    // The string is inside the root, the place it points to is not.
    const escaping = spawned(
      h.conductor.workers.spawn({
        prompt: '!ls .',
        scope: { fsRoots: [join(allowed, 'escape')] },
        spawnedBy: 'test',
      }),
    )
    expect(await ended(escaping.workerId)).toMatchObject({
      state: 'failed',
      end_reason: 'fs_root_outside_policy',
    })
  })
})

describe('node-login accounts', () => {
  it('refuses to start a worker for an account that is not logged in on the node', async () => {
    const node = await h.addNode('alpha')
    h.conductor.accounts.add(
      { id: 'work-account', provider: 'fake', allowedNodes: ['alpha'] },
      'test',
    )
    const policy = NodePolicy.parse({
      node: 'alpha',
      allowedAccounts: ['work-account'],
      master: { spawnWorkers: true, adapters: ['fake'] },
    })
    const { version } = h.conductor.policies.set(node.id, policy, 'test')
    await h.conductor.hub.instruct(node.id, { op: 'policy.set', version, policy })

    const run = spawned(h.conductor.workers.spawn({ prompt: '!whoami', spawnedBy: 'test' }))
    expect(await ended(run.workerId)).toMatchObject({
      state: 'failed',
      end_reason: 'not_logged_in',
    })
    expect(audit('instruction.refused')[0]?.message).toMatch(/fleetmind-node login work-account/)

    // After the operator signs in on that machine, the same job runs under that login.
    h.login(node, 'work-account', 'fake')
    const again = spawned(h.conductor.workers.spawn({ prompt: '!whoami', spawnedBy: 'test' }))
    await ended(again.workerId)
    expect(texts(again.workerId)).toEqual(['login:work-account'])
    expect(
      existsSync(join(accountProfileDir(node.dir, 'work-account', 'fake'), 'login.json')),
    ).toBe(true)
  })
})

describe('lost nodes and reconnects (acceptance 10)', () => {
  it('a stop while the node is away holds when the node returns', async () => {
    const node = await h.addNode('alpha')
    await h.allow(node, 'personal-account')
    const run = spawned(h.conductor.workers.spawn({ prompt: '!sleep 60000', spawnedBy: 'test' }))
    await waitFor(() => node.supervisor.size === 1, 'the worker to start')
    const hooks = node.agent.stopHooks.splice(0)
    await node.agent.stop()
    await waitFor(() => worker(run.workerId)?.state === 'lost', 'the worker to be marked lost')
    expect(h.conductor.workers.stop(run.workerId, 'graceful', 'test', 'thread stopped')).toBe(true)
    expect(worker(run.workerId)).toMatchObject({ state: 'stopped', end_reason: 'thread stopped' })
    // Back with the job still running: it is stopped there, not taken back.
    node.agent.stopHooks.push(...hooks)
    node.agent.start()
    await waitFor(() => node.supervisor.size === 0, 'the node to be told to stop it')
    expect(worker(run.workerId)).toMatchObject({ state: 'stopped' })
    expect(audit('worker.reattached')).toEqual([])
  })

  it('gives up on a lost worker at its time to live when its node never returns', async () => {
    const node = await h.addNode('alpha')
    await h.allow(node, 'personal-account')
    const run = spawned(
      h.conductor.workers.spawn({ prompt: '!sleep 60000', ttlSeconds: 3, spawnedBy: 'test' }),
    )
    await waitFor(() => node.supervisor.size === 1, 'the worker to start')
    // The agent goes away for good, as a machine that died would, without ending its workers.
    const hooks = node.agent.stopHooks.splice(0)
    await node.agent.stop()
    await waitFor(() => worker(run.workerId)?.state === 'lost', 'the worker to be marked lost')
    h.conductor.workers.sweep(0)
    // Within its time to live it may still come back.
    expect(worker(run.workerId)).toMatchObject({ state: 'lost' })
    await sleep(3_100)
    h.conductor.workers.sweep(0)
    expect(worker(run.workerId)).toMatchObject({
      state: 'stopped',
      end_reason: 'time to live reached',
    })
    expect(h.conductor.store.tasks(run.workerId)[0]).toMatchObject({ state: 'failed' })
    for (const hook of hooks) await hook()
  })

  it('marks workers lost when the connection drops and re-attaches them when it returns', async () => {
    const node = await h.addNode('alpha')
    await h.allow(node, 'personal-account')
    const run = spawned(
      h.conductor.workers.spawn({ prompt: '!echo one\n!sleep 600\n!echo two', spawnedBy: 'test' }),
    )
    await waitFor(() => texts(run.workerId).includes('one'), 'the task to be under way')
    const sessions = h.sessions(node.id)
    node.agent.dropConnection()
    // The state may flip back within milliseconds, so the audit log is what shows it happened.
    await waitFor(
      () => audit('worker.ended').some((row) => row.state === 'lost'),
      'the worker to be marked lost',
    )

    // The job kept running on the node; the reconnect brings it back and loses no output.
    await h.nextSession(node, sessions)
    const row = await ended(run.workerId)
    expect(row).toMatchObject({ state: 'stopped', end_reason: 'job done' })
    expect(texts(run.workerId)).toEqual(['one', 'two'])
    expect(h.conductor.store.tasks(run.workerId)[0]).toMatchObject({ state: 'done' })
    expect(audit('worker.reattached')).toEqual([{ target: run.workerId }])
  })

  it("a node cannot finish another worker's task with its own worker's event", async () => {
    const alpha = await h.addNode('alpha')
    const beta = await h.addNode('beta')
    await h.allow(alpha, 'personal-account')
    await h.allow(beta, 'other-account')
    const sleep = { prompt: '!sleep 60000', spawnedBy: 'test' }
    const own = spawned(h.conductor.workers.spawn({ ...sleep, node: 'alpha' }))
    const other = spawned(
      h.conductor.workers.spawn({ ...sleep, node: 'beta', account: 'other-account' }),
    )
    const store = h.conductor.store
    await waitFor(() => store.tasks(other.workerId)[0]?.state === 'running', 'the task to run')
    const target = store.tasks(other.workerId)[0]?.id as string
    alpha.agent.send({
      t: 'worker.event',
      workerId: own.workerId,
      taskId: target,
      seq: 9_000,
      ts: Date.now(),
      event: { type: 'done', ok: true, result: 'forged' },
    })
    await waitFor(() => store.events(own.workerId).some((e) => e.seq === 9_000), 'the event')
    expect(store.task(target)).toMatchObject({ state: 'running', result_summary: null })
  })

  it('does not acknowledge an event it failed to store, so the node sends it again', async () => {
    const node = await h.addNode('alpha')
    await h.allow(node, 'personal-account')
    const store = h.conductor.store
    const addEvent = store.addEvent.bind(store)
    let broken = false
    store.addEvent = (event) => {
      if (broken) throw new Error('disk full')
      const fresh = addEvent(event)
      if ((event.payload as { text?: string }).text === 'two') broken = true
      return fresh
    }
    const run = spawned(
      h.conductor.workers.spawn({ prompt: '!echo one\n!echo two', spawnedBy: 'test' }),
    )
    await waitFor(() => texts(run.workerId).includes('two'), 'the last output')
    await sleep(300)
    // The end of the job was not stored, so the worker still looks busy.
    expect(store.tasks(run.workerId)[0]?.state).not.toBe('done')
    broken = false
    const sessions = h.sessions(node.id)
    node.agent.dropConnection()
    await h.nextSession(node, sessions)
    expect(await ended(run.workerId)).toMatchObject({ end_reason: 'job done' })
    expect(store.tasks(run.workerId)[0]).toMatchObject({ state: 'done' })
  })

  it('survives a conductor restart in the middle of a job', async () => {
    const node = await h.addNode('alpha')
    await h.allow(node, 'personal-account')
    const run = spawned(
      h.conductor.workers.spawn({ prompt: '!echo one\n!sleep 800\n!echo two', spawnedBy: 'test' }),
    )
    await waitFor(() => texts(run.workerId).includes('one'), 'the task to be under way')
    await h.restartConductor()
    await waitFor(() => h.conductor.hub.isOnline(node.id), 'the node to reconnect')
    expect(await ended(run.workerId)).toMatchObject({ state: 'stopped', end_reason: 'job done' })
    expect(texts(run.workerId)).toEqual(['one', 'two'])
  })

  it('stops a worker the conductor no longer considers active', async () => {
    const node = await h.addNode('alpha')
    await h.allow(node, 'personal-account')
    const run = spawned(h.conductor.workers.spawn({ prompt: '!sleep 60000', spawnedBy: 'test' }))
    await waitFor(() => node.supervisor.size === 1, 'the worker to start')
    // The store says it ended (as after a restore from backup); the node still runs it.
    h.conductor.store.setWorkerState(run.workerId, 'stopped', 'test')
    node.agent.dropConnection()
    await waitFor(() => node.supervisor.size === 0, 'the node to be told to stop it')
  })

  it('killing the node agent mid-job: the worker is lost, the conductor carries on', async () => {
    const dir = join(h.dir, 'process-node')
    const config = await enrol(h.conductor.enrolment.createCode('proc', 'test'), dir)
    const nodeJson = join(dir, 'node.json')
    writeFileSync(
      nodeJson,
      JSON.stringify({ ...JSON.parse(readFileSync(nodeJson, 'utf8')), claudeCommand: STUB_CLAUDE }),
    )
    const profile = accountProfileDir(dir, 'cli-account', 'claude-code')
    mkdirSync(profile, { recursive: true })
    await promisify(execFile)(
      STUB_CLAUDE[0] as string,
      [STUB_CLAUDE[1] as string, 'auth', 'login'],
      {
        env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: profile },
      },
    )
    const start = () => {
      const child = spawn(process.execPath, [NODE_BUNDLE, 'run', '--dir', dir], { stdio: 'ignore' })
      children.push(child)
      return child
    }
    const first = start()
    await waitFor(() => h.conductor.hub.isOnline(config.nodeId), 'the node process')
    h.conductor.accounts.add(
      { id: 'cli-account', provider: 'claude-code', allowedNodes: ['proc'] },
      'test',
    )
    const policy = NodePolicy.parse({
      node: 'proc',
      allowedAccounts: ['cli-account'],
      master: { spawnWorkers: true, adapters: ['claude-code'] },
    })
    const { version } = h.conductor.policies.set(config.nodeId, policy, 'test')
    await h.conductor.hub.instruct(config.nodeId, { op: 'policy.set', version, policy })

    const run = spawned(
      h.conductor.workers.spawn({ prompt: '!echo started\n!sleep 60000', spawnedBy: 'test' }),
    )
    await waitFor(() => texts(run.workerId).includes('started'), 'the job to be under way')
    const pidFile = join(dir, 'workers', run.workerId, 'task.pid')
    const agentPid = Number(readFileSync(pidFile, 'utf8'))
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    expect(alive(agentPid)).toBe(true)
    // Acceptance 1 with a job running: neither the node agent nor the worker listens.
    expect(listeningSockets(first.pid as number)).toEqual([])
    expect(listeningSockets(agentPid)).toEqual([])

    first.kill('SIGKILL')
    await waitFor(() => worker(run.workerId)?.state === 'lost', 'the worker to be marked lost')
    // The conductor is unaffected: it still answers and still knows its fleet.
    expect((await fetch(`${h.conductor.url}/healthz`)).status).toBe(200)
    expect(h.conductor.hub.isOnline(config.nodeId)).toBe(false)

    // A new node agent cleans up what the dead one left, then reports that it runs nothing.
    start()
    await waitFor(() => h.conductor.hub.isOnline(config.nodeId), 'the node to come back')
    await waitFor(() => h.conductor.store.tasks(run.workerId)[0]?.state === 'failed', 'reconcile')
    expect(worker(run.workerId)).toMatchObject({ state: 'lost' })
    await waitFor(() => !alive(agentPid), 'the orphaned agent process to be stopped')
    expect(readdirSync(join(dir, 'workers'))).toEqual([])
    expect(new NodeState(dir).auditEntries().some((e) => e.action === 'worker.reaped')).toBe(true)
  })

  it('does not kill an unrelated process whose pid was reused', async () => {
    const node = await h.addNode('alpha')
    await node.agent.stop()
    // A leftover pid file from long ago that now names a live, unrelated process.
    const bystander = spawn('sleep', ['30'], { stdio: 'ignore', detached: true })
    children.push(bystander)
    const leftover = join(node.dir, 'workers', 'wrk_old')
    mkdirSync(leftover, { recursive: true })
    writeFileSync(join(leftover, 'task.pid'), `${bystander.pid}\n`)
    const old = new Date(Date.now() - 3_600_000)
    utimesSync(join(leftover, 'task.pid'), old, old)

    h.node(node.dir, 'alpha')
    expect(existsSync(leftover)).toBe(false)
    await sleep(100)
    expect(bystander.exitCode).toBeNull()
    expect(bystander.signalCode).toBeNull()
  })
})

import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FakeAdapter } from '@fleetmind/adapter-sdk'
import { checklistItems, type NodeOptions, orderIssues } from '@fleetmind/node'
import { afterEach, describe, expect, it } from 'vitest'
import type { FileSecrets } from '../src/secrets.js'
import type { LoopRow, LoopTaskRow, WorkerRow } from '../src/store.js'
import { Harness, sleep, type TestNode, waitFor } from './harness.js'

const STUB_GH = fileURLToPath(new URL('./fixtures/stub-gh.mjs', import.meta.url))
const GH_TOKEN = 'gh-token-canary-4d1e'
const MINUTE = 60_000

let h: Harness
let node: TestNode
afterEach(() => h?.close())

/** A conductor with continuous mode on, one node and a paired operator. */
async function start(
  options: Parameters<typeof Harness.start>[0] = {},
  nodeOptions: (dir: string) => Partial<NodeOptions> = () => ({}),
): Promise<void> {
  h = await Harness.start({
    ...options,
    loopTiming: {
      retryMs: 100,
      pollMs: 150,
      stopGraceMs: 5000,
      lostGraceMs: 5000,
      ...options.loopTiming,
    },
    config: { continuous: { enabled: true }, approvals: { mode: 'chat' }, ...options.config },
  })
  node = await h.addNode('alpha', nodeOptions(h.dir))
  await h.pair()
  await h.heard(/Paired/)
  h.surface.sent.length = 0
}

/** A node policy that allows loops; `master` overrides the permissive defaults. */
const loopPolicy = (master: Record<string, unknown> = {}) => ({
  policy: {
    master: {
      spawnWorkers: true,
      maxWorkers: 4,
      adapters: ['fake'],
      loops: true,
      requireApprovalFor: [],
      ...master,
    },
  },
})

const operator = { actor: 'operator', operator: true }
const store = () => h.conductor.store
const loops = () => h.conductor.loops
const loop = (name: string) => store().loop(name) as LoopRow
/** The attempts of a loop in the order they ended; what has not ended comes last. */
const attempts = (name: string): LoopTaskRow[] =>
  store()
    .loopTasks(loop(name).id)
    .sort((a, b) => (a.ended_at ?? Infinity) - (b.ended_at ?? Infinity))
const outcomes = (name: string) => attempts(name).map((task) => [task.title, task.state])
const inState = (name: string, state: LoopRow['state'], timeoutMs?: number) =>
  waitFor(() => loop(name).state === state, `loop ${name} to be ${state}`, timeoutMs).catch(
    (error: Error) => {
      const now = loop(name)
      throw new Error(`${error.message}; it is ${now.state} (${now.note}): ${outcomes(name)}`)
    },
  )
const loopWorkers = (name: string): WorkerRow[] =>
  store()
    .loopTasks(loop(name).id)
    .flatMap((task) => (task.worker_id ? [store().worker(task.worker_id) as WorkerRow] : []))
const audit = (action: string): Record<string, unknown>[] =>
  store()
    .auditRows({ action, limit: 100 })
    .map((row) => ({ target: row.target, ...(JSON.parse(row.detail_json) as object) }))
const ended = (workerId: string) =>
  waitFor(() => {
    const state = store().worker(workerId)?.state
    return state !== 'starting' && state !== 'running'
  }, `worker ${workerId} to end`)
/** Waits until the one active worker has its task running on its node, and returns it. */
const underWay = () =>
  waitFor(() => {
    const [worker] = store().activeWorkers()
    return worker && store().tasks(worker.id)[0]?.state === 'running' ? worker : undefined
  }, 'a worker with its task under way')
const heardCount = (pattern: RegExp) =>
  h.surface.texts().filter((text) => pattern.test(text)).length

/** Sends a chat command and returns the answer to it. */
async function command(text: string): Promise<string> {
  const id = await h.surface.say(text)
  const reply = await waitFor(
    () => h.surface.sent.find((message) => message.replyTo === id),
    `an answer to ${text}`,
  )
  return reply.text
}

describe('queues (PLAN 5.14)', () => {
  it('reads the unchecked items of a checklist, with refs that survive checking others off', () => {
    const before = checklistItems(
      [
        '# Plan',
        '- [x] set up',
        '- [ ] write tests',
        '* [ ] write docs',
        '1. [ ] write tests',
        '',
      ].join('\n'),
    )
    expect(before.map((item) => item.title)).toEqual(['write tests', 'write docs', 'write tests'])
    expect(new Set(before.map((item) => item.ref)).size).toBe(3)
    // The first "write tests" is checked: the second one keeps the ref it had.
    const after = checklistItems(
      '- [x] set up\n- [X] write tests\n* [ ] write docs\n1. [ ] write tests',
    )
    expect(after).toEqual([before[1], before[2]])
    expect(checklistItems('no list here\n- plain item\n-[ ] not a checkbox')).toEqual([])
  })

  it('orders issues by priority label, then by number', () => {
    const issue = (number: number, ...labels: string[]) => ({
      number,
      title: `issue ${number}`,
      labels: labels.map((name) => ({ name })),
    })
    const ordered = orderIssues(
      [issue(8), issue(5, 'p2'), issue(2), issue(9, 'p1'), issue(4, 'p2', 'p1'), issue(7, 'p1')],
      ['p1', 'p2'],
    )
    expect(ordered.map((item) => item.ref)).toEqual(['4', '7', '9', '5', '2', '8'])
    expect(orderIssues([issue(3), issue(1)], []).map((item) => item.ref)).toEqual(['1', '3'])
  })
})

describe('a loop runs its queue with no message in between (acceptance 16a)', () => {
  it('runs three tasks in fresh workers, each with the handoff of the one before, and goes idle', async () => {
    // The agent repeats the handoff it was given, so the test can see it arrived.
    const scenario = [
      { match: 'Handoff from the previous iteration[^\\n]*\\n(.+)', do: ['!echo after <$1>'] },
    ]
    await start({}, () => ({ adapters: [new FakeAdapter({ scenario })] }))
    await h.allow(node, 'personal-account', loopPolicy())
    loops().start(
      {
        name: 'backlog',
        project: 'site',
        queue: { kind: 'list' },
        tasks: ['write the intro', 'write the body', 'write the end'],
      },
      operator,
    )
    await inState('backlog', 'idle')
    expect(
      attempts('backlog').map((task) => [task.title, task.state, task.result_summary]),
    ).toEqual([
      ['write the intro', 'done', 'ok: write the intro'],
      ['write the body', 'done', 'after <ok: write the intro>'],
      ['write the end', 'done', 'after <after <ok: write the intro>>'],
    ])
    // Three workers, each with one task and a session of its own, all gone from the node.
    const workers = loopWorkers('backlog')
    expect(new Set(workers.map((worker) => worker.id)).size).toBe(3)
    expect(new Set(workers.map((worker) => worker.session_ref)).size).toBe(3)
    for (const worker of workers) {
      expect(worker).toMatchObject({ loop_id: loop('backlog').id, state: 'stopped' })
      expect(worker.spawned_by).toBe('loop:backlog')
      expect(store().tasks(worker.id)).toHaveLength(1)
    }
    expect(node.supervisor.size).toBe(0)
    // Nobody wrote to the loop and it wrote to nobody.
    expect(h.surface.sent).toEqual([])
    expect(audit('loop.started')[0]).toMatchObject({ name: 'backlog', queue: 'task list' })

    // A task added later wakes the idle loop up.
    expect(await command('/loop add backlog write the index')).toBe(
      'Added to backlog; 1 task(s) waiting.',
    )
    await waitFor(
      () => outcomes('backlog').length === 4 && loop('backlog').state === 'idle',
      'the 4th',
    )
    expect(outcomes('backlog').at(-1)).toEqual(['write the index', 'done'])
  })

  it('works through a plan checklist and is done when every item is checked', async () => {
    const scenario = [
      { match: '^(.+)\\n[\\s\\S]*check its item off in (\\S+)', do: ['!check $2 $1'] },
    ]
    await start({}, () => ({ adapters: [new FakeAdapter({ scenario })] }))
    const root = join(realpathSync(h.dir), 'repo')
    mkdirSync(root)
    const plan = join(root, 'MILESTONE.md')
    writeFileSync(
      plan,
      '# Milestone\n\n- [x] set up the repository\n- [ ] write the parser\n- [ ] write the printer\n* [ ] write the tests\n\nNotes.\n',
    )
    await h.allow(
      node,
      'personal-account',
      loopPolicy({ fsRoots: [root], permissionTierMax: 'edit' }),
    )
    expect(
      await command(
        `/loop start milestone --project compiler --queue checklist:${plan} --node alpha --tier edit --fs ${root}`,
      ),
    ).toBe(`Loop milestone started on its checklist ${plan}.`)
    await inState('milestone', 'done')
    expect(readFileSync(plan, 'utf8')).toBe(
      '# Milestone\n\n- [x] set up the repository\n- [x] write the parser\n- [x] write the printer\n* [x] write the tests\n\nNotes.\n',
    )
    expect(outcomes('milestone')).toEqual([
      ['write the parser', 'done'],
      ['write the printer', 'done'],
      ['write the tests', 'done'],
    ])
    await h.heard(/^Loop milestone is done: every item of .*MILESTONE\.md is checked\.$/)
    expect(await command('/resume milestone')).toMatch(/is done/)
  })

  it('takes the issues of a repository by priority and number, inside its scope, and goes idle', async () => {
    let data = ''
    await start({}, (dir) => {
      data = join(dir, 'issues.json')
      return { ghCommand: [process.execPath, STUB_GH, data] }
    })
    const issues = [
      { number: 7, title: 'fix the login page', labels: ['agent'] },
      { number: 3, title: 'update the docs', labels: ['agent', 'p2'] },
      { number: 9, title: 'crash on start', labels: ['agent', 'p1'] },
      { number: 4, title: 'not for the loop', labels: [] },
      { number: 5, title: 'already closed', labels: ['agent'], state: 'closed' },
    ]
    writeFileSync(data, JSON.stringify({ token: GH_TOKEN, repos: { 'example/site': issues } }))
    ;(h.conductor.vault.secrets as FileSecrets).set('GH_TOKEN', GH_TOKEN)
    await h.allow(node, 'personal-account', loopPolicy({ secrets: ['GH_TOKEN'] }))

    expect(
      await command(
        '/loop start triage --project site --queue issues:example/site --label agent --priority p1,p2 --secrets GH_TOKEN',
      ),
    ).toBe('Loop triage started on its issues of example/site labelled agent.')
    await inState('triage', 'idle')
    expect(attempts('triage').map((task) => [task.source_ref, task.title, task.state])).toEqual([
      ['9', 'crash on start', 'done'],
      ['3', 'update the docs', 'done'],
      ['7', 'fix the login page', 'done'],
    ])
    // Finished issues are not taken again while they stay open.
    await sleep(400)
    expect(attempts('triage')).toHaveLength(3)
    expect(loop('triage').state).toBe('idle')

    // The list was read with the token of the scope and a home of its own, not with whatever
    // the user of the node is signed in to.
    const calls = readFileSync(`${data}.calls`, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { argv: string[]; home: string; token: boolean })
    expect(calls.length).toBeGreaterThan(3)
    expect(calls.every((call) => call.token && call.home === join(node.dir, 'queue', 'home'))).toBe(
      true,
    )
    expect(calls[0]?.argv.join(' ')).toBe(
      'issue list --repo example/site --state open --limit 200 --json number,title,labels --label agent',
    )
    const everything = JSON.stringify([
      h.logs,
      store().auditRows({ limit: 1000 }),
      loopWorkers('triage').map((worker) => store().events(worker.id)),
      h.surface.sent,
    ])
    expect(everything).not.toContain(GH_TOKEN)
    expect(audit('secret.released').some((row) => row.target === 'queue.poll')).toBe(true)

    const report = await command('/loops report triage')
    expect(report).toContain('Done: 3')
    expect(report).toContain('- crash on start https://github.com/example/site/issues/9')
    expect(await command('/loops')).toMatch(
      /^triage: idle, project site, issues of example\/site labelled agent, node any allowed, account any allowed, 3 done, 0 failed$/,
    )
  })

  it('pauses a loop whose queue keeps failing to read, and says why', async () => {
    let data = ''
    await start({}, (dir) => {
      data = join(dir, 'issues.json')
      return { ghCommand: [process.execPath, STUB_GH, data] }
    })
    writeFileSync(data, JSON.stringify({ token: GH_TOKEN, repos: {} }))
    await h.allow(node, 'personal-account', loopPolicy())
    // No secret in its scope: the list is asked for without a token.
    loops().start(
      { name: 'triage', project: 'site', queue: { kind: 'issues', repo: 'example/site' } },
      operator,
    )
    await inState('triage', 'paused')
    expect(loop('triage').note).toMatch(/its queue cannot be read: .*Bad credentials/)
    await h.heard(/^Loop triage paused: its queue cannot be read/)
    expect(readFileSync(`${data}.calls`, 'utf8').trim().split('\n')).toHaveLength(3)
    expect(store().loopTasks(loop('triage').id)).toEqual([])
  })

  it('counts only failures in a row: a read that works in between starts the count again', async () => {
    let data = ''
    await start({}, (dir) => {
      data = join(dir, 'issues.json')
      return { ghCommand: [process.execPath, STUB_GH, data] }
    })
    // Every other read fails, as on a flaky network; the queue itself is empty.
    writeFileSync(data, JSON.stringify({ repos: {}, failCalls: [1, 3, 5, 7] }))
    await h.allow(node, 'personal-account', loopPolicy())
    loops().start(
      { name: 'triage', project: 'site', queue: { kind: 'issues', repo: 'example/site' } },
      operator,
    )
    const reads = () => readFileSync(`${data}.calls`, 'utf8').trim().split('\n').length
    await waitFor(
      () => loop('triage').state === 'paused' || (existsSync(`${data}.calls`) && reads() >= 8),
      'eight reads of the queue',
    )
    expect(loop('triage').state).not.toBe('paused')
    expect(heardCount(/^Loop triage paused/)).toBe(0)
  })
})

describe('bounds of a loop (PLAN 5.14)', () => {
  it('reads a checklist only inside its scope', async () => {
    await start()
    const root = join(realpathSync(h.dir), 'repo')
    mkdirSync(root)
    const outside = join(realpathSync(h.dir), 'elsewhere.md')
    writeFileSync(outside, '- [ ] !echo never run\n')
    await h.allow(node, 'personal-account', loopPolicy({ fsRoots: [root] }))
    loops().start(
      {
        name: 'plan',
        project: 'site',
        queue: { kind: 'checklist', path: outside },
        node: 'alpha',
        scope: { fsRoots: [root] },
      },
      operator,
    )
    await inState('plan', 'paused')
    expect(loop('plan').note).toMatch(/its queue cannot be read: checklist .* is outside the scope/)
    expect(audit('worker.spawned')).toEqual([])
    // A checklist needs a node: the file is on one machine.
    expect(() =>
      loops().start(
        { name: 'other', project: 'site', queue: { kind: 'checklist', path: outside } },
        operator,
      ),
    ).toThrow('a checklist is a file on one node: name the node')
  })

  it('stops at the soft cap of its account, while a direct job still runs', async () => {
    await start()
    await h.allow(node, 'personal-account', {
      ...loopPolicy(),
      account: { caps: { softTasksPerDay: 2 } },
    })
    loops().start(
      {
        name: 'backlog',
        project: 'site',
        queue: { kind: 'list' },
        tasks: ['!echo one', '!echo two', '!echo three'],
      },
      operator,
    )
    await inState('backlog', 'backoff')
    expect(loop('backlog').note).toBe(
      'account personal-account passed its soft cap of 2 tasks a day',
    )
    expect(outcomes('backlog')).toEqual([
      ['!echo one', 'done'],
      ['!echo two', 'done'],
      ['!echo three', 'pending'],
    ])
    await h.heard(/^Loop backlog is backing off until .*passed its soft cap of 2 tasks a day/)
    const direct = h.conductor.workers.spawn({ prompt: '!echo direct', spawnedBy: 'test' })
    expect(direct.ok).toBe(true)
    // A day later the count is back under the cap.
    h.advance(24 * 60 * MINUTE + 1000)
    await inState('backlog', 'idle')
    expect(outcomes('backlog')[2]).toEqual(['!echo three', 'done'])
    // The daily report (at 21:00 by default) also names the time spent backing off.
    expect(heardCount(/is backing off/)).toBe(1)
  })

  it('keeps to its budget: tasks a day and hours of the day', async () => {
    await start()
    await h.allow(node, 'personal-account', loopPolicy())
    expect(
      await command('/loop start capped --project site --queue list --per-day 1 --report 23:59'),
    ).toMatch(/^Loop capped started/)
    await command('/loop add capped !echo first')
    await command('/loop add capped !echo second')
    await inState('capped', 'backoff')
    expect(loop('capped').note).toBe('reached its budget of 1 tasks a day')
    expect(outcomes('capped')).toEqual([
      ['!echo first', 'done'],
      ['!echo second', 'pending'],
    ])
    h.advance(24 * 60 * MINUTE + 1000)
    await inState('capped', 'backoff')
    await waitFor(() => outcomes('capped')[1]?.[1] === 'done', 'the second task, a day later')

    // A loop allowed only in a window that starts two hours from now waits for it.
    const hhmm = (ms: number) => {
      const date = new Date(ms)
      return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
    }
    const now = store().now()
    const hours = `${hhmm(now + 120 * MINUTE)}-${hhmm(now + 180 * MINUTE)}`
    await command(`/loop start night --project site --queue list --hours ${hours}`)
    await command('/loop add night !echo in the window')
    await inState('night', 'backoff')
    expect(loop('night').note).toBe(`outside its hours (${hours.replace('-', ' to ')})`)
    const wait = (loop('night').backoff_until as number) - store().now()
    expect(wait).toBeGreaterThan(118 * MINUTE)
    expect(wait).toBeLessThanOrEqual(120 * MINUTE)
    h.advance(121 * MINUTE)
    await inState('night', 'idle')
    expect(outcomes('night')).toEqual([['!echo in the window', 'done']])
    expect(
      await command('/loop start bad --project site --queue list --hours 25:00-26:00'),
    ).toMatch(/^Error: invalid loop: use HH:MM/)
  })
})

describe('usage limits (acceptance 16b)', () => {
  it('backs off until the reset the provider reported, says so once, and resumes by itself', async () => {
    await start()
    await h.allow(node, 'personal-account', loopPolicy())
    // The scripted agent reports a limit until this moment of real time, and works after it.
    // Far enough ahead that a slow machine still starts the worker well before it.
    const resetAt = Date.now() + 3000
    loops().start(
      {
        name: 'backlog',
        project: 'site',
        queue: { kind: 'list' },
        account: 'personal-account',
        tasks: [`!limit ${resetAt}`, '!echo after the limit'],
      },
      operator,
    )
    await inState('backlog', 'backoff')
    expect(loop('backlog')).toMatchObject({
      backoff_until: resetAt,
      note: 'account personal-account reached its usage limit',
    })
    await h.heard(/^Loop backlog is backing off until .* UTC: account personal-account reached/)
    // The task that hit the limit went back to the queue; no strike against the loop.
    await waitFor(
      () => outcomes('backlog').some(([, state]) => state === 'released'),
      'the release',
    )
    expect(loop('backlog').failures).toBe(0)

    await inState('backlog', 'idle')
    expect(Date.now()).toBeGreaterThanOrEqual(resetAt)
    expect(outcomes('backlog')).toEqual([
      [`!limit ${resetAt}`, 'released'],
      [`!limit ${resetAt}`, 'done'],
      ['!echo after the limit', 'done'],
    ])
    // The daily report (at 21:00 by default) also names the time spent backing off.
    expect(heardCount(/is backing off/)).toBe(1)
    expect(loop('backlog').backoff_ms).toBeGreaterThan(500)
  })

  it('doubles its wait when no reset time is reported, and still says it once', async () => {
    await start()
    await h.allow(node, 'personal-account', loopPolicy())
    loops().start(
      {
        name: 'backlog',
        project: 'site',
        queue: { kind: 'list' },
        account: 'personal-account',
        tasks: ['!limit'],
      },
      operator,
    )
    const backingOff = (released: number) =>
      waitFor(
        () =>
          loop('backlog').state === 'backoff' &&
          outcomes('backlog').filter(([, state]) => state === 'released').length === released &&
          store().activeWorkers().length === 0,
        `backoff number ${released}`,
      )
    const wait = () => (loop('backlog').backoff_until as number) - store().now()
    await backingOff(1)
    expect(wait()).toBeGreaterThan(4 * MINUTE)
    expect(wait()).toBeLessThanOrEqual(5 * MINUTE)
    h.advance(5 * MINUTE + 1000)
    await backingOff(2)
    expect(wait()).toBeGreaterThan(9 * MINUTE)
    expect(wait()).toBeLessThanOrEqual(10 * MINUTE)
    h.advance(10 * MINUTE + 1000)
    await backingOff(3)
    expect(wait()).toBeGreaterThan(19 * MINUTE)
    // Three retries, one notice.
    await h.heard(/Loop backlog is backing off/)
    // The daily report (at 21:00 by default) also names the time spent backing off.
    expect(heardCount(/is backing off/)).toBe(1)
    expect(loop('backlog').failures).toBe(0)
  })
})

describe('no overcommit (acceptance 16c)', () => {
  it('starts no iteration without enough free memory, and starts one when there is', async () => {
    await start()
    await h.allow(node, 'personal-account', loopPolicy())
    const adapter = h.conductor.adapters.get('fake') as { minFreeMemMB: number }
    const needed = adapter.minFreeMemMB
    adapter.minFreeMemMB = 10 ** 9
    try {
      loops().start(
        { name: 'backlog', project: 'site', queue: { kind: 'list' }, tasks: ['!echo ran'] },
        operator,
      )
      await inState('backlog', 'backoff')
      expect(loop('backlog').note).toMatch(/alpha has \d+ MB free, the job needs 1000000000 MB/)
      await sleep(400)
      // Several retries later: still nothing started, nothing refused loudly, nobody told.
      expect(audit('worker.spawned')).toEqual([])
      expect(audit('worker.refused')).toEqual([])
      expect(outcomes('backlog')).toEqual([['!echo ran', 'pending']])
      expect(h.surface.sent).toEqual([])
    } finally {
      adapter.minFreeMemMB = needed
    }
    await inState('backlog', 'idle')
    expect(outcomes('backlog')).toEqual([['!echo ran', 'done']])
  })

  it('keeps loops inside maxLoopWorkers, so a job asked for directly still gets its slot', async () => {
    await start()
    await h.allow(node, 'personal-account', {
      ...loopPolicy({ maxWorkers: 2, maxLoopWorkers: 1 }),
      account: { maxConcurrent: 4 },
    })
    const list = { kind: 'list' as const }
    loops().start(
      { name: 'first', project: 'site', queue: list, tasks: ['!sleep 60000'] },
      operator,
    )
    await waitFor(() => node.supervisor.size === 1, 'the first loop worker')
    loops().start({ name: 'second', project: 'site', queue: list, tasks: ['!echo two'] }, operator)
    await inState('second', 'backoff')
    expect(loop('second').note).toMatch(/alpha already runs 1 loop worker/)

    // The operator asks for a job directly: it gets the slot loops may not take.
    const direct = h.conductor.workers.spawn({ prompt: '!sleep 60000', spawnedBy: 'test' })
    expect(direct.ok).toBe(true)
    await waitFor(() => node.supervisor.size === 2, 'the direct job')
    await sleep(300)
    expect(
      store()
        .activeWorkers()
        .map((worker) => worker.loop_id !== null),
    ).toEqual([true, false])
    expect(outcomes('second')).toEqual([['!echo two', 'pending']])

    // The first loop gives its slot back: the second one takes it by itself.
    expect(loops().stop('first', 'kill', 'operator')).toBe('Loop first stopped.')
    await inState('second', 'idle')
    expect(outcomes('second')).toEqual([['!echo two', 'done']])
    expect(audit('worker.spawned')).toHaveLength(3)
  })
})

describe('pause, stop and resume from the command layer (acceptance 16d)', () => {
  it('work with the master down', async () => {
    await start({ master: [], masterTiming: { heartbeatTimeoutMs: 60_000 } })
    await h.allow(node, 'personal-account', loopPolicy())
    await waitFor(() => h.conductor.master.available, 'the master')
    // The master is frozen: nothing that needs it can happen.
    process.kill(h.conductor.master.pid as number, 'SIGSTOP')
    try {
      expect(await command('/loop start nightly --project site --queue list')).toBe(
        'Loop nightly started on its task list. Give it work with: loop add nightly <task>',
      )
      // Quotes keep the two lines of the task together.
      await command('/loop add nightly "!sleep 1200\n!echo slept"')
      await command('/loop add nightly !echo second --flag kept')
      await waitFor(() => node.supervisor.size === 1, 'the first worker')

      // Pause: the task in flight finishes, no other starts.
      expect(await command('/pause nightly')).toBe(
        'Loop nightly paused. The task in progress will finish; no other starts.',
      )
      await waitFor(() => outcomes('nightly')[0]?.[1] === 'done', 'the first task to finish')
      await sleep(400)
      expect(outcomes('nightly')).toEqual([
        ['!sleep 1200\n!echo slept', 'done'],
        ['!echo second --flag kept', 'pending'],
      ])
      expect(loop('nightly').state).toBe('paused')
      expect(await command('/loops')).toMatch(
        /^nightly: paused \(paused by the operator\), .* 1 done, 0 failed, 1 waiting$/,
      )

      // Resume: it continues where it was.
      expect(await command('/resume nightly')).toBe('Loop nightly resumed.')
      await inState('nightly', 'idle')
      expect(outcomes('nightly')[1]).toEqual(['!echo second --flag kept', 'done'])

      // Stop: the worker is asked for a handoff, writes it and ends; the task goes back.
      await command('/loop add nightly !input')
      // A worker that is still starting has nothing to hand off and is killed; wait until it runs.
      await waitFor(() => store().activeWorkers()[0]?.state === 'running', 'the third worker')
      const worker = store().activeWorkers()[0] as WorkerRow
      expect(await command('/stop nightly')).toBe('Loop nightly stopped.')
      await ended(worker.id)
      expect(loop('nightly').state).toBe('stopped')
      const stopped = attempts('nightly').find((task) => task.worker_id === worker.id)
      expect(stopped).toMatchObject({ title: '!input', state: 'released' })
      expect(stopped?.result_summary).toMatch(
        /^input: Stop working on the task now\. Write a short/,
      )
      expect(store().worker(worker.id)).toMatchObject({ state: 'stopped', end_reason: 'job done' })
      expect(await command('/stop nightly')).toBe('Loop nightly is already stopped.')

      // Resumed, the next worker gets that handoff; `now` kills it without one.
      expect(await command('/resume nightly')).toBe('Loop nightly resumed.')
      await waitFor(() => node.supervisor.size === 1, 'a new worker')
      const next = store().activeWorkers()[0] as WorkerRow
      const prompt = store().text(store().tasks(next.id)[0]?.prompt_ref as string)
      expect(prompt).toMatch(
        /Handoff from the previous iteration \(!input: released\):\ninput: Stop working on the task/,
      )
      expect(await command('/stop nightly now')).toBe('Loop nightly stopped.')
      await waitFor(() => node.supervisor.size === 0, 'the worker to be killed')
      await ended(next.id)
      expect(store().worker(next.id)).toMatchObject({
        state: 'stopped',
        end_reason: 'loop stopped',
      })
      expect(outcomes('nightly').filter(([, state]) => state === 'pending')).toHaveLength(1)
      expect(await command('/pause nobody')).toBe('Error: there is no loop named nobody')
    } finally {
      process.kill(h.conductor.master.pid as number, 'SIGCONT')
    }
  })

  it('interrupts an agent that cannot take input mid-task and resumes it for the handoff', async () => {
    await start()
    await h.allow(node, 'work-account', {
      ...loopPolicy({ adapters: ['claude-code'] }),
      account: { provider: 'claude-code' },
    })
    loops().start(
      {
        name: 'backlog',
        project: 'site',
        queue: { kind: 'list' },
        tasks: ['!echo started\n!sleep 60000'],
      },
      operator,
    )
    await waitFor(() => node.supervisor.size === 1, 'the worker')
    const [worker] = store().activeWorkers() as [WorkerRow]
    // Its session exists once it has said something: only then is there one to resume.
    await waitFor(
      () =>
        store()
          .events(worker.id)
          .some((event) => event.type === 'text'),
      'the task to be under way',
    )
    loops().stop('backlog', 'graceful', 'operator')
    await ended(worker.id)
    expect(store().worker(worker.id)).toMatchObject({ state: 'stopped', end_reason: 'job done' })
    expect(attempts('backlog')[0]).toMatchObject({ state: 'released', worker_id: worker.id })
    expect(attempts('backlog')[0]?.result_summary).toMatch(/^ok: Stop working on the task now\./)
  })

  it('kills a stopped worker that does not write its handoff in time', async () => {
    await start({ loopTiming: { stopGraceMs: 300 } })
    await h.allow(node, 'personal-account', loopPolicy())
    // This agent takes the request for a handoff and ignores it.
    loops().start(
      { name: 'backlog', project: 'site', queue: { kind: 'list' }, tasks: ['!sleep 60000'] },
      operator,
    )
    await waitFor(() => node.supervisor.size === 1, 'the worker')
    const [worker] = store().activeWorkers() as [WorkerRow]
    await waitFor(() => store().tasks(worker.id)[0]?.state === 'running', 'the task to run')
    loops().stop('backlog', 'graceful', 'operator')
    await ended(worker.id)
    expect(store().worker(worker.id)).toMatchObject({
      state: 'stopped',
      end_reason: 'no handoff in time',
    })
    expect(attempts('backlog')[0]).toMatchObject({
      state: 'released',
      result_summary: 'stopped by the operator before it finished',
    })
  })
})

describe('two loops on one queue (acceptance 16e)', () => {
  it('never run the same task', async () => {
    let data = ''
    // Both loops may hold a worker at once.
    const config = { continuous: { enabled: true, maxLoopWorkers: 2 } }
    await start({ config }, (dir) => {
      data = join(dir, 'issues.json')
      return { ghCommand: [process.execPath, STUB_GH, data] }
    })
    const issues = Array.from({ length: 6 }, (_, index) => ({
      number: index + 1,
      title: `issue ${index + 1}`,
      labels: [],
    }))
    writeFileSync(data, JSON.stringify({ repos: { 'example/site': issues } }))
    await h.allow(node, 'personal-account', {
      ...loopPolicy({ maxLoopWorkers: 2 }),
      account: { maxConcurrent: 4 },
    })
    const queue = { kind: 'issues' as const, repo: 'example/site' }
    loops().start({ name: 'one', project: 'site', queue }, operator)
    loops().start({ name: 'two', project: 'site', queue }, operator)
    await inState('one', 'idle')
    await inState('two', 'idle')
    const taken = [...attempts('one'), ...attempts('two')]
    expect(taken.map((task) => task.source_ref).sort()).toEqual(['1', '2', '3', '4', '5', '6'])
    expect(taken.every((task) => task.state === 'done')).toBe(true)
    // Both loops did part of the work.
    expect(attempts('one').length).toBeGreaterThan(0)
    expect(attempts('two').length).toBeGreaterThan(0)
  })

  it('releases the claim of a lost worker and does not take that worker back', async () => {
    await start({ loopTiming: { lostGraceMs: 0 } })
    await h.allow(node, 'personal-account', loopPolicy())
    const other = await h.addNode('beta')
    await h.allow(other, 'personal-account', loopPolicy())
    loops().start(
      {
        name: 'backlog',
        project: 'site',
        queue: { kind: 'list' },
        tasks: ['!sleep 3000\n!echo slept'],
      },
      operator,
    )
    const first = await underWay()
    const home = h.nodes.find((item) => item.id === first.node_id) as TestNode
    // Its node drops off the network while the worker keeps running there.
    const sessions = h.sessions(home.id)
    home.agent.dropConnection()
    await waitFor(
      () => outcomes('backlog').some(([, state]) => state === 'released'),
      'the claim to be released',
    )
    expect(attempts('backlog')[0]).toMatchObject({
      state: 'released',
      worker_id: first.id,
      result_summary: 'its worker was lost with its node',
    })
    expect(audit('worker.abandoned')).toEqual([
      { target: first.id, reason: 'its loop gave the task to another worker' },
    ])
    // The task runs again in another worker, and the node that returns is told to stop its copy.
    await h.nextSession(home, sessions)
    await inState('backlog', 'idle')
    expect(outcomes('backlog')).toEqual([
      ['!sleep 3000\n!echo slept', 'released'],
      ['!sleep 3000\n!echo slept', 'done'],
    ])
    expect(store().worker(first.id)?.state).toBe('stopped')
    await waitFor(() => home.supervisor.size === 0 && other.supervisor.size === 0, 'no worker left')
    expect(loop('backlog').failures).toBe(0)
  })
})

describe('a node that drops for a moment', () => {
  it('keeps its task: the worker is taken back and nothing runs twice', async () => {
    await start()
    await h.allow(node, 'personal-account', loopPolicy())
    loops().start(
      {
        name: 'backlog',
        project: 'site',
        queue: { kind: 'list' },
        tasks: ['!sleep 5000\n!echo slept'],
      },
      operator,
    )
    await underWay()
    const sessions = h.sessions(node.id)
    node.agent.dropConnection()
    await h.nextSession(node, sessions)
    // The task outlasts the reconnect even on a loaded machine, so the worker is taken back.
    await inState('backlog', 'idle', 20_000)
    expect(outcomes('backlog')).toEqual([['!sleep 5000\n!echo slept', 'done']])
    expect(audit('worker.reattached')).toHaveLength(1)
    expect(audit('worker.spawned')).toHaveLength(1)
  })
})

describe('stuck tasks (acceptance 16f)', () => {
  it('pauses after three failed iterations in a row and tells the operator', async () => {
    await start()
    await h.allow(node, 'personal-account', loopPolicy())
    loops().start(
      {
        name: 'backlog',
        project: 'site',
        queue: { kind: 'list' },
        tasks: ['!echo fine', '!fail the build is broken', '!echo never reached'],
      },
      operator,
    )
    await inState('backlog', 'paused')
    expect(outcomes('backlog')).toEqual([
      ['!echo fine', 'done'],
      ['!fail the build is broken', 'failed'],
      ['!fail the build is broken', 'failed'],
      ['!fail the build is broken', 'failed'],
      ['!fail the build is broken', 'pending'],
      ['!echo never reached', 'pending'],
    ])
    const notice = await h.heard(
      /^Loop backlog paused: 3 iterations in a row failed or changed nothing/,
    )
    expect(notice.text).toContain('Last: the build is broken')
    expect(notice.text).toContain('Continue with: resume backlog')
    expect(heardCount(/Loop backlog paused/)).toBe(1)
    await sleep(300)
    expect(audit('worker.spawned')).toHaveLength(4)

    // Resumed, it gets three more tries.
    loops().resume('backlog', operator)
    await waitFor(() => heardCount(/Loop backlog paused/) === 2, 'the second pause')
    expect(audit('worker.spawned')).toHaveLength(7)
  })

  it('counts an iteration that changed nothing: a checklist item left unchecked', async () => {
    await start()
    const root = join(realpathSync(h.dir), 'repo')
    mkdirSync(root)
    const plan = join(root, 'PLAN.md')
    writeFileSync(plan, '- [ ] !echo I did it, honestly\n')
    await h.allow(node, 'personal-account', loopPolicy({ fsRoots: [root] }))
    loops().start(
      {
        name: 'plan',
        project: 'site',
        queue: { kind: 'checklist', path: plan },
        node: 'alpha',
        scope: { fsRoots: [root] },
      },
      operator,
    )
    await inState('plan', 'paused')
    expect(outcomes('plan')).toEqual(Array(3).fill(['!echo I did it, honestly', 'released']))
    expect(attempts('plan')[0]?.result_summary).toBe(
      'it ended without checking its item off. I did it, honestly',
    )
    await h.heard(/^Loop plan paused: 3 iterations in a row failed or changed nothing/)
  })

  it('counts nothing as done when the checklist cannot be read after the task', async () => {
    await start()
    const root = join(realpathSync(h.dir), 'repo')
    mkdirSync(root)
    const plan = join(root, 'PLAN.md')
    writeFileSync(plan, '- [ ] !sleep 400\n')
    await h.allow(node, 'personal-account', loopPolicy({ fsRoots: [root] }))
    loops().start(
      {
        name: 'plan',
        project: 'site',
        queue: { kind: 'checklist', path: plan },
        node: 'alpha',
        scope: { fsRoots: [root] },
      },
      operator,
    )
    await underWay()
    // The file goes away while the task runs: whether its item was checked cannot be known.
    rmSync(plan)
    await inState('plan', 'paused')
    expect(outcomes('plan').filter(([, state]) => state === 'done')).toEqual([])
    expect(attempts('plan')[0]).toMatchObject({ state: 'released' })
    expect(attempts('plan')[0]?.result_summary).toMatch(/does not exist on this node/)
    await h.heard(/^Loop plan paused: .*does not exist on this node/)
  })
})

describe('the daily report (acceptance 16g)', () => {
  it('lists tasks done, failed, backoff time and usage; nothing on an idle day', async () => {
    await start()
    await h.allow(node, 'personal-account', loopPolicy())
    // The report is due in a minute or two, in the local time of the conductor.
    const due = new Date(Date.now() + 2 * MINUTE)
    const reportAt = `${String(due.getHours()).padStart(2, '0')}:${String(due.getMinutes()).padStart(2, '0')}`
    const resetAt = Date.now() + 3000
    loops().start(
      {
        name: 'backlog',
        project: 'site',
        queue: { kind: 'list' },
        account: 'personal-account',
        reportAt,
        tasks: ['!echo wrote the intro', `!limit ${resetAt}`, '!fail no network', '!echo x'],
      },
      operator,
    )
    await inState('backlog', 'paused', 15_000)
    h.surface.sent.length = 0
    h.advance(2 * MINUTE + 1000)
    const report = (await h.heard(/^Loop backlog \(site\), since /)).text
    expect(report).toMatch(/^Loop backlog \(site\), since \d{4}-\d\d-\d\d \d\d:\d\d UTC: paused$/m)
    expect(report).toContain(`Done: 2\n- !echo wrote the intro\n- !limit ${resetAt}\n`)
    expect(report).toContain(
      `Failed or skipped: 4\n- !limit ${resetAt}: the account reached its usage limit\n- !fail no network: no network\n`,
    )
    expect(report).toMatch(/^Time backing off: \d+ min$/m)
    // The attempt that hit the limit reported no usage.
    expect(report).toMatch(/^Usage: 5 task\(s\), 5 turn\(s\)$/m)
    expect(report).toMatch(/^Waiting on you: 3 iterations in a row failed .* \(resume backlog\)$/m)
    expect(report).toContain('Next: !fail no network; !echo x')

    // The next day nothing happened: no report, unless the operator asks for one.
    h.surface.sent.length = 0
    h.advance(24 * 60 * MINUTE)
    await sleep(400)
    expect(heardCount(/^Loop backlog \(site\)/)).toBe(0)
    const asked = await command('/loops report')
    expect(asked).toContain('Done: 0')
    expect(asked).toContain('Failed or skipped: 0')
  })
})

describe('policy and restarts (acceptance 16h)', () => {
  it('refuses a loop on a node whose policy has loops off, and records it', async () => {
    await start()
    await h.allow(node, 'personal-account')
    expect(await command('/loop start nightly --project site --queue list --node alpha')).toBe(
      'Error: no node can run this job. alpha: the policy of alpha does not allow loops',
    )
    expect(store().loops()).toEqual([])
    expect(audit('loop.refused')).toEqual([
      {
        target: 'nightly',
        rule: 'loops_disabled',
        message: 'no node can run this job. alpha: the policy of alpha does not allow loops',
      },
    ])
    // The node itself refuses to read a queue for a loop, whatever it is sent.
    const polled = await h.conductor.hub.instruct(node.id, {
      op: 'queue.poll',
      accountId: 'personal-account',
      scope: {},
      source: { kind: 'checklist', path: 'PLAN.md' },
    })
    expect(polled).toMatchObject({ ok: false, code: 'loops_disabled' })
  })

  it('refuses every loop while continuous mode is off', async () => {
    await start({ config: { continuous: { enabled: false } } })
    await h.allow(node, 'personal-account', loopPolicy())
    expect(await command('/loop start nightly --project site --queue list')).toBe(
      'Error: continuous mode is off (continuous.enabled)',
    )
    expect(audit('loop.refused')[0]).toMatchObject({ rule: 'continuous_disabled' })
  })

  it('a loop the master asks for waits for the operator where the policy says so', async () => {
    const said = (pattern: string) => `^New message from the operator:\\n[^\\n]*${pattern}`
    await start({
      master: [
        {
          match: said('keep working on the site'),
          do: [
            '!mcp loops_start {"name":"site","project":"site","queue":{"kind":"list"},"tasks":["!echo built"]}',
          ],
        },
        { match: said('carry on with the site'), do: ['!mcp loops_resume {"loop":"site"}'] },
      ],
    })
    await h.allow(node, 'personal-account', loopPolicy({ requireApprovalFor: ['loop_start'] }))
    await h.surface.say('keep working on the site')
    const ask = await h.heard(/^master wants to start the loop "site" on project site\./)
    expect(loop('site')).toMatchObject({ state: 'paused', approved_by: null })
    // The master cannot get around the approval by resuming the loop itself.
    await h.surface.say('carry on with the site')
    await h.heard(/loop site is waiting for the approval of the operator/)
    await sleep(200)
    expect(audit('worker.spawned')).toEqual([])
    // A stranger's press does nothing; the operator's starts the loop.
    expect(await h.surface.press(`ap:${ask.approvalId}:y`, 'stranger')).toBeUndefined()
    expect(loop('site').state).toBe('paused')
    expect(await h.surface.press(`ap:${ask.approvalId}:y`)).toBe('approved; loop site is running')
    await inState('site', 'idle')
    expect(outcomes('site')).toEqual([['!echo built', 'done']])
    expect(loop('site').approved_by).toEqual(expect.any(String))
    expect(audit('loop.approved')).toHaveLength(1)
  })

  it('survives a conductor restart: the task in flight ends, and the next ones start', async () => {
    await start()
    await h.allow(node, 'personal-account', loopPolicy())
    loops().start(
      {
        name: 'backlog',
        project: 'site',
        queue: { kind: 'list' },
        tasks: ['!sleep 1500\n!echo slept', '!echo after the restart'],
      },
      operator,
    )
    await waitFor(() => node.supervisor.size === 1, 'the first worker')
    const sessions = h.sessions(node.id)
    await h.restartConductor()
    await h.nextSession(node, sessions)
    expect(loop('backlog').state).toBe('running')
    await inState('backlog', 'idle')
    expect(outcomes('backlog')).toEqual([
      ['!sleep 1500\n!echo slept', 'done'],
      ['!echo after the restart', 'done'],
    ])
    expect(audit('worker.spawned')).toHaveLength(2)
  })
})

import { afterEach, describe, expect, it } from 'vitest'
import type { Actor } from '../src/capabilities.js'
import { Harness, openLink, type TestNode, waitFor } from './harness.js'

let h: Harness
afterEach(() => h?.close())

const master: Actor = { kind: 'master', name: 'master' }
const HOUR = 60 * 60_000

/** Two machines: only `work-pc` holds the work account, as only a work computer reaches work mail. */
async function start(): Promise<{ work: TestNode; home: TestNode }> {
  h = await Harness.start()
  const work = await h.addNode('work-pc')
  await h.allow(work, 'work-account')
  const home = await h.addNode('home')
  await h.allow(home, 'personal-account')
  await h.pair()
  await h.heard(/Paired/)
  return { work, home }
}

function call(tool: string, args: object) {
  const result = h.conductor.capabilities.call(master, tool, args)
  if (result.isError) throw new Error(result.text)
  return JSON.parse(result.text)
}

async function command(text: string): Promise<string> {
  const id = await h.surface.say(text)
  const reply = await waitFor(
    () => h.surface.sent.find((message) => message.replyTo === id),
    `an answer to ${text}`,
  )
  return reply.text
}

const task = (seq = 1) => h.conductor.store.scheduledTaskBySeq(seq)
const attempts = (seq = 1) => h.conductor.store.scheduledAttempts(task(seq)?.id ?? '')

describe('scheduled tasks (acceptance 37)', () => {
  it('finds the capable node, waits while it is offline, retries every hour and records how it was solved', async () => {
    const { work } = await start()
    await work.agent.stop()
    await waitFor(() => !h.conductor.hub.isOnline(work.id), 'work-pc to go offline')

    // (a) No node named: the conductor asks every node and only work-pc can do it.
    const scheduled = call('tasks_schedule', {
      title: 'Update the hours sheet',
      prompt: '!echo hours sheet updated through the work mail',
      account: 'work-account',
    })
    expect(scheduled).toMatchObject({ task: 's1', state: 'waiting', capable: ['work-pc'] })
    // (b) The first attempt is recorded at once, with the node and why it failed.
    expect(attempts()).toEqual([
      expect.objectContaining({ n: 1, node: 'work-pc', outcome: 'waiting' }),
    ])
    expect(attempts()[0]?.reason).toMatch(/work-pc.*offline/)

    // Nothing changes before the hour is up: no new attempt row.
    h.conductor.scheduled.tick()
    expect(attempts()).toHaveLength(1)
    h.advance(HOUR)
    await waitFor(() => attempts().length === 2, 'the hourly attempt')
    expect(task()).toMatchObject({ state: 'waiting', attempts: 2 })
    expect(task()?.next_attempt_at).toBeGreaterThan(h.conductor.store.now() + HOUR - 60_000)
    const listed = await command('/tasks')
    expect(listed).toMatch(
      /s1 waiting: Update the hours sheet \(2 attempt\(s\), node work-pc; .*offline/,
    )

    // (c) The node comes back: the task starts there without waiting for the next hour.
    work.agent.start()
    await waitFor(() => task()?.state === 'done', 'the task to be done', 10_000)
    const done = task()
    expect(done?.solution).toMatch(/hours sheet updated through the work mail/)
    expect(attempts()).toHaveLength(3)
    expect(attempts()[2]).toMatchObject({ n: 3, node: 'work-pc', outcome: 'done' })
    const thread = h.conductor.store.thread(done?.thread_id ?? '')
    expect(thread).toMatchObject({ state: 'done' })
    expect(h.conductor.store.threadWorkers(thread?.id ?? '')[0]?.account_id).toBe('work-account')

    // (d) Kept and visible: the history and how it ended, from chat and from the master.
    const shown = await command('/tasks s1')
    expect(shown).toMatch(/#1 .* work-pc: waiting \(.*offline/)
    expect(shown).toMatch(/#3 .* work-pc: done/)
    expect(shown).toMatch(/How it was solved: .*hours sheet updated/)
    const status = call('tasks_status', { task: 's1' })
    expect(status).toMatchObject({ state: 'done', attempts: 3, responsible: 'work-pc' })
    expect(status.history.map((a: { outcome: string }) => a.outcome)).toEqual([
      'waiting',
      'waiting',
      'done',
    ])
    const actions = h.conductor.store.auditRows({ action: 'scheduled.%', limit: 10 })
    expect(actions.map((row) => row.action).sort()).toEqual([
      'scheduled.created',
      'scheduled.done',
      'scheduled.started',
    ])
  })

  it('refuses a task no node could ever do, and keeps one per message', async () => {
    await start()
    expect(() =>
      call('tasks_schedule', { title: 'x', prompt: '!echo x', account: 'nobody-account' }),
    ).toThrow(/no node can do this/)
    expect(() =>
      call('tasks_schedule', {
        title: 'x',
        prompt: '!echo x',
        node: 'home',
        account: 'work-account',
      }),
    ).toThrow(/no node can do this/)
    expect(h.conductor.store.scheduledTasks()).toEqual([])

    const once: Actor = { ...master, messageId: 'msg-1' }
    const args = { title: 'Report', prompt: '!sleep 60000', node: 'home' }
    const first = h.conductor.capabilities.call(once, 'tasks_schedule', args)
    const again = h.conductor.capabilities.call(once, 'tasks_schedule', args)
    expect(JSON.parse(again.text).task).toBe(JSON.parse(first.text).task)
    expect(h.conductor.store.scheduledTasks()).toHaveLength(1)
    expect(task()).toMatchObject({ state: 'running', node: 'home' })

    // Cancelling stops the running thread and the task.
    expect(await command('/task cancel s1')).toBe('s1 is cancelled.')
    expect(task()).toMatchObject({ state: 'cancelled' })
    expect(h.conductor.store.thread(task()?.thread_id ?? '')?.state).toBe('stopped')
    expect(attempts()[0]).toMatchObject({ outcome: 'stopped' })
    expect(await command('/task cancel s1')).toBe('s1 has already ended: cancelled.')
  })

  it('a failed run waits for the next attempt, and the task gives up after its last one', async () => {
    const { home } = await start()
    call('tasks_schedule', {
      title: 'Fragile',
      prompt: '!fail the sheet is locked',
      node: 'home',
      maxAttempts: 2,
    })
    await waitFor(() => task()?.state === 'waiting', 'the first run to fail')
    expect(attempts()[0]).toMatchObject({ n: 1, node: 'home', outcome: 'failed' })
    expect(attempts()[0]?.reason).toMatch(/the sheet is locked/)
    // A failed run is not retried before its hour, even though the node is free.
    h.conductor.scheduled.tick()
    expect(attempts()).toHaveLength(1)
    // The failed worker has ended for the conductor, or a slow machine still counts it at the retry.
    await waitFor(
      () => h.conductor.store.activeWorkers({ nodeId: home.id }).length === 0,
      'the node to be free',
    )
    h.advance(HOUR)
    await waitFor(() => task()?.state === 'failed', 'the task to give up')
    expect(attempts().map((a) => a.outcome)).toEqual(['failed', 'failed'])
    await h.heard(/Scheduled task s1 \(Fragile\) gave up after 2 attempt\(s\).*the sheet is locked/)
  })

  it('follows a thread the master runs again, instead of cancelling the task or starting it twice', async () => {
    await start()
    call('tasks_schedule', { title: 'Long', prompt: '!sleep 60000', node: 'home' })
    const first = h.conductor.store.thread(task()?.thread_id ?? '')
    expect(first).toBeDefined()
    const tag = h.conductor.threads.tag(first as NonNullable<typeof first>)
    const again = call('threads_restart', { thread: tag })
    h.conductor.scheduled.tick()
    expect(task()).toMatchObject({ state: 'running', attempts: 2 })
    expect(h.conductor.store.thread(task()?.thread_id ?? '')?.id).not.toBe(first?.id)
    expect(
      h.conductor.threads.tag(h.conductor.store.thread(task()?.thread_id ?? '') as never),
    ).toBe(again.thread)
    expect(attempts().map((a) => a.outcome)).toEqual(['stopped', 'started'])
    expect(attempts()[0]?.reason).toMatch(/run again as/)
    // Ticking again changes nothing: the new thread is the task's.
    h.conductor.scheduled.tick()
    expect(attempts()).toHaveLength(2)
  })

  it('a failed run that is run again by hand is not started a second time at its hour', async () => {
    await start()
    call('tasks_schedule', { title: 'Fragile', prompt: '!fail locked', node: 'home' })
    await waitFor(() => task()?.state === 'waiting', 'the first run to fail')
    const failed = h.conductor.store.thread(task()?.thread_id ?? '') as NonNullable<
      ReturnType<typeof h.conductor.store.thread>
    >
    call('threads_restart', { thread: h.conductor.threads.tag(failed) })
    h.conductor.scheduled.tick()
    expect(task()).toMatchObject({ state: 'running', attempts: 2 })
    expect(attempts().map((a) => a.outcome)).toEqual(['failed', 'started'])
  })
})

/** Signs in to the web UI through the chat's `/web` link. */
async function webSession() {
  const reply = await command('/web')
  const opened = await openLink(/(http:\/\/\S+)/.exec(reply)?.[1] as string)
  const cookie = (opened.headers.get('set-cookie') ?? '').split(';')[0] as string
  const url = (path: string) => `${h.conductor.web.url}${path}`
  const { csrf } = (await (await fetch(url('/api/settings'), { headers: { cookie } })).json()) as {
    csrf: string
  }
  const get = async (path: string) => {
    const res = await fetch(url(path), { headers: { cookie } })
    expect(res.status).toBe(200)
    return res.text()
  }
  return { url, cookie, csrf, get }
}

describe('the web view of scheduled tasks (acceptance 37, docs/mockups-clean scheduled*.html)', () => {
  it('lists tasks, shows why only one node can do one and its attempts, cancels it, and shows how a done one was solved', async () => {
    const { work } = await start()
    const web = await webSession()
    // scheduled-empty.html, and the rail entry on every page.
    const none = await web.get('/scheduled')
    expect(none).toContain('Nothing scheduled')
    expect(none).toMatch(/href="\/scheduled" aria-current="page"/)

    await work.agent.stop()
    await waitFor(() => !h.conductor.hub.isOnline(work.id), 'work-pc to go offline')
    call('tasks_schedule', {
      title: 'Update the hours sheet',
      prompt: '!echo hours sheet updated',
      account: 'work-account',
    })
    // scheduled.html: state, node, attempts and the last reason, with the state filter.
    const list = await web.get('/scheduled')
    expect(list).toContain('href="/scheduled/s1"')
    expect(list).toContain('Update the hours sheet')
    expect(list).toContain('Waiting for a node')
    expect(list).toContain('1 of 168')
    expect(list).toMatch(/work-pc.*offline/)
    expect(await web.get('/scheduled?state=done')).toContain('No tasks match')
    expect(await web.get('/scheduled?node=home')).toContain('No tasks match')
    expect(await web.get('/scheduled?node=work-pc')).toContain('href="/scheduled/s1"')

    // scheduled-task.html: why only work-pc, node by node, and every attempt.
    const one = await web.get('/scheduled/s1')
    expect(one).toContain('Waiting for work-pc')
    expect(one).toContain('Why only work-pc')
    expect(one).toMatch(/<span class="list__t">home<\/span><span class="list__s">[^<]*work-account/)
    expect(one).toContain('Policy and account allow it')
    expect(one).toContain('Not taken')
    expect(one).toContain('action="/api/scheduled/s1/cancel"')

    // Cancel through the plain form: back to the page, the task cancelled and audited.
    const res = await fetch(web.url('/api/scheduled/s1/cancel'), {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie: web.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: web.csrf, back: '/scheduled/s1' }).toString(),
    })
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/scheduled/s1')
    expect(task(1)?.state).toBe('cancelled')
    expect(h.conductor.store.auditRows({ action: 'scheduled.cancelled' })).toHaveLength(1)
    const cancelled = await web.get('/scheduled/s1')
    expect(cancelled).toContain('Cancelled')
    expect(cancelled).not.toContain('/cancel"')
    // A forged form is refused and changes nothing.
    const forged = await fetch(web.url('/api/scheduled/s2/cancel'), {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie: web.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: 'forged', back: '/scheduled' }).toString(),
    })
    expect(forged.status).toBe(403)

    // scheduled-done.html: how it was solved, by which node, and a link to its chat.
    call('tasks_schedule', { title: 'Report', prompt: '!echo report sent', node: 'home' })
    await waitFor(() => task(2)?.state === 'done', 'the second task to be done', 10_000)
    const done = await web.get('/scheduled/s2')
    expect(done).toContain('How it was solved')
    expect(done).toContain('report sent')
    expect(done).toMatch(/Done by<\/dt><dd>.*home/)
    expect(done).toMatch(/href="\/chats\/task\/t\d+"/)
    expect(
      await (await fetch(web.url('/scheduled/s99'), { headers: { cookie: web.cookie } })).status,
    ).toBe(404)
  })
})

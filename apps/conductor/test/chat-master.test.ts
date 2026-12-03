import { afterEach, describe, expect, it } from 'vitest'
import type { Actor } from '../src/capabilities.js'
import type { ThreadRow } from '../src/store.js'
import { Harness, sleep, type TestNode, waitFor } from './harness.js'

/**
 * What the stub master does for each kind of plain-language request. Patterns look only at the
 * new message (the first line after the heading), not at the conversation history below it.
 */
const said = (pattern: string) => `^New message from the operator:\\n[^\\n]*${pattern}`
const scenario = [
  {
    match: said('nightly report'),
    do: [
      '!mcp threads_open {"title":"Nightly report","prompt":"!echo report ready"}',
      '!echo Started the nightly report.',
    ],
  },
  {
    match: said('long job (\\w+)'),
    do: [
      '!mcp threads_open {"title":"Long job $1","prompt":"!echo working on $1\\n!sleep 3000\\n!echo finished $1"}',
      '!echo Started $1.',
    ],
  },
  {
    match: said('wait for input (\\w+)'),
    do: ['!mcp threads_open {"title":"Input $1","prompt":"!input"}', '!echo Opened $1.'],
  },
  {
    match: said('then fail, tell (t\\d+): ([^\\n]+)'),
    do: ['!mcp threads_route {"thread":"$1","message":"$2"}', '!crash'],
  },
  {
    match: said('then hang, tell (t\\d+): ([^\\n]+)'),
    do: ['!mcp threads_route {"thread":"$1","message":"$2"}', '!hang'],
  },
  {
    match: said('tell (t\\d+): ([^\\n]+)'),
    do: ['!mcp threads_route {"thread":"$1","message":"$2"}'],
  },
  { match: said('stop (t\\d+)'), do: ['!mcp threads_stop {"thread":"$1","now":true}'] },
  { match: said('what is running'), do: ['!mcp threads_status {}'] },
  {
    match: said('broken build'),
    do: [
      '!mcp threads_open {"title":"Build","prompt":"!fail the build is broken"}',
      '!echo On it.',
    ],
  },
  { match: said('please hang'), do: ['!hang'] },
  { match: said('limit until (\\d+)'), do: ['!limit $1'] },
  { match: said('slow answer'), do: ['!sleep 700', '!echo slow answer ready'] },
  { match: said('crash the step'), do: ['!crash'] },
]

let h: Harness
let node: TestNode
afterEach(() => h?.close())

async function start(options: Parameters<typeof Harness.start>[0] = {}): Promise<void> {
  h = await Harness.start({ master: scenario, ...options })
  node = await h.addNode('alpha')
  await h.allow(node, 'personal-account', {
    account: { maxConcurrent: 8 },
    policy: { master: { spawnWorkers: true, maxWorkers: 8, adapters: ['fake'] } },
  })
  await h.pair()
  await h.heard(/Paired/)
  h.surface.sent.length = 0
}

const audit = (action: string): Record<string, unknown>[] =>
  h.conductor.store.auditRows({ action, limit: 100 }).map((row) => ({
    actor: row.actor,
    target: row.target,
    ...(JSON.parse(row.detail_json) as Record<string, unknown>),
  }))

/** Sends a command and returns the answer the conductor writes in reply to it. */
async function command(text: string): Promise<string> {
  const id = await h.surface.say(text)
  return (await waitFor(() => h.surface.sent.find((m) => m.replyTo === id), text)).text
}

const incoming = () =>
  h.conductor.store.db
    .prepare("SELECT * FROM chat_messages WHERE direction = 'in' ORDER BY rowid")
    .all() as {
    id: string
    state: string
    thread_id: string | null
    acked_at: number | null
    received_at: number
  }[]
const replies = (pattern: RegExp) => h.surface.sent.filter((message) => pattern.test(message.text))
const threads = () => h.conductor.store.threads().sort((a, b) => a.seq - b.seq)

describe('the master (acceptance 4)', () => {
  it('turns a plain-language request into a thread; a worker does it and the result comes back', async () => {
    // A long acknowledgement window, so that the last check below does not depend on speed.
    await start({ chatTiming: { ackMs: 8000 } })
    await h.surface.say('Please run the nightly report for me')

    const reply = await h.heard(/Started the nightly report/)
    expect(reply).toMatchObject({
      chatRef: 'chat-operator',
      replyTo: expect.stringMatching(/^in-/),
    })
    const done = await h.heard(/^\[t1\] done: report ready$/)
    expect(done.chatRef).toBe('chat-operator')

    const [thread] = threads()
    expect(thread).toMatchObject({
      seq: 1,
      title: 'Nightly report',
      state: 'done',
      result_summary: 'report ready',
    })
    await waitFor(() => node.supervisor.size === 0, 'the node to clean up')
    const worker = await waitFor(
      () =>
        h.conductor.store.threadWorkers(thread?.id as string).find((w) => w.state === 'stopped'),
      'the worker to end',
    )
    // No per-worker setup: the master named a task, the conductor did the rest.
    expect(worker).toMatchObject({ spawned_by: 'master', account_id: 'personal-account' })
    expect(incoming()[0]).toMatchObject({ state: 'triaged', thread_id: thread?.id })
    expect(audit('thread.opened')[0]).toMatchObject({ actor: 'master', title: 'Nightly report' })
    // No receipt was needed: the master answered inside the acknowledgement window.
    expect(replies(/Received\. Working on it/)).toEqual([])
  })

  it('answers a status question itself, without a thread', async () => {
    await start()
    await h.surface.say('what is running right now?')
    const reply = await h.heard(/^\[\]$/)
    expect(reply.text).toBe('[]')
    expect(threads()).toEqual([])
  })

  it('says so when no master is configured, instead of staying silent', async () => {
    h = await Harness.start()
    await h.pair()
    await h.surface.say('do something')
    await h.heard(/No master is configured/)
    expect(incoming()[0]).toMatchObject({ state: 'triaged' })
  })
})

describe('operators', () => {
  it('ignores everyone else: no reply, no row, no effect (acceptance 9)', async () => {
    await start()
    const before = h.conductor.store.auditRows({ limit: 1 })[0]?.id
    await h.surface.say('Please run the nightly report for me', { userId: 'stranger' })
    await h.surface.say('/pair wrong-code', { userId: 'stranger' })
    expect(await h.surface.press('ap:anything:y', 'stranger')).toBeUndefined()
    await sleep(500)
    expect(h.surface.sent).toEqual([])
    expect(incoming()).toEqual([])
    expect(threads()).toEqual([])
    expect(h.conductor.store.auditRows({ limit: 1 })[0]?.id).toBe(before)
  })

  it('pairs with a one-time code that expires and burns after wrong guesses', async () => {
    h = await Harness.start()
    const { chat, store } = h.conductor
    const expired = chat.createPairingCode()
    h.advance(5 * 60_000 + 1)
    await h.surface.say(`/pair ${expired}`, { userId: 'late' })
    expect(store.operators()).toEqual([])

    const code = chat.createPairingCode()
    await h.surface.say(`/pair ${code}`, { userId: 'first' })
    await waitFor(() => store.operators().length === 1, 'pairing')
    await h.heard(/Paired/)
    // The same code again, from someone else.
    await h.surface.say(`/pair ${code}`, { userId: 'second' })
    expect(store.operators().map((operator) => operator.chat_user_id)).toEqual(['first'])

    const guessed = chat.createPairingCode()
    for (let attempt = 0; attempt < 5; attempt++) {
      await h.surface.say('/pair nope', { userId: 'guesser' })
    }
    await h.surface.say(`/pair ${guessed}`, { userId: 'guesser' })
    expect(store.operators()).toHaveLength(1)
    expect(store.auditRows({ action: 'operator.pair_failed' })).toHaveLength(5)
  })
})

describe('the master chat never blocks (acceptance 18)', () => {
  it('(a) with three long threads running, a new message is acknowledged and triaged at once', async () => {
    await start()
    for (const name of ['one', 'two', 'three']) await h.surface.say(`start long job ${name}`)
    await waitFor(
      () => threads().filter((thread) => thread.state === 'running').length === 3,
      'three threads',
    )
    await waitFor(() => node.supervisor.size === 3, 'three workers')

    const asked = Date.now()
    const id = await h.surface.say('what is running now?')
    const answers = () => h.surface.sent.filter((message) => message.replyTo === id)
    // The first thing the operator hears is the answer itself or, on a slow machine, a receipt.
    await waitFor(() => answers()[0], 'an acknowledgement of the new message')
    // PLAN 5.0 allows five seconds; this must hold in real time, not with a fake clock.
    expect(Date.now() - asked).toBeLessThan(5000)
    const reply = await waitFor(
      () => answers().find((message) => message.text.startsWith('[')),
      'the answer to the new message',
    )
    expect(JSON.parse(reply.text).map((item: { thread: string }) => item.thread)).toEqual([
      't1',
      't2',
      't3',
    ])
    // None of the three had finished: the answer did not wait for them.
    expect(threads().every((thread) => thread.state === 'running')).toBe(true)
    await h.heard(/\[t3\] done: finished three/)
  })

  it('(b) a master that hangs: the receipt still comes, the step is cut off, a thread handles it', async () => {
    await start({ masterTiming: { triageTimeoutMs: 2500 } })
    const asked = Date.now()
    const id = await h.surface.say('please hang on this one')
    const receipt = await h.heard(/^Received\. Working on it\.$/)
    expect(Date.now() - asked).toBeLessThan(5000)
    expect(receipt.replyTo).toBe(id)

    const fallback = await h.heard(/The master took too long\. I opened t1 for it/)
    expect(Date.now() - asked).toBeGreaterThanOrEqual(2400)
    // Cut off at the hard timeout, not whenever the master gives up (slack for slow runners).
    expect(Date.now() - asked).toBeLessThan(2500 + 2500)
    expect(fallback.replyTo).toBe(id)
    // The raw message became the task of a thread, and the thread ran.
    await h.heard(/\[t1\] done: ok: please hang on this one/)
    expect(threads()[0]).toMatchObject({ state: 'done' })
    expect(audit('master.triage_timeout')).toHaveLength(1)
    expect(incoming()[0]).toMatchObject({ state: 'triaged' })
    // The master is still there for the next message.
    await h.surface.say('what is running?')
    await h.heard(/^\[\]$/)
  })

  it('(c) follow-ups reach the right thread, and stopping one leaves the others alone', async () => {
    await start()
    // One at a time, so the thread numbers are known.
    await h.surface.say('wait for input alpha')
    await h.heard(/Opened alpha/)
    await h.surface.say('wait for input beta')
    await waitFor(() => node.supervisor.size === 2, 'two workers')
    await waitFor(
      () => threads().every((thread) => thread.state === 'running'),
      'two running threads',
    )

    // A correction for the second thread only.
    await h.surface.say('tell t2: use the blue one')
    await h.heard(/\[t2\] done: input: use the blue one/)
    expect(threads()[0]).toMatchObject({ seq: 1, state: 'running' })

    // "Stop that" names a thread: only that one stops.
    await h.surface.say('start long job gamma')
    await waitFor(
      () => threads().some((thread) => thread.seq === 3 && thread.state === 'running'),
      't3',
    )
    await h.surface.say('stop t1')
    await h.heard(/\[t1\] stopped/)
    expect(threads().map((thread) => thread.state)).toEqual(['stopped', 'done', 'running'])
    await h.heard(/\[t3\] done: finished gamma/)
    expect(audit('thread.routed')).toHaveLength(1)
  })

  it('(d) a thread reports its start, its progress and its end, and a failed one says why', async () => {
    await start({ config: { notifications: { level: 'all' }, chat: { progressSeconds: 0 } } })
    await h.surface.say('start long job delta')
    await h.heard(/\[t1\] started on alpha under personal-account: Long job delta/)
    await h.heard(/\[t1\] working on delta/)
    await h.heard(/\[t1\] done: finished delta/)

    await h.surface.say('the broken build needs a look')
    await h.heard(/\[t2\] failed: the build is broken/)
    expect(threads()[1]).toMatchObject({ state: 'failed', note: 'the build is broken' })
  })

  it('(d) a thread that waits on the operator again after it resumed says so again', async () => {
    await start()
    const threads = h.conductor.threads
    threads.judge = () => ({ state: 'waiting', note: 'a write waits for a route' })
    expect(await command('/run "!echo first part"')).toBe('t1 running')
    const held = await h.heard(
      /^\[t1\] done so far: first part\nStill open: a write waits for a route/,
    )
    const thread = () => h.conductor.store.threads(['waiting_owner'])[0] as ThreadRow
    await waitFor(() => thread(), 'the thread to wait')
    await waitFor(() => h.conductor.store.activeWorkers().length === 0, 'its worker to end')
    // The operator answers in reply to it: the thread goes on, without the master.
    const answer = await h.surface.say('!echo second part', { replyTo: held.messageId })
    await waitFor(() => h.surface.sent.find((m) => m.replyTo === answer), 'the answer')
    expect(h.surface.sent.find((m) => m.replyTo === answer)?.text).toBe('t1 continues with this.')
    await h.heard(/^\[t1\] done so far: second part\nStill open: a write waits for a route/)
    await waitFor(() => h.conductor.store.activeWorkers().length === 0, 'its worker to end')
    expect(threads.resume(thread(), '!echo third part')).toBe(true)
    await h.heard(/^\[t1\] done so far: third part\nStill open: a write waits for a route/)
  })

  it('(d) a flapping node is reported once, not on every drop', async () => {
    await start({ config: { notifications: { level: 'all' } } })
    await h.surface.say('start long job echo')
    await h.heard(/\[t1\] working on echo/)
    for (let drop = 0; drop < 3; drop++) {
      const sessions = h.sessions(node.id)
      node.agent.dropConnection()
      await h.nextSession(node, sessions)
    }
    await h.heard(/\[t1\] done: finished echo/)
    expect(h.surface.texts().filter((text) => /went offline/.test(text))).toHaveLength(1)
  })

  it('(d) with notifications at "blockers", only failures get through', async () => {
    await start({ config: { notifications: { level: 'blockers' } } })
    await h.surface.say('Please run the nightly report')
    await h.heard(/Started the nightly report/)
    await h.surface.say('the broken build needs a look')
    await h.heard(/\[t2\] failed: the build is broken/)
    await waitFor(() => threads()[0]?.state === 'done', 'the first thread')
    expect(replies(/\[t1\]/)).toEqual([])
  })

  it('(e) killing the master while messages arrive loses nothing and repeats nothing', async () => {
    await start({ masterTiming: { triageTimeoutMs: 8000 } })
    const names = ['one', 'two', 'three', 'four', 'five', 'six']
    const kill = async () => {
      // Wait for a live master: right after a kill there is none for a moment.
      const pid = await waitFor(() => h.conductor.master.pid, 'a master process')
      process.kill(pid, 'SIGKILL')
    }
    for (const [index, name] of names.entries()) {
      await h.surface.say(`start long job ${name}`)
      // Twice, at different points of the conversation, the master dies.
      if (index === 1 || index === 3) {
        await sleep(60)
        await kill()
      }
    }
    await waitFor(
      () => incoming().every((row) => row.state === 'triaged'),
      'every message to be handled',
      20_000,
    )

    // Every message has exactly one answer, sent once, and exactly one thread.
    const rows = incoming()
    expect(rows).toHaveLength(names.length)
    await waitFor(
      () => replies(/^Started \w+\.$/).length === names.length,
      'every reply to be sent',
    )
    expect(
      replies(/^Started \w+\.$/)
        .map((message) => message.text)
        .sort(),
    ).toEqual(names.map((name) => `Started ${name}.`).sort())
    expect(
      threads()
        .map((thread) => thread.title)
        .sort(),
    ).toEqual(names.map((name) => `Long job ${name}`).sort())
    expect(new Set(rows.map((row) => row.thread_id)).size).toBe(names.length)
    expect(audit('master.restarted').length).toBeGreaterThanOrEqual(2)
    // The workers never noticed: each thread finishes with its own result.
    for (const name of names) await h.heard(new RegExp(`done: finished ${name}`), 15_000)
    expect(h.conductor.store.master().restarts).toBeGreaterThanOrEqual(2)
  })

  it('(e) a conductor restart picks up unanswered messages and unsent replies', async () => {
    await start()
    const id = await h.surface.say('give me the slow answer')
    await sleep(150)
    // Stopped in the middle of the triage step: the message is stored, the answer is not.
    expect(incoming()[0]).toMatchObject({ state: 'received' })
    await h.restartConductor()
    const reply = await h.heard(/slow answer ready/)
    expect(reply.replyTo).toBe(id)
    expect(replies(/slow answer ready/)).toHaveLength(1)
    expect(incoming()).toHaveLength(1)
    expect(incoming()[0]).toMatchObject({ state: 'triaged' })
  })

  it('(e) a conductor restart with threads running re-attaches their workers and repeats nothing', async () => {
    await start()
    for (const name of ['one', 'two']) await h.surface.say(`start long job ${name}`)
    await waitFor(
      () => threads().length === 2 && h.conductor.store.activeWorkers().length === 2,
      'both threads to run',
    )
    const before = threads().map((thread) => h.conductor.store.threadWorkers(thread.id))
    expect(before.map((workers) => workers.length)).toEqual([1, 1])
    const id = await h.surface.say('give me the slow answer')
    await sleep(150)
    await h.restartConductor()

    const reply = await h.heard(/slow answer ready/)
    expect(reply.replyTo).toBe(id)
    for (const name of ['one', 'two']) await h.heard(new RegExp(`done: finished ${name}`), 15_000)
    await waitFor(() => incoming().every((row) => row.state === 'triaged'), 'every message handled')
    // The same worker finished each thread: re-attached, not started again.
    expect(threads().map((thread) => h.conductor.store.threadWorkers(thread.id))).toEqual(
      before.map((workers) => [expect.objectContaining({ id: workers[0]?.id })]),
    )
    // Exactly once each: no message, reply or result lost or repeated.
    expect(incoming()).toHaveLength(3)
    expect(threads()).toHaveLength(2)
    expect(replies(/slow answer ready/)).toHaveLength(1)
    for (const name of ['one', 'two']) {
      expect(replies(new RegExp(`^Started ${name}\\.$`))).toHaveLength(1)
      expect(replies(new RegExp(`done: finished ${name}`))).toHaveLength(1)
    }
  })

  it('(f) a master that stops reporting is replaced, and the chat keeps answering meanwhile', async () => {
    await start({ masterTiming: { heartbeatTimeoutMs: 3000, triageTimeoutMs: 8000 } })
    const hung = await waitFor(() => h.conductor.master.pid, 'a master process')
    process.kill(hung, 'SIGSTOP')
    const asked = Date.now()
    await h.surface.say('Please run the nightly report')
    await h.heard(/^Received\. Working on it\.$/)
    expect(Date.now() - asked).toBeLessThan(5000)
    // The command layer does not need the master.
    expect(await command('/nodes')).toContain('alpha: online')
    expect(await command('/threads')).toBeTruthy()
    expect(audit('master.restarted')).toEqual([])

    await waitFor(() => audit('master.hung').length === 1, 'the supervisor to notice')
    await waitFor(
      () => h.conductor.master.pid !== hung && h.conductor.master.available,
      'a new master',
    )
    await h.heard(/Started the nightly report/)
    await h.heard(/\[t1\] done: report ready/)
    expect(audit('master.restarted')).toHaveLength(1)
  })

  it('(g) at its usage limit the chat still acknowledges, and triage resumes at the reset', async () => {
    await start()
    // Long enough that the receipts and a command finish inside it on a loaded machine (the
    // reset is floored to whole seconds, so a short window can end before the checks).
    const until = Date.now() + 4000
    await h.surface.say(`limit until ${until}`)
    const notice = await h.heard(/The master is unavailable until \d\d:\d\d UTC \(usage limit\)/)
    expect(notice.text).toContain('your messages wait')
    // Providers report the reset in whole seconds.
    const reset = Math.floor(until / 1000) * 1000
    expect(h.conductor.store.master()).toMatchObject({ state: 'limited', unavailable_until: reset })
    expect(h.conductor.accounts.get('master-account')).toMatchObject({ health: 'limited' })

    // A message during the limit: acknowledged at once, answered after the reset.
    const asked = Date.now()
    await h.surface.say('Please run the nightly report')
    await waitFor(() => replies(/^Received\. Working on it\.$/).length === 2, 'both receipts')
    expect(Date.now() - asked).toBeLessThan(5000)
    expect(incoming().map((row) => row.state)).toEqual(['received', 'received'])
    // The command layer answers during the limit.
    expect(await command('/nodes')).toContain('alpha: online')
    expect(h.conductor.store.master()).toMatchObject({ state: 'limited' })

    await h.heard(/the limit has reset/)
    await h.heard(/Started the nightly report/)
    expect(Date.now()).toBeGreaterThanOrEqual(reset)
    // Told once, not per message and not per retry.
    expect(replies(/The master is unavailable/)).toHaveLength(1)
    expect(incoming().every((row) => row.state === 'triaged')).toBe(true)
  })

  it('a message the master keeps dying on is handled in a thread, and the rest go on', async () => {
    await start({ masterTiming: { triageTimeoutMs: 60_000 } })
    await h.surface.say('please hang')
    for (let crash = 0; crash < 3; crash++) {
      // Killed while the message is in flight, as a message that crashes the master would.
      await waitFor(
        () => (h.conductor.master as unknown as { inflight: Map<string, unknown> }).inflight.size,
        'the message in flight',
      )
      const pid = await waitFor(() => h.conductor.master.pid, 'a master process')
      process.kill(pid, 'SIGKILL')
      // Until its exit is handled the dead master still holds the message: killing it twice
      // would count one crash, as happened on a loaded machine.
      await waitFor(() => h.conductor.master.pid !== pid, 'the killed master to exit')
    }
    await h.heard(/The master could not handle this message\. I opened t1 for it/)
    await h.surface.say('what is running?')
    await h.heard(/^\[/)
  })

  it('survives sends to a master whose channel just closed', async () => {
    await start()
    await waitFor(() => h.conductor.master.pid, 'a master process')
    const child = (
      h.conductor.master as unknown as { child: import('node:child_process').ChildProcess }
    ).child
    // What `send` does on a closed channel, more than once before the exit is seen: an
    // unheard second one would end the conductor.
    for (let send = 0; send < 2; send++) {
      child.emit(
        'error',
        Object.assign(new Error('channel closed'), { code: 'ERR_IPC_CHANNEL_CLOSED' }),
      )
    }
    await h.surface.say('what is running?')
    await h.heard(/^\[/)
  })

  it('a follow-up the master delivered before its step failed is not run again as a new task', async () => {
    await start({ masterTiming: { triageTimeoutMs: 60_000 } })
    await h.surface.say('wait for input alpha')
    await waitFor(() => threads()[0]?.state === 'running', 't1 running')

    // Delivered, then the step fails: the operator is told where it went, no second thread.
    await h.surface.say('then fail, tell t1: use the blue one')
    await h.heard(/The master could not handle this message, but your message reached t1\./)
    await h.heard(/\[t1\] done: input: use the blue one/)
    expect(threads()).toHaveLength(1)
    expect(audit('thread.routed')).toHaveLength(1)
  })

  it('a follow-up is delivered once when the master dies after sending it and the step runs again', async () => {
    await start({ masterTiming: { triageTimeoutMs: 60_000 } })
    await h.surface.say('wait for input alpha')
    await waitFor(() => threads()[0]?.state === 'running', 't1 running')
    await h.surface.say('then hang, tell t1: use the red one')
    for (let crash = 0; crash < 3; crash++) {
      await waitFor(
        () =>
          audit('thread.routed').length === 1 &&
          (h.conductor.master as unknown as { inflight: Map<string, unknown> }).inflight.size,
        'the follow-up routed and the step in flight',
      )
      const pid = await waitFor(() => h.conductor.master.pid, 'a master process')
      process.kill(pid, 'SIGKILL')
      await waitFor(() => h.conductor.master.pid !== pid, 'the killed master to exit')
    }
    await h.heard(/The master could not handle this message, but your message reached t1\./)
    await h.heard(/\[t1\] done: input: use the red one/)
    expect(threads()).toHaveLength(1)
    expect(audit('thread.routed')).toHaveLength(1)
  })

  it('a failed triage step still gets the request handled', async () => {
    await start()
    await h.surface.say('crash the step please')
    await h.heard(/The master could not handle this message\. I opened t1 for it/)
    await h.heard(/\[t1\] done: ok: crash the step please/)
  })

  it('(h) no capability can wait on a node, an approval or a worker', async () => {
    await start({ config: { approvals: { mode: 'chat' }, continuous: { enabled: true } } })
    await h.allow(node, 'personal-account', {
      policy: { master: { spawnWorkers: true, maxWorkers: 8, adapters: ['fake'], loops: true } },
    })
    const { capabilities, store } = h.conductor
    const master: Actor = { kind: 'master', name: 'master' }
    // Build fails here if a capability becomes asynchronous: triage must never await one.
    for (const kind of ['master', 'worker'] as const) {
      for (const capability of capabilities.list(kind)) {
        expect(capability.run.constructor.name, capability.name).toBe('Function')
      }
    }
    // The node is gone: anything that waited for it would hang for seconds.
    const run = h.conductor.workers.spawn({ prompt: '!sleep 60000', spawnedBy: 'test' })
    if (!run.ok) throw new Error(run.message)
    await waitFor(() => node.supervisor.size === 1, 'a worker')
    node.agent.dropConnection()
    await node.agent.stop()
    await waitFor(() => !h.conductor.hub.isOnline(node.id), 'the node to be offline')
    const worker = run.workerId
    const calls: [string, unknown][] = [
      ['nodes_list', {}],
      ['threads_open', { title: 'offline', prompt: '!echo x' }],
      ['workers_spawn', { title: 'offline too', prompt: '!echo x', node: 'alpha' }],
      ['threads_status', {}],
      ['threads_route', { thread: 't1', message: 'hello' }],
      ['threads_stop', { thread: 't1' }],
      ['threads_read', { thread: 't1' }],
      ['threads_send', { thread: 't1', message: 'hello' }],
      ['threads_setModel', { thread: 't1', model: 'fake-small' }],
      ['threads_restart', { thread: 't1' }],
      ['nodes_chat_open', { node: 'alpha' }],
      ['nodes_chat_send', { node: 'alpha', message: 'hello' }],
      ['nodes_pause', { node: 'alpha', now: true }],
      ['nodes_resume', { node: 'alpha' }],
      ['nodes_readiness', { node: 'alpha' }],
      ['workers_send', { worker, message: 'hello' }],
      ['workers_logs', { worker }],
      ['workers_stop', { worker }],
      ['access_request', { worker, kind: 'secret', name: 'X', reason: 'y' }],
      ['policy_propose', { node: 'alpha', policy: { node: 'alpha' }, reason: 'z' }],
      ['loops_start', { name: 'offline', project: 'site', queue: { kind: 'list' } }],
      ['loops_add', { loop: 'offline', task: '!echo x' }],
      ['loops_status', { loop: 'offline' }],
      ['loops_pause', { loop: 'offline' }],
      ['loops_resume', { loop: 'offline' }],
      ['loops_stop', { loop: 'offline' }],
      ['connections_list', {}],
      ['projects_list', {}],
      ['settings_get', { node: 'alpha' }],
      ['settings_propose', { key: 'limits.maxWorkers', value: 3 }],
      ['artifacts_list', {}],
      ['artifacts_move', { artifact: 'art_missing', node: 'alpha' }],
      ['context', {}],
      ['search', { query: 'release plan' }],
      ['read', { path: 'projects/site/hub.md' }],
      ['capture', { title: 'Offline note', body: 'written while the node was away' }],
      ['ui_card', { kind: 'pause-node', params: { node: 'alpha' } }],
      ['tasks_schedule', { title: 'later', prompt: '!echo x', node: 'alpha' }],
      ['tasks_status', { task: 's1' }],
      ['tasks_cancel', { task: 's1' }],
    ]
    expect(calls.map(([name]) => name).sort()).toEqual(
      capabilities
        .tools('master')
        .map((tool) => tool.name)
        .sort(),
    )
    for (const [tool, args] of calls) {
      const started = performance.now()
      const result = capabilities.call(master, tool, args)
      expect(performance.now() - started, tool).toBeLessThan(250)
      expect(result, tool).not.toBeInstanceOf(Promise)
      expect(typeof result.text, tool).toBe('string')
    }
    // Threads for an offline node wait (the one opened, and t1 run again); nobody waited.
    expect(store.threads(['open']).map((thread) => thread.note)).toEqual([
      expect.stringMatching(/alpha is offline/),
      expect.stringMatching(/alpha is offline/),
    ])
    expect(store.threadBySeq(1)).toMatchObject({ state: 'stopped' })
    // The loop the master asked for waited for the operator, and the master could stop it.
    expect(store.loop('offline')).toMatchObject({ state: 'stopped', approved_by: null })
    expect(audit('worker.spawned').filter((row) => row.actor === 'loop:offline')).toEqual([])
  })
})

describe('outbox', () => {
  it('retries a reply the chat service refused, and delivers it once', async () => {
    await start()
    h.surface.failures = 3
    await h.surface.say('what is running?')
    await h.heard(/^\[\]$/)
    await sleep(200)
    expect(replies(/^\[\]$/)).toHaveLength(1)
    const sent = h.conductor.store.db
      .prepare("SELECT state FROM chat_messages WHERE direction = 'out'")
      .all()
    expect(sent.every((row) => (row as { state: string }).state === 'sent')).toBe(true)
  })

  const outbox = () =>
    h.conductor.store.db
      .prepare(
        "SELECT dedupe_id, state FROM chat_messages WHERE direction = 'out' ORDER BY received_at, rowid",
      )
      .all() as { dedupe_id: string; state: string }[]

  it('gives up at once on a reply refused for good, and sends the next one', async () => {
    await start()
    const before = outbox().length
    h.surface.failures = 1
    h.surface.failure = { permanent: true }
    await h.surface.say('/nodes')
    await h.surface.say('what is running?')
    await h.heard(/^\[\]$/)
    const [first, ...rest] = outbox().slice(before)
    expect(first?.state).toBe('failed')
    expect(rest.map((row) => row.state)).toEqual(rest.map(() => 'sent'))
    expect(h.surface.texts().some((text) => /alpha/.test(text))).toBe(false)
  })

  it('waits as long as a rate limit asks, even when more replies are queued', async () => {
    await start()
    const before = outbox().length
    const sentBefore = h.surface.sent.length
    h.surface.failures = 1
    h.surface.failure = { retryAfterMs: 600 }
    await h.surface.say('/nodes')
    await sleep(100)
    await h.surface.say('what is running?')
    await sleep(300)
    expect(h.surface.sent).toHaveLength(sentBefore)
    await h.heard(/^\[\]$/)
    await h.heard(/alpha/)
    // Still in order once the wait is over.
    expect(h.surface.sent.slice(sentBefore).map((m) => m.dedupeId)).toEqual(
      outbox()
        .slice(before)
        .map((row) => row.dedupe_id),
    )
  })

  it('keeps sending to the web chat while another chat service is down', async () => {
    await start()
    h.surface.failures = 100
    h.surface.failure = { retryAfterMs: 60_000 }
    await h.surface.say('/nodes')
    await waitFor(() => outbox().some((row) => row.state === 'pending_send'), 'a failed send')
    const chat = h.conductor.chat
    chat.say({ surface: 'web', chatRef: 'web-operator' }, 'hello from the master', 'test:web')
    const state = () =>
      (
        h.conductor.store.db
          .prepare("SELECT state FROM chat_messages WHERE dedupe_id = 'test:web'")
          .get() as { state: string }
      ).state
    await waitFor(() => state() === 'sent', 'the web message to be sent', 2000)
    // The service that is down still waits its turn, untouched.
    expect(h.surface.failures).toBe(99)
  })

  it('stores a redelivered message once', async () => {
    await start()
    await h.surface.say('what is running?', { id: 'same-id' })
    await h.surface.say('what is running?', { id: 'same-id' })
    await h.heard(/^\[\]$/)
    await sleep(300)
    expect(incoming()).toHaveLength(1)
    expect(replies(/^\[\]$/)).toHaveLength(1)
  })
})

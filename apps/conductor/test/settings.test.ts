import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import type { Actor } from '../src/capabilities.js'
import { Config, dailyWindow, durationMs } from '../src/config.js'
import { SETTINGS } from '../src/settings.js'
import { CONDUCTOR_BUNDLE, Harness, sleep, type TestNode, waitFor } from './harness.js'

let h: Harness
let node: TestNode
afterEach(() => h?.close())

async function start(options: Parameters<typeof Harness.start>[0] = {}): Promise<void> {
  h = await Harness.start({
    ...options,
    config: { approvals: { mode: 'chat' }, ...options.config },
  })
  node = await h.addNode('alpha')
  await h.pair()
  await h.heard(/Paired/)
  h.surface.sent.length = 0
}

/** Sends a chat command and returns the answer to it. */
async function command(text: string): Promise<string> {
  const id = await h.surface.say(text)
  const reply = await waitFor(
    () => h.surface.sent.find((message) => message.replyTo === id),
    `an answer to ${text}`,
  )
  return reply.text
}

const cli = async (...argv: string[]): Promise<string> => {
  const env = { ...process.env, FLEETMIND_CONDUCTOR_DATA_DIR: join(h.dir, 'conductor') }
  const run = promisify(execFile)(process.execPath, [CONDUCTOR_BUNDLE, ...argv], { env })
  return run.then(
    (done) => done.stdout.trim(),
    (error: { stdout: string; stderr: string }) => `${error.stdout}${error.stderr}`.trim(),
  )
}

const settings = () => h.conductor.settings
const audit = (action: string): Record<string, unknown>[] =>
  h.conductor.store
    .auditRows({ action, limit: 100 })
    .map((row) => ({ actor: row.actor, target: row.target, ...JSON.parse(row.detail_json) }))
const policy = (master: Record<string, unknown>) => ({
  policy: { master: { spawnWorkers: true, adapters: ['fake'], ...master } },
  account: { maxConcurrent: 8 },
})
const spawn = (prompt: string, extra: Record<string, unknown> = {}) =>
  h.conductor.workers.spawn({ prompt, spawnedBy: 'test', ...extra })

describe('time helpers', () => {
  it('reads durations and daily windows, across midnight too', () => {
    expect(durationMs('90s')).toBe(90_000)
    expect(durationMs('7d')).toBe(7 * 86_400_000)
    // A grant or a retention far past the last valid date would break every date shown from it.
    const parses = (approvals: object, artifacts: object) =>
      Config.safeParse({ approvals, artifacts }).success
    expect(parses({ grantTtl: '9999y' }, { retention: 'ttl:9999y' })).toBe(true)
    expect(parses({ grantTtl: '99999999999y' }, {})).toBe(false)
    expect(parses({}, { retention: 'job+99999999999y' })).toBe(false)
    expect(() => new Date(Date.now() + durationMs('9999y')).toISOString()).not.toThrow()
    const at = (hours: number, minutes = 0) => new Date(2030, 0, 15, hours, minutes).getTime()
    expect(dailyWindow(at(10), '09:00', '17:00')).toEqual({
      inside: true,
      opens: at(9) + 86_400_000,
      closes: at(17),
    })
    expect(dailyWindow(at(8), '09:00', '17:00')).toMatchObject({ inside: false, opens: at(9) })
    expect(dailyWindow(at(18), '09:00', '17:00')).toMatchObject({
      inside: false,
      opens: at(9) + 86_400_000,
    })
    // 22:00 to 07:00: inside late in the evening and early in the morning.
    expect(dailyWindow(at(23), '22:00', '07:00')).toMatchObject({
      inside: true,
      closes: at(7) + 86_400_000,
    })
    expect(dailyWindow(at(6), '22:00', '07:00')).toMatchObject({ inside: true, closes: at(7) })
    expect(dailyWindow(at(12), '22:00', '07:00')).toMatchObject({ inside: false, opens: at(22) })
  })
})

describe('settings (acceptance 19)', () => {
  it('(a) resolves project, then node, then global, then the default, and shows the source', async () => {
    await start()
    const beta = await h.addNode('beta')
    await h.allow(node, 'personal-account', policy({ maxWorkers: 4 }))
    expect(await command('/set notifications.level progress')).toBe(
      'notifications.level is now progress.',
    )
    expect(await command('/set notifications.level blockers --node alpha')).toBe(
      'notifications.level for node alpha is now blockers.',
    )
    expect(await command('/set notifications.level all --project website')).toBe(
      'notifications.level for project website is now all.',
    )
    const level = (where: object = {}) => settings().get('notifications.level', where)
    expect(level()).toBe('progress')
    expect(level({ nodeId: beta.id })).toBe('progress')
    expect(level({ nodeId: node.id })).toBe('blockers')
    expect(level({ nodeId: node.id, project: 'website' })).toBe('all')
    expect(level({ nodeId: node.id, project: 'other' })).toBe('blockers')

    expect(await command('/settings')).toContain('notifications.level = progress (global)')
    expect(await command('/settings --node alpha')).toContain(
      'notifications.level = blockers (node)',
    )
    expect(await command('/settings --project website')).toContain(
      'notifications.level = all (project)',
    )
    // Every key of the plan is listed, with the shipped default where nothing is set.
    const listed = await command('/settings')
    for (const key of Object.keys(SETTINGS)) expect(listed).toContain(`${key} = `)
    expect(listed).toContain('attribution.omitAi = true (default)')
    expect(listed).toContain('git.identity = none (default)')

    // A worker is started with what applies to its node and project, and keeps a record of it.
    const run = spawn('!echo hi', { project: 'website' })
    if (!run.ok) throw new Error(run.message)
    const recorded = JSON.parse(
      h.conductor.store.worker(run.workerId)?.effective_settings_json ?? '{}',
    )
    expect(recorded['notifications.level']).toBe('all')
    expect(recorded['attribution.omitAi']).toBe(true)

    expect(await command('/unset notifications.level --node alpha')).toBe(
      'notifications.level for node alpha is back to progress (global).',
    )
    expect(level({ nodeId: node.id })).toBe('progress')
  })

  it('(b) never widens policy, and says which one won', async () => {
    await start()
    await h.allow(node, 'personal-account', policy({ maxWorkers: 2 }))
    expect(await command('/set limits.maxWorkers 5 --node alpha')).toBe(
      'limits.maxWorkers for node alpha is now 5. The policy of alpha allows 2, so 2 applies.',
    )
    expect(settings().get('limits.maxWorkers', { nodeId: node.id })).toBe(2)
    expect(await command('/settings --node alpha')).toContain(
      'limits.maxWorkers = 2 (node; the setting says 5, the policy of alpha allows 2)',
    )
    expect(spawn('!sleep 60000').ok).toBe(true)
    expect(spawn('!sleep 60000').ok).toBe(true)
    expect(spawn('!echo third')).toMatchObject({ ok: false, rule: 'max_workers' })

    // The other way round, the setting is the stricter one and it applies.
    expect(await command('/set limits.maxWorkers 1 --node alpha')).toBe(
      'limits.maxWorkers for node alpha is now 1.',
    )
    expect(await command('/nodes')).toContain('workers 2/1')
    // Loops: a setting cannot switch on what the policy leaves off.
    expect(await command('/set continuous.enabled true')).toBe('continuous.enabled is now true.')
    expect(await command('/settings --node alpha')).toContain(
      'continuous.enabled = false (global; the setting says true, the policy of alpha allows false)',
    )
  })

  it('(c) validates the same way from the chat and from the host, and rejects what it does not know', async () => {
    await start()
    expect(await command('/set limits.maxWorkers 0')).toMatch(
      /^Error: invalid value for limits\.maxWorkers: /,
    )
    expect(await command('/set limits.maxWorkers many')).toMatch(
      /^Error: invalid value for limits\.maxWorkers: /,
    )
    expect(await command('/set nothing.here 1')).toBe(
      'Error: there is no setting named nothing.here',
    )
    // A name every object has is not a setting either.
    expect(await command('/set constructor 1')).toBe('Error: there is no setting named constructor')
    expect(await command('/unset toString')).toBe('Error: there is no setting named toString')
    expect(await command('/set chat.ackSeconds 3 --node alpha')).toBe(
      'Error: chat.ackSeconds cannot be set per node',
    )
    expect(await command('/set notifications.level loud')).toMatch(/^Error: invalid value/)
    expect(await command('/set git.identity nobody')).toBe(
      'Error: invalid value for git.identity: use Name <address>',
    )
    expect(await command('/set limits.maxWorkers 3 --node ghost')).toBe(
      'Error: there is no node named ghost',
    )

    expect(await cli('set', 'limits.maxWorkers', '3')).toBe('limits.maxWorkers is now 3.')
    expect(await cli('set', 'limits.maxWorkers', '0')).toMatch(
      /Error: invalid value for limits\.maxWorkers: /,
    )
    expect(await cli('set', 'nothing.here', '1')).toContain(
      'there is no setting named nothing.here',
    )
    expect(await cli('settings')).toContain('limits.maxWorkers = 3 (global)')
    expect(audit('setting.refused').length).toBeGreaterThanOrEqual(6)

    // Values typed in a chat: switches, lists, text with spaces, JSON.
    expect(await command('/set attribution.allowTerms copilot, pair programming')).toBe(
      'attribution.allowTerms is now ["copilot","pair programming"].',
    )
    expect(
      await command('/set git.identity "Dev Example <dev@example.com>" --project website'),
    ).toBe('git.identity for project website is now Dev Example <dev@example.com>.')
    expect(await command('/set continuous.budget {"tasksPerDay":20}')).toBe(
      'continuous.budget is now {"tasksPerDay":20}.',
    )
    expect(await command('/set notifications.quietHours 22:00-07:00')).toBe(
      'notifications.quietHours is now 22:00-07:00.',
    )
    expect(await command('/set artifacts.retention ttl:30d --node alpha')).toBe(
      'artifacts.retention for node alpha is now ttl:30d.',
    )
    expect(await command('/set artifacts.default nowhere')).toMatch(/use stay or home:<node>/)
    // A window that starts when it ends never opens: a loop would wait for it for good.
    expect(await command('/set continuous.budget {"hours":{"from":"09:00","to":"09:00"}}')).toMatch(
      /^Error: invalid value for continuous\.budget: .*different times/,
    )
    expect(await command('/set notifications.quietHours 22:00-22:00')).toMatch(
      /^Error: invalid value for notifications\.quietHours: start and end must differ/,
    )
  })

  it('(d) a sensitive key waits for the operator in the chat, whoever asked and from where', async () => {
    await start()
    const mode = () => settings().get('approvals.mode')
    const reply = await command('/set approvals.mode cli')
    expect(reply).toMatch(
      /^approvals\.mode is not changed yet: confirm it in the chat \(set_\w+\)\.$/,
    )
    const ask = await h.heard(/^You asked to change a setting everywhere\./)
    expect(ask.text).toContain('approvals.mode: chat -> cli')
    expect(ask.text).toContain('This key is sensitive')
    expect(mode()).toBe('chat')
    // Someone else presses the button: nothing happens and they get no answer.
    expect(await h.surface.press(`ap:${ask.approvalId}:y`, 'stranger')).toBeUndefined()
    expect(mode()).toBe('chat')
    expect(await h.surface.press(`ap:${ask.approvalId}:y`)).toBe(
      'applied. approvals.mode is now cli.',
    )
    expect(mode()).toBe('cli')
    // The same button again changes nothing.
    expect(await h.surface.press(`ap:${ask.approvalId}:y`)).toBe(
      'that request was already answered or has expired',
    )

    // Chat approvals are now off for access requests, yet a setting is still confirmed here:
    // nothing else could switch them back on. This one comes from the host.
    h.surface.sent.length = 0
    expect(await cli('set', 'approvals.mode', 'chat')).toMatch(/is not changed yet: confirm it/)
    const back = await h.heard(/^You asked to change a setting everywhere \(from the cli\)\./)
    const [pending] = h.conductor.store.proposals()
    expect(await cli('approve', pending?.id as string)).toBe(
      'A setting change is confirmed in the paired chat service, or in the web chat when none is paired; not here.',
    )
    expect(mode()).toBe('cli')
    expect(await h.surface.press(`ap:${back.approvalId}:n`)).toBe('cancelled; nothing changed')
    expect(mode()).toBe('cli')

    // "Sensitive when raised": lowering applies at once, raising waits.
    expect(await command('/set approvals.grantTtl 30m')).toBe('approvals.grantTtl is now 30m.')
    expect(await command('/set approvals.grantTtl 4h')).toMatch(/is not changed yet/)
    expect(settings().get('approvals.grantTtl')).toBe('30m')
    // Answered by its id in the chat instead of the button: it no longer waits on /waiting.
    const raised = h.conductor.store.proposals().find((p) => p.state === 'pending')
    expect(h.conductor.store.openApprovals()).toHaveLength(1)
    expect(await command(`/approve ${raised?.id}`)).toBe('applied. approvals.grantTtl is now 4h.')
    expect(h.conductor.store.openApprovals()).toEqual([])
    expect(await command('/set attribution.omitAi off --project website')).toMatch(
      /is not changed yet/,
    )
    expect(settings().get('attribution.omitAi', { project: 'website' })).toBe(true)
    expect(audit('setting.confirmed')).toHaveLength(2)
    expect(audit('setting.cancelled')).toHaveLength(1)

    // The master asks 4h -> 2h; the operator then sets 30m directly. Approving the old question
    // would raise 30m to 2h without the "raised" confirmation, so it is refused.
    const master: Actor = { kind: 'master', name: 'master' }
    h.conductor.capabilities.call(master, 'settings_propose', {
      key: 'approvals.grantTtl',
      value: '2h',
    })
    const stale = await h.heard(/approvals\.grantTtl: 4h -> 2h/)
    expect(await command('/set approvals.grantTtl 30m')).toBe('approvals.grantTtl is now 30m.')
    expect(await h.surface.press(`ap:${stale.approvalId}:y`)).toBe(
      'approvals.grantTtl changed since this was asked, so nothing changed; ask again if you still want it',
    )
    expect(settings().get('approvals.grantTtl')).toBe('30m')
    expect(audit('setting.stale')).toHaveLength(1)
    const asked = h.conductor.store.proposals().filter((p) => p.target_id === 'approvals.grantTtl')
    expect(asked.map((p) => p.state)).not.toContain('pending')
  })

  it('(d) a sensitive key the master proposes waits for the operator too', async () => {
    await start()
    const master: Actor = { kind: 'master', name: 'master' }
    const proposed = h.conductor.capabilities.call(master, 'settings_propose', {
      key: 'attribution.omitAi',
      value: false,
    })
    expect(proposed.text).toMatch(/^attribution\.omitAi is not changed yet: confirm it in the chat/)
    const ask = await h.heard(/attribution\.omitAi: true -> false/)
    expect(ask.text).toContain('This key is sensitive')
    expect(settings().get('attribution.omitAi')).toBe(true)
    expect(await h.surface.press(`ap:${ask.approvalId}:y`, 'stranger')).toBeUndefined()
    expect(settings().get('attribution.omitAi')).toBe(true)
    expect(await h.surface.press(`ap:${ask.approvalId}:n`)).toBe('cancelled; nothing changed')
    expect(settings().get('attribution.omitAi')).toBe(true)
    expect(await h.surface.press(`ap:${ask.approvalId}:y`)).toBe(
      'that request was already answered or has expired',
    )
    expect(settings().get('attribution.omitAi')).toBe(true)
  })

  it('(d) refuses a sensitive change when no chat is paired to confirm it', async () => {
    h = await Harness.start()
    expect(await cli('set', 'approvals.mode', 'chat')).toContain(
      'this change needs your confirmation in the chat, and no chat is paired yet',
    )
    expect(h.conductor.settings.get('approvals.mode')).toBe('off')
    expect(h.conductor.store.proposals()).toEqual([])
  })

  it('(e) the master can only propose, and a worker has no way in at all', async () => {
    await start()
    await h.allow(node, 'personal-account', policy({ maxWorkers: 4 }))
    const { capabilities } = h.conductor
    const master: Actor = { kind: 'master', name: 'master' }
    expect(capabilities.tools('master').map((tool) => tool.name)).toEqual(
      expect.arrayContaining(['settings_get', 'settings_propose']),
    )
    expect(
      capabilities.tools('master').some((tool) => /settings_set|settings_unset/.test(tool.name)),
    ).toBe(false)
    expect(capabilities.tools('worker').some((tool) => tool.name.startsWith('settings'))).toBe(
      false,
    )

    // An ordinary key, proposed by the master: still not applied until the operator says so.
    const proposed = capabilities.call(master, 'settings_propose', {
      key: 'limits.maxWorkers',
      value: 3,
      node: 'alpha',
    })
    expect(proposed.text).toMatch(/^limits\.maxWorkers is not changed yet: confirm it in the chat/)
    expect(settings().effective('limits.maxWorkers', { nodeId: node.id })).toMatchObject({
      value: 4,
      source: 'default',
    })
    const ask = await h.heard(
      /^master proposes to change a setting for node alpha \(from the master\)/,
    )
    expect(ask.text).toContain('limits.maxWorkers: 64 -> 3')
    expect(capabilities.call(master, 'settings_get', { key: 'limits.maxWorkers' }).text).toBe(
      JSON.stringify({ key: 'limits.maxWorkers', value: 64, source: 'default' }),
    )
    expect(
      capabilities.call(master, 'settings_propose', { key: 'no.such', value: 1 }),
    ).toMatchObject({
      isError: true,
      text: 'there is no setting named no.such',
    })
    expect(await h.surface.press(`ap:${ask.approvalId}:y`)).toMatch(/^applied\. limits\.maxWorkers/)
    expect(settings().get('limits.maxWorkers', { nodeId: node.id })).toBe(3)

    // A worker: the tool does not exist for it, by the bridge or by a forged call.
    const worker: Actor = { kind: 'worker', name: 'worker:wrk_x', workerId: 'wrk_x' }
    const args = { key: 'limits.maxWorkers', value: 9 }
    expect(capabilities.call(worker, 'settings_propose', args)).toEqual({
      text: 'unknown tool settings_propose',
      isError: true,
    })
    const run = spawn(
      '!mcp settings_propose {"key":"limits.maxWorkers","value":9}\n!mcp-force settings_propose {"key":"limits.maxWorkers","value":9}',
    )
    if (!run.ok) throw new Error(run.message)
    await waitFor(
      () => h.conductor.store.worker(run.workerId)?.state === 'stopped',
      'the worker to end',
    )
    const said = h.conductor.store
      .events(run.workerId)
      .filter((event) => event.type === 'text')
      .map((event) => (JSON.parse(event.payload_json) as { text: string }).text)
    expect(said).toEqual([
      'MCP_ERROR: no such tool settings_propose',
      'MCP_ERROR: unknown tool settings_propose',
    ])
    expect(settings().get('limits.maxWorkers', { nodeId: node.id })).toBe(3)
    expect(audit('capability.denied')).toContainEqual(
      expect.objectContaining({ actor: 'worker:wrk_x', target: 'settings_propose' }),
    )
    // The real worker's forced call through its bridge is audited under its own name.
    expect(audit('capability.denied')).toContainEqual(
      expect.objectContaining({ actor: `worker:${run.workerId}`, target: 'settings_propose' }),
    )
    expect(audit('setting.proposed')).toContainEqual(
      expect.objectContaining({ actor: 'master', target: 'limits.maxWorkers', old: 64, new: 3 }),
    )

    // Other routes: the conductor's files and the host CLI are out of the worker's reach.
    const dataDir = join(h.dir, 'conductor')
    const files = spawn(
      [
        `!write ${join(dataDir, 'config.yaml')} limits: {maxWorkers: 9}`,
        `!read ${join(dataDir, 'fleetmind.sqlite')}`,
        `!sh fleetmind set limits.maxWorkers 9`,
      ].join('\n'),
    )
    if (!files.ok) throw new Error(files.message)
    await waitFor(
      () => h.conductor.store.worker(files.workerId)?.state === 'stopped',
      'the second worker to end',
    )
    const tried = h.conductor.store
      .events(files.workerId)
      .filter((event) => event.type === 'text')
      .map((event) => (JSON.parse(event.payload_json) as { text: string }).text)
    expect(tried[0]).toMatch(/^DENIED Write/)
    expect(tried[1]).toMatch(/^DENIED Read/)
    expect(tried[2]).toMatch(/^DENIED/)
    expect(settings().get('limits.maxWorkers', { nodeId: node.id })).toBe(3)
    expect(audit('worker.denied').filter((row) => row.target === files.workerId)).toHaveLength(3)
  })

  it('(f) a live limit applies to the next spawn and kills nothing; other keys leave a running worker alone', async () => {
    await start({ config: { notifications: { level: 'results' } } })
    await h.allow(node, 'personal-account', policy({ maxWorkers: 4 }))
    // Quotes keep the two lines of the task together.
    expect(await command('/run "!sleep 1500\n!echo first done"')).toBe('t1 running')
    expect(await command('/run !sleep 60000')).toBe('t2 running')
    await waitFor(() => node.supervisor.size === 2, 'two workers')

    expect(await command('/set limits.maxWorkers 1')).toBe('limits.maxWorkers is now 1.')
    // Both keep running; a third does not start.
    expect(spawn('!echo third')).toMatchObject({ ok: false, rule: 'max_workers', transient: true })
    await sleep(200)
    expect(node.supervisor.size).toBe(2)

    // Not live: the running thread reports at the level it started with.
    expect(await command('/set notifications.level blockers')).toBe(
      'notifications.level is now blockers.',
    )
    await h.heard(/^\[t1\] done: first done$/)
    expect(await command('/stop t2 now')).toBe('Stopped t2.')
    await waitFor(() => h.conductor.store.activeWorkers().length === 0, 'both workers to be gone')
    // Back under the limit, the next spawn passes; it starts with the new level and stays quiet.
    expect(await command('/run !echo quiet')).toBe('t3 running')
    await waitFor(() => h.conductor.store.threadBySeq(3)?.state === 'done', 't3 to finish')
    await sleep(200)
    expect(h.surface.texts().some((text) => text.startsWith('[t3]'))).toBe(false)
  })

  it('(g) at "blockers" progress and results are silent; failures and questions still arrive', async () => {
    await start({ config: { chat: { progressSeconds: 0 } } })
    await h.allow(node, 'personal-account', policy({ maxWorkers: 4, secrets: ['API_TOKEN'] }))
    expect(await command('/set notifications.level blockers')).toBe(
      'notifications.level is now blockers.',
    )
    expect(await command('/run "!echo working\n!echo all good"')).toBe('t1 running')
    expect(await command('/run !fail the build is broken')).toBe('t2 running')
    expect(
      await command(
        '/run !mcp access_request {"kind":"secret","name":"API_TOKEN","reason":"to call the API"}',
      ),
    ).toBe('t3 running')
    await h.heard(/^\[t2\] failed: the build is broken$/)
    await h.heard(/Access request from worker:\w+ for worker/)
    await waitFor(() => h.conductor.store.threadBySeq(1)?.state === 'done', 't1 to finish')
    await sleep(200)
    expect(h.surface.texts().filter((text) => text.startsWith('[t1]'))).toEqual([])
    expect(h.surface.texts().filter((text) => text.startsWith('[t2]'))).toEqual([
      '[t2] failed: the build is broken',
    ])
  })

  it('holds what is not a blocker during quiet hours and delivers it after', async () => {
    await start({ config: { notifications: { level: 'results' } } })
    await h.allow(node, 'personal-account', policy({ maxWorkers: 4 }))
    const hhmm = (ms: number) => {
      const date = new Date(ms)
      return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
    }
    const now = h.conductor.store.now()
    // Quiet from an hour ago until two hours from now.
    const hours = `${hhmm(now - 3_600_000)}-${hhmm(now + 2 * 3_600_000)}`
    expect(await command(`/set notifications.quietHours ${hours}`)).toBe(
      `notifications.quietHours is now ${hours}.`,
    )
    expect(await command('/run !echo quiet result')).toBe('t1 running')
    expect(await command('/run !fail loud failure')).toBe('t2 running')
    await h.heard(/^\[t2\] failed: loud failure$/)
    await waitFor(() => h.conductor.store.threadBySeq(1)?.state === 'done', 't1 to finish')
    await sleep(300)
    expect(h.surface.texts().some((text) => text.startsWith('[t1]'))).toBe(false)
    // The quiet hours end: what was held goes out.
    h.advance(2 * 3_600_000 + 60_000)
    await h.heard(/^\[t1\] done: quiet result$/)
  })

  it('(i) records every change with the old and the new value', async () => {
    await start()
    await command('/set limits.maxWorkers 3')
    await command('/set limits.maxWorkers 4 --node alpha')
    await command('/unset limits.maxWorkers')
    await cli('set', 'notifications.level', 'all')
    expect(audit('setting.changed').reverse()).toEqual([
      expect.objectContaining({
        target: 'limits.maxWorkers',
        scope: { kind: 'global', id: '' },
        old: null,
        new: 3,
        surface: 'chat',
      }),
      expect.objectContaining({
        target: 'limits.maxWorkers',
        scope: { kind: 'node', id: node.id },
        old: null,
        new: 4,
      }),
      expect.objectContaining({ target: 'limits.maxWorkers', old: 3, new: null }),
      expect.objectContaining({
        actor: 'cli',
        target: 'notifications.level',
        old: null,
        new: 'all',
        surface: 'cli',
      }),
    ])
    expect(h.conductor.store.verifyAudit()).toMatchObject({ ok: true })
    // An override survives a restart of the conductor.
    await h.restartConductor()
    expect(h.conductor.settings.effective('limits.maxWorkers', { nodeId: node.id })).toMatchObject({
      source: 'node',
    })
    expect(h.conductor.settings.get('notifications.level')).toBe('all')
  })

  it('applies the account limits of the settings: concurrency and usage caps', async () => {
    await start()
    await h.allow(node, 'personal-account', policy({ maxWorkers: 8 }))
    // The account allows 8 at once; the setting is the stricter one.
    await command('/set limits.maxConcurrentPerAccount 1')
    expect(spawn('!sleep 60000').ok).toBe(true)
    expect(spawn('!echo second')).toMatchObject({ ok: false, rule: 'account_busy' })
    // Raising it is sensitive; per project it can be different.
    expect(await command('/set limits.maxConcurrentPerAccount 2 --project website')).toMatch(
      /is not changed yet/,
    )
    await command('/set limits.usageHardCap 1')
    expect(spawn('!echo capped', { project: 'website' })).toMatchObject({
      ok: false,
      rule: 'account_unavailable',
    })
  })
})

describe('the three languages (acceptance 24e)', () => {
  const said = async (spawned: ReturnType<typeof spawn>): Promise<string> => {
    if (!spawned.ok) throw new Error(spawned.message)
    await waitFor(() => {
      const state = h.conductor.store.worker(spawned.workerId)?.state
      return state !== 'starting' && state !== 'running'
    }, 'the worker to end')
    const [text] = h.conductor.store
      .events(spawned.workerId)
      .filter((event) => event.type === 'text')
      .map((event) => (JSON.parse(event.payload_json) as { text: string }).text)
    return text ?? ''
  }
  const line = (chat: string, output: string) =>
    `Talk to the operator in language "${chat}". Write everything you produce (code, comments, commit messages, documents, pull requests, issues) in language "${output}"`

  it('reach every worker, English by default, a project override winning', async () => {
    await start()
    await h.allow(node, 'personal-account', policy({ maxWorkers: 4 }))
    const first = await said(spawn('!instructions'))
    expect(first).toContain(line('en', 'en'))
    // Every worker is told where the files it keeps go (PLAN 5.12).
    expect(first).toMatch(/in \.\/out: they are kept and listed as this task's artifacts/)

    expect(await command('/set chat.language pt-BR')).toBe('chat.language is now pt-BR.')
    expect(await command('/set output.language es --project docs')).toBe(
      'output.language for project docs is now es.',
    )
    expect(await said(spawn('!instructions'))).toContain(line('pt-BR', 'en'))
    expect(await said(spawn('!instructions', { project: 'docs' }))).toContain(line('pt-BR', 'es'))
    // Not a language tag: refused like any other bad value.
    expect(await command('/set chat.language portuguese!')).toMatch(/language tag/)
    // Node scope is not offered for these keys.
    expect(await command('/set chat.language es --node alpha')).toMatch(/cannot be set per node/)
  })

  it('reach the master', async () => {
    h = await Harness.start({
      master: [{ match: 'languages please', do: ['!instructions'] }],
      config: { approvals: { mode: 'chat' } },
    })
    node = await h.addNode('alpha')
    await h.pair()
    await h.heard(/Paired/)
    expect(await command('/set chat.language pt-BR')).toBe('chat.language is now pt-BR.')
    await h.surface.say('languages please')
    await h.heard(new RegExp(line('pt-BR', 'en').replace(/[().]/g, '\\$&')))
  })
})

import { afterEach, describe, expect, it } from 'vitest'
import { Harness, type TestNode, waitFor } from './harness.js'

/** Acceptance 28 (b, c): usage per account, and placement that respects it (PLAN 5.24). */

const CLI = { via: 'cli' as const, actor: 'cli' }
let h: Harness
let alpha: TestNode
let beta: TestNode
afterEach(() => h?.close())

const cmd = (line: string) => h.conductor.commands.run(line, CLI)

async function run(prompt: string, extra: Record<string, unknown> = {}) {
  const spawned = h.conductor.workers.spawn({ prompt, spawnedBy: 'test', ...extra })
  if (!spawned.ok) return spawned
  await waitFor(() => {
    const state = h.conductor.store.worker(spawned.workerId)?.state
    return state !== 'starting' && state !== 'running'
  }, 'the worker to end')
  return { ...spawned, account: h.conductor.store.worker(spawned.workerId)?.account_id }
}

async function start() {
  h = await Harness.start()
  alpha = await h.addNode('alpha')
  beta = await h.addNode('beta')
  for (const node of [alpha, beta]) {
    await h.allow(node, 'personal-account')
    await h.allow(node, 'spare-account')
  }
}

describe('usage per account (acceptance 28 b, c)', () => {
  it('(b) reports from two nodes make one meter per account, with the reset time', async () => {
    await start()
    const reset = Date.now() + 3 * 3_600_000
    expect(await cmd('account usage')).toMatch(/personal-account: no usage reported yet/)
    await run(`!limits session=20 weekly=35@${reset}`, {
      node: 'alpha',
      account: 'personal-account',
    })
    await run(`!limits session=42@${reset}`, { node: 'beta', account: 'personal-account' })
    const windows = h.conductor.accounts.usage('personal-account')
    expect(windows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          window: 'session',
          usedPercent: 42,
          resetAt: reset,
          nodes: ['alpha', 'beta'],
        }),
        expect.objectContaining({ window: 'weekly', usedPercent: 35, nodes: ['alpha'] }),
      ]),
    )
    expect(h.conductor.accounts.fullest('personal-account')).toBe(42)
    expect(await cmd('account usage personal-account')).toMatch(
      /session 42% \(resets .+\), weekly 35%/,
    )
    // The web page's meters read the same.
    const usage = h.conductor.web.usage().find((row) => row.account === 'personal-account')
    expect(usage?.fullest).toBe(42)
    // A window whose reset has passed is empty again.
    h.advance(4 * 3_600_000)
    expect(h.conductor.accounts.fullest('personal-account')).toBe(0)
    // A model's own window is shown but does not hold the account back; a full window with no
    // reset time is unknown after a day, so the account is not blocked for good.
    await run('!limits weekly:opus=100 weekly=100', { account: 'personal-account' })
    expect(h.conductor.accounts.fullest('personal-account')).toBe(100)
    expect(h.conductor.accounts.usage('personal-account').map((w) => w.window)).toContain(
      'weekly:opus',
    )
    h.advance(25 * 3_600_000)
    expect(h.conductor.accounts.fullest('personal-account')).toBe(0)
    const later = h.conductor.accounts.usage('personal-account')
    expect(later.find((w) => w.window === 'weekly')?.usedPercent).toBeNull()
  })

  it('does not believe a reset years away, nor let a worker add windows without end', async () => {
    await start()
    await run(`!limits weekly=100@${Date.now() + 10 * 365 * 86_400_000}`, {
      account: 'personal-account',
    })
    const weekly = h.conductor.accounts.usage('personal-account').find((w) => w.window === 'weekly')
    expect(weekly?.resetAt).toBeLessThanOrEqual(Date.now() + 41 * 86_400_000)
    for (const batch of [0, 1, 2]) {
      const names = Array.from({ length: 8 }, (_, i) => `w${batch}_${i}=1`).join(' ')
      await run(`!limits ${names}`, { node: 'alpha', account: 'spare-account' })
    }
    expect(h.conductor.store.accountUsage('spare-account').length).toBe(16)
  })

  it('(c) placement prefers an account under the soft limit and skips one over the hard limit', async () => {
    await start()
    await run('!limits weekly=50', { account: 'personal-account' })
    await run('!limits weekly=10', { account: 'spare-account' })
    // Both are fine: either may be picked. Past the soft limit, the other one is.
    await cmd('set limits.usageSoftPercent 40')
    for (let i = 0; i < 3; i++)
      expect(await run('!echo hi')).toMatchObject({ account: 'spare-account' })
    // Asked for by name, an account past the soft limit still runs.
    expect(await run('!echo hi', { account: 'personal-account' })).toMatchObject({ ok: true })
    // Past the hard limit it takes no new work, and the refusal says why.
    await run('!limits weekly=97', { account: 'spare-account' })
    await cmd('set limits.usageHardPercent 95')
    expect(await run('!echo hi', { account: 'spare-account' })).toMatchObject({
      ok: false,
      message: expect.stringMatching(/spare-account has used 97% of a usage window \(limit 95%\)/),
    })
    expect(await run('!echo hi')).toMatchObject({ account: 'personal-account' })
  })
})

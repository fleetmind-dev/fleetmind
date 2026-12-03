import { NodePolicy, Scope } from '@fleetmind/protocol'
import { describe, expect, it } from 'vitest'
import { type PlacementAccount, type PlacementNode, place, score } from '../src/scheduler.js'

const weights = { weightMem: 0.5, weightLoad: 0.3, weightPreference: 0.2 }
const scope = (input: Record<string, unknown> = {}) => Scope.parse(input)

const node = (label: string, overrides: Partial<PlacementNode> = {}): PlacementNode => ({
  id: `id-${label}`,
  label,
  online: true,
  policy: NodePolicy.parse({
    node: label,
    allowedAccounts: ['personal-account'],
    master: { spawnWorkers: true, maxWorkers: 2, adapters: ['claude-code'] },
    residency: { credentialsLeaveNode: true },
  }),
  metrics: { freeMemMB: 4096, totalMemMB: 8192, load1: 1, cores: 4 },
  preference: 0.5,
  activeWorkers: 0,
  loopWorkers: 0,
  ...overrides,
})

const account = (id: string, nodes: string[], overrides: Partial<PlacementAccount> = {}) => ({
  id,
  adapter: 'claude-code',
  nodeIds: nodes.map((label) => `id-${label}`),
  maxConcurrent: 1,
  activeWorkers: 0,
  unavailable: null,
  deliversCredential: false,
  minFreeMemMB: 1024,
  ...overrides,
})

const workPolicy = NodePolicy.parse({
  node: 'work-pc',
  allowedAccounts: ['work-account'],
  deniedAccounts: ['*personal*'],
  master: { spawnWorkers: true, maxWorkers: 2, adapters: ['claude-code'], fsRoots: ['~/work'] },
})

describe('score (PLAN 5.4)', () => {
  it('rewards free memory, low load and the preference of the operator', () => {
    const base = node('a')
    expect(score(base, weights)).toBeCloseTo(0.5 * 0.5 + 0.3 * 0.75 + 0.2 * 0.5)
    const roomy = node('b', { metrics: { freeMemMB: 7000, totalMemMB: 8192, load1: 1, cores: 4 } })
    const idle = node('c', { metrics: { freeMemMB: 4096, totalMemMB: 8192, load1: 0, cores: 4 } })
    const liked = node('d', { preference: 1 })
    for (const better of [roomy, idle, liked]) {
      expect(score(better, weights)).toBeGreaterThan(score(base, weights))
    }
    // A load above the core count does not go below zero.
    const swamped = node('e', {
      metrics: { freeMemMB: 4096, totalMemMB: 8192, load1: 99, cores: 4 },
    })
    expect(score(swamped, weights)).toBeCloseTo(0.5 * 0.5 + 0.2 * 0.5)
    expect(score(node('f', { metrics: null }), weights)).toBe(0)
  })
})

describe('place (acceptance 6)', () => {
  const personal = account('personal-account', ['small', 'big'])

  it('picks the node with the most headroom among those that pass every rule', () => {
    const small = node('small', {
      metrics: { freeMemMB: 1500, totalMemMB: 4096, load1: 2, cores: 2 },
    })
    const big = node('big', {
      metrics: { freeMemMB: 24000, totalMemMB: 32768, load1: 1, cores: 16 },
    })
    const placed = place({ scope: scope() }, [small, big], [personal], weights)
    expect(placed).toMatchObject({ ok: true, node: { label: 'big' } })

    // The better machine is out of the running once a rule excludes it.
    const full = { ...big, activeWorkers: 2 }
    expect(place({ scope: scope() }, [small, full], [personal], weights)).toMatchObject({
      ok: true,
      node: { label: 'small' },
    })
    // The preference can outweigh raw headroom.
    const liked = { ...small, preference: 1 }
    const disliked = { ...big, preference: 0 }
    const heavy = { weightMem: 0.1, weightLoad: 0.1, weightPreference: 0.8 }
    expect(place({ scope: scope() }, [liked, disliked], [personal], heavy)).toMatchObject({
      ok: true,
      node: { label: 'small' },
    })
  })

  it('considers only the node the request names', () => {
    const placed = place(
      { node: 'small', scope: scope() },
      [node('small'), node('big', { preference: 1 })],
      [personal],
      weights,
    )
    expect(placed).toMatchObject({ ok: true, node: { label: 'small' } })
  })

  it("keeps a profile's allowed nodes even when a better node is free (PLAN 5.5b)", () => {
    const nodes = [node('small'), node('big', { preference: 1 }), node('spare')]
    const all = account('personal-account', ['small', 'big', 'spare'])
    const listed = { nodes: ['small', 'spare'], scope: scope() }
    const placed = place(listed, nodes, [all], weights)
    expect(placed).toMatchObject({ ok: true })
    expect(placed.ok && placed.node.label).not.toBe('big')
    // A named node outside the list is refused, not run.
    expect(place({ ...listed, node: 'big' }, nodes, [all], weights)).toMatchObject({
      ok: false,
      rule: 'profile_nodes',
      message: 'the profile allows only the nodes small, spare',
    })
    expect(place({ ...listed, node: 'spare' }, nodes, [all], weights)).toMatchObject({
      ok: true,
      node: { label: 'spare' },
    })
  })

  it.each([
    ['node_offline', { online: false }, {}, true, /small is offline/],
    ['node_paused', { paused: true }, {}, true, /small is paused/],
    [
      'not_enough_memory',
      { metrics: { freeMemMB: 500, totalMemMB: 4096, load1: 0, cores: 2 } },
      {},
      true,
      /500 MB free, the job needs 1024 MB/,
    ],
    ['no_metrics', { metrics: null }, {}, true, /has not reported/],
    ['max_workers', { activeWorkers: 2 }, {}, true, /already runs 2 worker/],
    ['account_busy', {}, { activeWorkers: 1 }, true, /already runs 1 worker/],
    [
      'account_unavailable',
      {},
      { unavailable: 'account personal-account reached its usage limit' },
      true,
      /usage limit/,
    ],
    ['no_policy', { policy: null }, {}, false, /no policy/],
    ['account_not_bound', {}, { nodeIds: [] }, false, /not allowed on small/],
    [
      'credential_residency',
      {
        policy: NodePolicy.parse({
          node: 'small',
          allowedAccounts: ['personal-account'],
          master: { spawnWorkers: true, adapters: ['claude-code'] },
        }),
      },
      { deliversCredential: true },
      false,
      /none may be delivered/,
    ],
    ['adapter_not_allowed', {}, { adapter: 'other' }, false, /does not allow other/],
  ] as const)(
    'refuses with %s and says so',
    (rule, nodeChange, accountChange, transient, message) => {
      const placed = place(
        { scope: scope() },
        [node('small', nodeChange as Partial<PlacementNode>)],
        [account('personal-account', ['small'], accountChange as Partial<PlacementAccount>)],
        weights,
      )
      expect(placed).toMatchObject({ ok: false, rule, transient })
      expect(placed.ok ? '' : placed.message).toMatch(message)
    },
  )

  it('refuses a scope outside the node policy instead of trimming it', () => {
    const request = { scope: scope({ tier: 'edit', secrets: ['GH_TOKEN'] }) }
    const placed = place(
      request,
      [node('small')],
      [account('personal-account', ['small'])],
      weights,
    )
    expect(placed).toMatchObject({ ok: false, rule: 'tier_exceeds_max', transient: false })
  })

  it('names unknown nodes and accounts, and an empty fleet', () => {
    const nodes = [node('small')]
    const accounts = [personal]
    expect(place({ node: 'nope', scope: scope() }, nodes, accounts, weights)).toMatchObject({
      rule: 'unknown_node',
    })
    expect(place({ account: 'nope', scope: scope() }, nodes, accounts, weights)).toMatchObject({
      rule: 'unknown_account',
    })
    expect(place({ scope: scope() }, [], accounts, weights)).toMatchObject({ rule: 'no_nodes' })
    expect(place({ scope: scope() }, nodes, [], weights)).toMatchObject({ rule: 'no_accounts' })
  })

  it('never falls back to an account the node forbids (the restricted work machine)', () => {
    const work = node('work-pc', { policy: workPolicy, preference: 1 })
    const home = node('home', { preference: 0 })
    const accounts = [
      account('work-account', ['work-pc']),
      account('personal-account', ['home', 'work-pc']),
    ]
    // A job for the work machine runs under the work account, whatever else exists.
    expect(
      place({ node: 'work-pc', scope: scope() }, [work, home], accounts, weights),
    ).toMatchObject({
      ok: true,
      account: { id: 'work-account' },
    })
    // Asking for the personal account there is refused, even though it lists the node.
    const refused = place(
      { node: 'work-pc', account: 'personal-account', scope: scope() },
      [work, home],
      accounts,
      weights,
    )
    expect(refused).toMatchObject({ ok: false, rule: 'account_denied', transient: false })
    // With the work account busy, the job waits; it does not run under the personal one.
    const busy = [{ ...accounts[0], activeWorkers: 1 }, accounts[1]] as PlacementAccount[]
    expect(place({ node: 'work-pc', scope: scope() }, [work, home], busy, weights)).toMatchObject({
      ok: false,
      rule: 'account_busy',
      transient: true,
    })
    // The work account runs nowhere else.
    expect(
      place(
        { node: 'home', account: 'work-account', scope: scope() },
        [work, home],
        accounts,
        weights,
      ),
    ).toMatchObject({
      ok: false,
      rule: 'account_not_bound',
    })
    // Left to choose, the personal account lands on the personal machine only.
    expect(
      place({ account: 'personal-account', scope: scope() }, [work, home], accounts, weights),
    ).toMatchObject({
      ok: true,
      node: { label: 'home' },
    })
  })
})

describe('loop slots (PLAN 5.14, acceptance 16c)', () => {
  const accounts = [account('personal-account', ['a'], { maxConcurrent: 4 })]
  const loopPolicy = (master: Record<string, unknown>) =>
    NodePolicy.parse({
      node: 'a',
      allowedAccounts: ['personal-account'],
      master: { spawnWorkers: true, maxWorkers: 3, adapters: ['claude-code'], ...master },
    })
  const request = { scope: scope(), loop: true }

  it('refuses a loop iteration on a node whose policy does not allow loops', () => {
    const result = place(request, [node('a')], accounts, weights)
    expect(result).toMatchObject({ ok: false, rule: 'loops_disabled', transient: false })
    // The same node takes a job the operator asks for directly.
    expect(place({ scope: scope() }, [node('a')], accounts, weights).ok).toBe(true)
  })

  it('keeps loops inside their own ceiling so a direct job still gets a slot', () => {
    const busy = node('a', {
      policy: loopPolicy({ loops: true, maxLoopWorkers: 1 }),
      activeWorkers: 1,
      loopWorkers: 1,
    })
    const second = place(request, [busy], accounts, weights)
    expect(second).toMatchObject({ ok: false, rule: 'max_loop_workers', transient: true })
    expect(place({ scope: scope() }, [busy], accounts, weights).ok).toBe(true)
  })

  it('uses the lowest of the policy ceiling, maxWorkers and the operator setting', () => {
    const roomy = (loopWorkers: number, master: Record<string, unknown>, maxLoopWorkers = 9) =>
      node('a', {
        policy: loopPolicy({ loops: true, ...master }),
        loopWorkers,
        activeWorkers: loopWorkers,
        limits: { maxWorkers: 9, loops: true, maxLoopWorkers },
      })
    // The policy allows three loop workers, the setting two.
    expect(place(request, [roomy(1, { maxLoopWorkers: 3 }, 2)], accounts, weights).ok).toBe(true)
    expect(place(request, [roomy(2, { maxLoopWorkers: 3 }, 2)], accounts, weights)).toMatchObject({
      ok: false,
      rule: 'max_loop_workers',
    })
    // A setting above the policy does not widen it.
    expect(place(request, [roomy(1, { maxLoopWorkers: 1 })], accounts, weights)).toMatchObject({
      ok: false,
      rule: 'max_loop_workers',
    })
    // maxLoopWorkers above maxWorkers counts as maxWorkers.
    const tight = roomy(1, { maxLoopWorkers: 5, maxWorkers: 1 })
    expect(place(request, [tight], accounts, weights).ok).toBe(false)
  })

  it('applies the limits of the settings inside the policy', () => {
    const limits = { maxWorkers: 1, loops: true, maxLoopWorkers: 1 }
    const busy = node('a', { activeWorkers: 1, limits })
    expect(place({ scope: scope() }, [busy], accounts, weights)).toMatchObject({
      ok: false,
      rule: 'max_workers',
      transient: true,
    })
    // Loops switched off for this node by a setting, although its policy allows them.
    const off = node('a', {
      policy: loopPolicy({ loops: true }),
      limits: { ...limits, maxWorkers: 9, loops: false },
    })
    expect(place(request, [off], accounts, weights)).toMatchObject({
      ok: false,
      rule: 'continuous_disabled',
    })
    // The operator may ask for less free memory than the adapter does, or for more.
    const low = { freeMemMB: 512, totalMemMB: 8192, load1: 1, cores: 4 }
    const frugal = node('a', {
      metrics: low,
      limits: { ...limits, maxWorkers: 9, minFreeMemMB: 256 },
    })
    expect(place({ scope: scope() }, [frugal], accounts, weights).ok).toBe(true)
    const careful = node('a', { limits: { ...limits, maxWorkers: 9, minFreeMemMB: 6000 } })
    expect(place({ scope: scope() }, [careful], accounts, weights)).toMatchObject({
      ok: false,
      rule: 'not_enough_memory',
    })
  })

  it('does not overcommit memory for a loop either', () => {
    const low = node('a', {
      policy: loopPolicy({ loops: true }),
      metrics: { freeMemMB: 512, totalMemMB: 8192, load1: 1, cores: 4 },
    })
    expect(place(request, [low], accounts, weights)).toMatchObject({
      ok: false,
      rule: 'not_enough_memory',
      transient: true,
    })
  })
})

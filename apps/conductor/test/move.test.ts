import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { generateKeyPair, sealTo, sha256Hex } from '@fleetmind/core'
import { MAX_CLOCK_SKEW_MS } from '@fleetmind/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { type Conductor, startConductor } from '../src/conductor.js'
import { loadConductorConfig } from '../src/config.js'
import { packMove, readBundle, receiveMove } from '../src/move-files.js'
import { CONDUCTOR_BUNDLE, Harness, type TestNode, testAdapters, waitFor } from './harness.js'
import { TelegramMock } from './telegram-mock.js'

const TOKEN = '123456:TEST-TOKEN'
const OPERATOR = 1001
const CLI = { via: 'cli' as const, actor: 'cli' }

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })

const sentTo = (mock: TelegramMock) =>
  mock
    .callsOf('sendMessage')
    .filter((call) => Number(call.params.chat_id) === OPERATOR)
    .map((call) => String(call.params.text))

/** The id of every row, per table that has one: what a move must carry over. */
function ids(conductor: Conductor): Record<string, string[]> {
  const { db } = conductor.store
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%'",
    )
    .all() as { name: string }[]
  const out: Record<string, string[]> = {}
  for (const { name } of tables) {
    const columns = db.prepare(`PRAGMA table_info(${name})`).all() as { name: string }[]
    if (!columns.some((column) => column.name === 'id')) continue
    out[name] = (db.prepare(`SELECT id FROM ${name}`).all() as { id: unknown }[]).map((row) =>
      String(row.id),
    )
  }
  return out
}

/** An old conductor on Telegram with an operator, and a node that can take the master. */
async function setup(
  targetCommand: string[] = [process.execPath, CONDUCTOR_BUNDLE],
  options: {
    handoverMs?: number
    startNew?: boolean
    spawn?: boolean
    receiveTimeoutMs?: number
    startDelayMs?: number
  } = {},
) {
  const mock = await TelegramMock.start()
  cleanups.push(() => mock.close())
  const state = { retired: false, next: undefined as Conductor | undefined }
  const h = await Harness.start({
    config: {
      chat: { telegram: { enabled: true, apiRoot: mock.url, pollSeconds: 1 } },
      continuous: { enabled: true },
      approvals: { mode: 'chat' },
    },
    env: { FLEETMIND_TELEGRAM_BOT_TOKEN: TOKEN },
    conductor: {
      onRetired: () => {
        state.retired = true
      },
      moveTiming: {
        handoverMs: options.handoverMs ?? 5000,
        returnMs: 3000,
        chunkBytes: 64 * 1024,
        ...(options.receiveTimeoutMs ? { receiveTimeoutMs: options.receiveTimeoutMs } : {}),
      },
    },
  })
  cleanups.push(() => h.close())
  const target = await h.addNode('home', {
    move: {
      conductorCommand: targetCommand,
      startWaitMs: 5000,
      // The received conductor runs in this test process, against the same Telegram mock,
      // unless the test starts it as a process the way a real node does.
      startConductor: options.spawn
        ? undefined
        : async (configPath) => {
            // A new conductor that never comes up: its URL is wrong or out of reach.
            if (options.startNew === false) return
            if (options.startDelayMs) {
              await new Promise((resolve) => setTimeout(resolve, options.startDelayMs))
            }
            const config = loadConductorConfig(configPath, {})
            state.next = await startConductor({
              config,
              env: {
                FLEETMIND_TELEGRAM_BOT_TOKEN: TOKEN,
                FLEETMIND_CONDUCTOR_DIRS_FILE: process.env.FLEETMIND_CONDUCTOR_DIRS_FILE ?? '',
              },
              adapters: testAdapters(),
              sweepMs: 50,
              timing: { instructionTimeoutMs: 3000 },
            })
            cleanups.push(() => state.next?.stop())
          },
    },
  })
  mock.pushMessage({
    chatId: OPERATOR,
    userId: OPERATOR,
    text: `/pair ${h.conductor.chat.createPairingCode()}`,
  })
  await waitFor(() => sentTo(mock).some((text) => text.startsWith('Paired')), 'pairing')
  return { mock, h, target, state }
}

describe('moving the master to another machine (acceptance 23)', () => {
  it('moves store, vault, nodes and running work, and the old conductor retires', async () => {
    const { mock, h, target, state } = await setup()
    const alpha = await h.addNode('alpha', { artifacts: { scanMs: 100 } })
    await h.allow(alpha, 'personal-account', {
      policy: {
        master: {
          spawnWorkers: true,
          maxWorkers: 4,
          adapters: ['fake'],
          loops: true,
          permissionTierMax: 'edit',
        },
      },
    })
    const away = await h.addNode('away')
    await h.conductor.commands.run('set limits.maxWorkers 3 --node alpha', CLI)
    await h.conductor.commands.run('project new website', CLI)
    // Work that runs through the move and finishes after it.
    const run = h.conductor.workers.spawn({
      prompt:
        '!write out/report.md made before the move\n!sleep 2500\n!echo finished after the move',
      scope: { tier: 'edit' },
      spawnedBy: 'test',
    })
    if (!run.ok) throw new Error(run.message)
    await waitFor(() => alpha.supervisor.size === 1, 'the worker')
    // One record of each kind the plan names: thread, loop, proposal, secret, artifact.
    await h.conductor.commands.run('secret set MOVED_SECRET moved-secret-canary', CLI)
    const thread = h.conductor.threads.open(
      { title: 'before the move', prompt: '!echo thread done', scope: {} },
      { surface: 'test', actor: 'operator' },
    )
    expect(
      await h.conductor.commands.run('loop start nightly --project website --queue list', CLI),
    ).not.toMatch(/^Error/)
    const proposal = h.conductor.engine.proposePolicy(
      'away',
      { node: 'away', allowedAccounts: ['personal-account'] },
      'seen after the move',
      'cli',
    )
    await waitFor(
      () => h.conductor.store.artifactList({ workerIds: [run.workerId] })[0],
      'the artifact',
    )
    // A node that is away during the move.
    await away.agent.stop()
    await waitFor(() => !h.conductor.hub.isOnline(away.id), 'away to be offline')
    const textsOf = (store: typeof h.conductor.store) =>
      store
        .events(run.workerId)
        .filter((event) => event.type === 'text')
        .map((event) => (JSON.parse(event.payload_json) as { text: string }).text)
    // What the worker said before the move, the write included.
    const earlier = await waitFor(() => {
      const said = textsOf(h.conductor.store)
      return said.length > 0 ? said : undefined
    }, 'the worker to say something')
    const before = {
      audit: h.conductor.store.auditRows({ limit: 1 })[0]?.hash,
      operators: h.conductor.store.operators().length,
      ids: ids(h.conductor),
    }
    for (const table of [
      'chat_messages',
      'threads',
      'loops',
      'policy_proposals',
      'approvals',
      'artifacts',
    ]) {
      expect(before.ids[table]?.length, table).toBeGreaterThan(0)
    }

    const port = await freePort()
    const url = `http://127.0.0.1:${port}`
    const moving = h.conductor.commands.run(
      `transfer home --url ${url} --listen 127.0.0.1:${port}`,
      CLI,
    )
    await waitFor(() => h.conductor.moves.frozen, 'the freeze')
    // Sent while the master moves: answered once, by the new conductor.
    mock.pushMessage({ chatId: OPERATOR, userId: OPERATOR, text: '/projects' })
    const answer = await moving
    expect(answer).toMatch(/The master moved to home/)
    const next = await waitFor(() => state.next, 'the new conductor')

    // (d) The nodes that were here moved and pin the new key.
    for (const node of [alpha, target]) {
      await waitFor(() => next.hub.isOnline(node.id), `${node.label} on the new conductor`)
      expect(node.agent.state.config.conductorSignPub).toBe(next.identity.pub)
      expect(node.agent.state.config.conductorUrl).toBe(url)
    }
    expect(next.identity.pub).not.toBe(h.conductor.identity.pub)

    // (a) Everything arrived, the chain verifies, the vault opens, policies verify.
    expect(next.store.verifyAudit()).toMatchObject({ ok: true })
    expect(next.store.auditRows({ action: 'conductor.received', limit: 1 })).toHaveLength(1)
    expect(next.store.auditRows({ limit: 10_000 }).some((row) => row.hash === before.audit)).toBe(
      true,
    )
    expect(next.store.operators()).toHaveLength(before.operators)
    expect(next.settings.get('limits.maxWorkers', { nodeId: alpha.id })).toBe(3)
    expect(next.projects.list().map((p) => p.project)).toContain('website')
    expect(next.policies.active(alpha.id)?.policy.allowedAccounts).toEqual(['personal-account'])
    // Every row of every table is there, and the vault opens: the secret decrypts.
    const after = ids(next)
    for (const [table, list] of Object.entries(before.ids)) {
      expect(after[table], table).toEqual(expect.arrayContaining(list))
    }
    expect(next.store.thread(thread.id)?.title).toBe('before the move')
    expect(next.store.proposal(proposal.id)?.state).toBe('pending')
    expect(await next.vault.secrets.get('MOVED_SECRET')).toBe('moved-secret-canary')

    // (b) The message sent during the move is answered exactly once, after it.
    const answers = () => sentTo(mock).filter((text) => text.includes('website')).length
    await waitFor(() => answers() === 1, 'the answer to /projects')
    // The new conductor sent it, after it received the store; and no second copy follows.
    const received = next.store.auditRows({ action: 'conductor.received', limit: 1 })[0]?.ts ?? 0
    const sent = next.store.db
      .prepare(
        "SELECT m.sent_at FROM chat_messages m JOIN texts t ON t.id = m.body_ref WHERE m.direction = 'out' AND m.state = 'sent' AND t.body LIKE '%website%'",
      )
      .all() as { sent_at: number }[]
    expect(sent).toHaveLength(1)
    expect(sent[0]?.sent_at).toBeGreaterThanOrEqual(received)
    await new Promise((resolve) => setTimeout(resolve, 2500))
    expect(answers()).toBe(1)

    // (c) The worker that ran through the move finished, and its output reached the new store.
    await waitFor(() => next.store.worker(run.workerId)?.state === 'stopped', 'the worker to end')
    // All of it, in order and once: what it said before the move, then what it said after.
    await waitFor(() => textsOf(next.store).includes('finished after the move'), 'the last line')
    expect(textsOf(next.store)).toEqual([...earlier, 'finished after the move'])

    // (f) The node that was away comes back to the old conductor and is sent on.
    expect(state.retired).toBe(false)
    away.agent.start()
    await waitFor(() => next.hub.isOnline(away.id), 'away on the new conductor')

    // (g) Every node moved: the old conductor retires and keeps no key, vault or store.
    await waitFor(() => state.retired, 'the old conductor to retire', 30_000)
    const dir = h.conductor.config.conductor.dataDir
    await waitFor(() => !existsSync(join(dir, 'vault.json')), 'the old data to go')
    expect(existsSync(join(dir, 'fleetmind.sqlite'))).toBe(false)
    expect(existsSync(join(dir, 'vault.key'))).toBe(false)
    // The new conductor works: a job runs on a node that moved.
    expect(next.workers.spawn({ prompt: '!echo hello', spawnedBy: 'test' })).toMatchObject({
      ok: true,
      node: 'alpha',
    })
  }, 60_000)

  it('a copy that does not match rolls back, and nothing changed for the nodes', async () => {
    // A target whose conductor program answers with a properly signed but wrong digest.
    const key = generateKeyPair('ed25519')
    const h0 = await Harness.start()
    const script = join(h0.dir, '..', `fake-conductor-${process.pid}-${Date.now()}.mjs`)
    await h0.close()
    writeFileSync(
      script,
      `import { createPrivateKey, sign } from 'node:crypto'
const args = process.argv.slice(2)
const key = ${JSON.stringify(key)}
if (args[0] === 'transfer-check') console.log(JSON.stringify({ version: '0.1.0' }))
else if (args[0] === 'transfer-receive') {
  const move = args[args.indexOf('--move') + 1]
  const digest = { tables: { audit: 1 }, auditHead: 'not-this-store' }
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(key.priv, 'base64url')])
  const message = JSON.stringify(['fleetmind-move-v1', move, digest, key.pub])
  const sig = sign(null, Buffer.from(message), createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })).toString('base64url')
  console.log(JSON.stringify({ digest, signPub: key.pub, sig }))
}`,
    )
    cleanups.push(() => rmSync(script, { force: true }))
    const { mock, h, target } = await setup([process.execPath, script])
    const alpha = await h.addNode('alpha')
    await h.allow(alpha, 'personal-account')
    const pinned = alpha.agent.state.config.conductorSignPub

    const port = await freePort()
    const answer = await h.conductor.commands.run(
      `transfer home --url http://127.0.0.1:${port}`,
      CLI,
    )
    expect(answer).toMatch(/The master stays here: the copy on home does not match/)
    expect(h.conductor.moves.frozen).toBe(false)
    expect(
      h.conductor.store.auditRows({ action: 'conductor.move_rolled_back', limit: 1 }),
    ).toHaveLength(1)
    expect(h.conductor.moves.status()).toBe('No move of the master is in progress.')
    expect(existsSync(join(target.dir, 'conductor'))).toBe(false)
    // The nodes never left, and the conductor works as before.
    expect(alpha.agent.state.config.conductorSignPub).toBe(pinned)
    expect(alpha.agent.state.handover).toBeNull()
    await waitFor(() => h.conductor.hub.isOnline(alpha.id), 'alpha back')
    mock.pushMessage({ chatId: OPERATOR, userId: OPERATOR, text: '/nodes' })
    await waitFor(() => sentTo(mock).some((text) => text.includes('alpha: online')), 'an answer')
    expect(
      h.conductor.workers.spawn({ prompt: '!echo still here', spawnedBy: 'test' }),
    ).toMatchObject({ ok: true })
  }, 60_000)

  /** A target whose conductor program unpacks a copy slowly, after the old one gave up. */
  async function slowTarget() {
    const h0 = await Harness.start()
    const script = join(h0.dir, '..', `slow-conductor-${process.pid}-${Date.now()}.mjs`)
    await h0.close()
    writeFileSync(
      script,
      `import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const args = process.argv.slice(2)
const at = (flag) => args[args.indexOf(flag) + 1]
if (args[0] === 'transfer-check') console.log(JSON.stringify({ version: '0.1.0' }))
else if (args[0] === 'transfer-receive') {
  await new Promise((resolve) => setTimeout(resolve, 1500))
  mkdirSync(at('--dir'), { recursive: true })
  writeFileSync(join(at('--dir'), 'fleetmind.sqlite'), 'store')
  writeFileSync(join(at('--dir'), 'received.json'), JSON.stringify({ moveId: at('--move') }))
  console.log(JSON.stringify({}))
}`,
    )
    cleanups.push(() => rmSync(script, { force: true }))
    return setup([process.execPath, script], { receiveTimeoutMs: 500 })
  }

  it('a copy unpacked after the rollback does not stay on the target', async () => {
    const { h, target } = await slowTarget()
    const port = await freePort()
    const answer = await h.conductor.commands.run(
      `transfer home --url http://127.0.0.1:${port}`,
      CLI,
    )
    expect(answer).toMatch(/The master stays here/)
    // The store and the vault key it unpacks go, and the machine can take a later move.
    await new Promise((resolve) => setTimeout(resolve, 2000))
    expect(existsSync(join(target.dir, 'conductor'))).toBe(false)
    expect(h.conductor.store.kvGet('move.discards')).toBe('[]')
  }, 60_000)

  it('a target away during the rollback drops its copy when it reconnects', async () => {
    const { h, target } = await slowTarget()
    const port = await freePort()
    const moving = h.conductor.commands.run(`transfer home --url http://127.0.0.1:${port}`, CLI)
    await waitFor(() => h.conductor.moves.current()?.state === 'verifying', 'verifying')
    await target.agent.stop()
    expect(await moving).toMatch(/The master stays here/)
    await waitFor(() => existsSync(join(target.dir, 'conductor', 'received.json')), 'unpacked')
    // Kept across a restart of the old conductor too.
    const restarted = await h.restartConductor()
    expect(restarted.store.kvGet('move.discards')).toMatch(/"nodeId"/)
    target.agent.start()
    await waitFor(() => !existsSync(join(target.dir, 'conductor')), 'the copy dropped')
    await waitFor(() => restarted.store.kvGet('move.discards') === '[]', 'nothing left to tell')
  }, 60_000)

  it('a new conductor that does not come up rolls the move back', async () => {
    const { h, target } = await setup(undefined, { spawn: true })
    const alpha = await h.addNode('alpha')
    await h.allow(alpha, 'personal-account')
    const pinned = alpha.agent.state.config.conductorSignPub
    // Its port is taken on the target, so the new conductor dies at start.
    const busy = createServer((socket) => socket.destroy())
    await new Promise<void>((resolve) => busy.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>((resolve) => busy.close(() => resolve())))
    const { port } = busy.address() as { port: number }
    const answer = await h.conductor.commands.run(
      `transfer home --url http://127.0.0.1:${port} --listen 127.0.0.1:${port}`,
      CLI,
    )
    expect(answer).toMatch(
      /The master stays here: home could not start the conductor: .*did not come up/,
    )
    expect(h.conductor.moves.frozen).toBe(false)
    expect(existsSync(join(target.dir, 'conductor'))).toBe(false)
    expect(alpha.agent.state.config.conductorSignPub).toBe(pinned)
    expect(alpha.agent.state.handover).toBeNull()
    await waitFor(() => h.conductor.hub.isOnline(alpha.id), 'alpha back')
    expect(
      h.conductor.workers.spawn({ prompt: '!echo still here', spawnedBy: 'test' }),
    ).toMatchObject({ ok: true })
  }, 60_000)

  it('two moves asked at once: only one runs', async () => {
    const { h } = await setup(undefined, { handoverMs: 1500, startNew: false })
    const port = await freePort()
    const transfer = () =>
      h.conductor.commands.run(`transfer home --url http://127.0.0.1:${port}`, CLI)
    const answers = await Promise.all([transfer(), transfer()])
    expect(answers.filter((answer) => /already in progress/.test(answer))).toHaveLength(1)
    expect(h.conductor.store.auditRows({ action: 'conductor.move_started' })).toHaveLength(1)
  }, 60_000)

  it('a start whose answer is lost does not roll back under the new conductor', async () => {
    // The target starts the conductor, but only after the old one stopped waiting for it.
    const { h, target, state } = await setup(undefined, {
      // Long enough for a slow machine to verify the copy; the start comes after it.
      receiveTimeoutMs: 6000,
      startDelayMs: 9000,
    })
    const port = await freePort()
    const answer = await h.conductor.commands.run(
      `transfer home --url http://127.0.0.1:${port}`,
      CLI,
    )
    expect(answer).toMatch(/The master moved to home/)
    expect(h.conductor.moves.frozen).toBe(true)
    expect(h.conductor.moves.current()?.state).toBe('redirecting')
    expect(await h.conductor.commands.run('transfer status', CLI)).toMatch(/did not confirm/)
    expect(h.conductor.store.auditRows({ action: 'conductor.start_unconfirmed' })).toHaveLength(1)
    expect(h.conductor.store.auditRows({ action: 'conductor.move_rolled_back' })).toHaveLength(0)
    // The new conductor came up with its data, which no discard removed.
    await waitFor(() => state.next !== undefined, 'the new conductor')
    expect(existsSync(join(target.dir, 'conductor', 'fleetmind.sqlite'))).toBe(true)
    expect(existsSync(join(target.dir, 'conductor', 'received.json'))).toBe(false)
  }, 60_000)

  it('the grace period retires only once the new conductor is known to run', async () => {
    const h = await Harness.start({ conductor: { moveTiming: { graceMs: 0 } } })
    cleanups.push(() => h.close())
    const { store, moves } = h.conductor
    const target = await h.addNode('home')
    await target.agent.stop()
    await waitFor(() => !h.conductor.hub.isOnline(target.id), 'home away')
    store.addMove({
      id: 'mov_g',
      target_node_id: target.id,
      new_url: 'http://x',
      started_by: 'cli',
    })
    store.setMove('mov_g', { state: 'redirecting', switched_at: store.now() - 1000 })
    // No node is here and none ever moved, and the start was never confirmed: keep the data.
    moves.tick()
    expect(store.move('mov_g')?.state).toBe('redirecting')
    store.kvSet('move.started', 'mov_g')
    moves.tick()
    expect(store.move('mov_g')?.state).toBe('done')
  })

  it('does not retire while the nodes cannot reach the new conductor', async () => {
    const { h, target } = await setup(undefined, { handoverMs: 1500, startNew: false })
    const alpha = await h.addNode('alpha')
    await h.allow(alpha, 'personal-account')
    const port = await freePort()
    const answer = await h.conductor.commands.run(
      `transfer home --url http://127.0.0.1:${port}`,
      CLI,
    )
    expect(answer).toMatch(/The master moved to home/)
    // Every node took the handover, found nobody at the URL and came back once it ran out.
    await waitFor(() => alpha.agent.state.handover === null, 'alpha giving up on the new URL')
    await waitFor(() => h.conductor.hub.isOnline(alpha.id), 'alpha back here')
    await waitFor(() => h.conductor.hub.isOnline(target.id), 'home back here')
    await new Promise((resolve) => setTimeout(resolve, 2500))
    const dir = h.conductor.config.conductor.dataDir
    expect(existsSync(join(dir, 'vault.json'))).toBe(true)
    expect(h.conductor.moves.current()?.state).toBe('redirecting')
    // The host CLI changes nothing a store about to go would lose.
    expect(await h.conductor.commands.run('project new lost', CLI)).toMatch(/moving to another/)
    expect(await h.conductor.commands.run('transfer status', CLI)).toMatch(/redirecting/)
  }, 60_000)

  it('a restart in the middle of a move rolls it back, or after the switch stays frozen', async () => {
    const h = await Harness.start()
    cleanups.push(() => h.close())
    const target = await h.addNode('home')
    const { store } = h.conductor
    store.addMove({
      id: 'mov_cut',
      target_node_id: target.id,
      new_url: 'http://example.com',
      started_by: 'cli',
    })
    store.setMove('mov_cut', { state: 'copying' })
    const restarted = await h.restartConductor()
    const discards: string[] = []
    restarted.hub.on('instruction', (_nodeId, instruction) => {
      if (instruction.op === 'conductor.discard') discards.push(instruction.moveId)
    })
    expect(restarted.store.move('mov_cut')).toMatchObject({ state: 'rolled_back' })
    expect(restarted.moves.frozen).toBe(false)
    await waitFor(() => discards.includes('mov_cut'), 'the target told to drop its copy')
    // A later move can start: nothing is left in progress.
    expect(restarted.moves.current()).toBeUndefined()

    restarted.store.addMove({
      id: 'mov_done',
      target_node_id: target.id,
      new_url: 'http://example.com',
      started_by: 'cli',
    })
    restarted.store.setMove('mov_done', {
      state: 'redirecting',
      switched_at: restarted.store.now(),
    })
    const again = await h.restartConductor()
    expect(again.moves.frozen).toBe(true)
    expect(again.workers.spawn({ prompt: '!echo no', spawnedBy: 'test' })).toMatchObject({
      ok: false,
    })
    expect(await again.commands.run('set limits.maxWorkers 2', CLI)).toMatch(/moving to another/)
  }, 60_000)

  it('a cancel before the switch rolls back', async () => {
    const { mock, h, target } = await setup()
    const alpha = await h.addNode('alpha')
    await h.allow(alpha, 'personal-account')
    const pinned = alpha.agent.state.config.conductorSignPub
    // The operator cancels while the copy is on its way.
    h.conductor.hub.on('instruction', (_nodeId, instruction) => {
      if (instruction.op === 'conductor.chunk') h.conductor.moves.cancel('cli')
    })
    const port = await freePort()
    const answer = await h.conductor.commands.run(
      `transfer home --url http://127.0.0.1:${port}`,
      CLI,
    )
    expect(answer).toBe('The master stays here: cancelled. Nothing changed for the nodes.')
    expect(h.conductor.moves.frozen).toBe(false)
    expect(target.agent.state.handover).toBeNull()
    expect(h.conductor.store.auditRows({ action: 'conductor.move_cancel', limit: 1 })).toHaveLength(
      1,
    )
    expect(h.conductor.moves.cancel('cli')).toBe('No move of the master is in progress.')
    // The nodes never left, and the conductor works as before (acceptance 23e).
    expect(alpha.agent.state.config.conductorSignPub).toBe(pinned)
    expect(alpha.agent.state.handover).toBeNull()
    expect(existsSync(join(target.dir, 'conductor'))).toBe(false)
    await waitFor(() => h.conductor.hub.isOnline(alpha.id), 'alpha online')
    mock.pushMessage({ chatId: OPERATOR, userId: OPERATOR, text: '/nodes' })
    await waitFor(() => sentTo(mock).some((text) => text.includes('alpha: online')), 'an answer')
    const run = h.conductor.workers.spawn({ prompt: '!echo still here', spawnedBy: 'test' })
    expect(run).toMatchObject({ ok: true, node: 'alpha' })
    if (run.ok) {
      await waitFor(() => h.conductor.store.worker(run.workerId)?.state === 'stopped', 'the job')
    }
  }, 60_000)

  it("the bundle sent to the target leaves the old conductor's signing key behind", async () => {
    const h = await Harness.start()
    cleanups.push(() => h.close())
    const c = h.conductor
    const snapshot = join(c.config.conductor.dataDir, 'move-test.sqlite')
    await c.store.backup(snapshot)
    const pack = (oldSignPub?: string) => {
      const bundle = readBundle(
        packMove({
          moveId: 'mov_test',
          dataDir: c.config.conductor.dataDir,
          snapshot,
          masterKey: Buffer.alloc(32),
          config: c.config,
          oldSignPub,
        }),
      )
      const file = bundle.files.find(([name]) => name === 'vault.json')?.[1] as Buffer
      const vault = JSON.parse(file.toString('utf8'))
      return { bundle, entries: Object.keys(vault.entries) }
    }
    // A backup keeps the identity, so a restore is the same conductor.
    expect(pack().entries).toContain('_internal/identity')
    const moved = pack(c.identity.pub)
    expect(moved.entries).not.toContain('_internal/identity')
    expect(moved.bundle.oldSignPub).toBe(c.identity.pub)
  })

  it('a copy that fails its checks on the target leaves nothing there', async () => {
    const h = await Harness.start()
    cleanups.push(() => h.close())
    const c = h.conductor
    const snapshot = join(c.config.conductor.dataDir, 'move-test.sqlite')
    await c.store.backup(snapshot)
    // Packed with the wrong vault key: the vault check fails after the files are written.
    const bundle = join(h.dir, 'bundle')
    writeFileSync(
      bundle,
      packMove({
        moveId: 'mov_test',
        dataDir: c.config.conductor.dataDir,
        snapshot,
        masterKey: Buffer.alloc(32),
        config: c.config,
      }),
    )
    const dir = join(h.dir, 'received')
    const receive = () =>
      receiveMove({ bundle, dir, url: 'http://127.0.0.1:1', moveId: 'mov_test' })
    expect(receive).toThrow(/cannot be decrypted/)
    // No vault key or store stays behind, so the machine can take a later move.
    expect(existsSync(dir)).toBe(false)
    expect(receive).toThrow(/cannot be decrypted/)
  })

  it('a snapshot that fails its hash leaves no opened chunk on the target', async () => {
    const h = await Harness.start()
    cleanups.push(() => h.close())
    const target = await h.addNode('home')
    const node = h.conductor.store.node(target.id)
    const moveId = 'mov_test'
    const chunk = await h.conductor.hub.instruct(target.id, {
      op: 'conductor.chunk',
      moveId,
      index: 0,
      total: 1,
      data: sealTo(node?.box_pubkey ?? '', Buffer.from('vault key and store'), `${moveId}:0`),
    })
    expect(chunk.ok).toBe(true)
    const incoming = join(target.dir, 'incoming', moveId)
    expect(existsSync(incoming)).toBe(true)

    const receive = await h.conductor.hub.instruct(target.id, {
      op: 'conductor.receive',
      moveId,
      total: 1,
      sha256: sha256Hex('something else'),
      url: 'http://127.0.0.1:1',
    })

    expect(receive).toMatchObject({ ok: false, code: 'hash_mismatch' })
    // The opened chunks hold the vault key: they go with the failed step, not at a later discard.
    expect(existsSync(incoming)).toBe(false)
  })

  it('a node refuses an expired handover, and moving is for the host only', async () => {
    const h = await Harness.start()
    cleanups.push(() => h.close())
    const node: TestNode = await h.addNode('alpha')
    const result = await h.conductor.hub.instruct(node.id, {
      op: 'conductor.handover',
      url: 'http://127.0.0.1:9',
      signPub: generateKeyPair('ed25519').pub,
      until: Date.now() - MAX_CLOCK_SKEW_MS,
    })
    expect(result).toMatchObject({ ok: false, code: 'expired' })
    expect(node.agent.state.handover).toBeNull()
    const chat = { via: 'chat' as const, actor: 'operator' }
    expect(await h.conductor.commands.run('transfer alpha --url http://example.com', chat)).toMatch(
      /from the conductor host/,
    )
    expect(await h.conductor.commands.run('transfer alpha', CLI)).toMatch(/usage: transfer/)
  })
})

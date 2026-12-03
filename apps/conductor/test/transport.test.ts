import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { generateKeyPair, type KeyPair, randomToken, signDetached } from '@fleetmind/core'
import { enrol, hostMetrics } from '@fleetmind/node'
import {
  type Instruction,
  MAX_CLOCK_SKEW_MS,
  NodePolicy,
  PROTOCOL_VERSION,
  signInstruction,
  transcript,
} from '@fleetmind/protocol'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { FaultProxy, Harness, sleep, type TestNode, waitFor } from './harness.js'

let h: Harness
beforeEach(async () => {
  h = await Harness.start()
})
afterEach(() => h.close())

const audit = (action: string) =>
  h.conductor.store.auditRows({ action, limit: 50 }).map((row) => ({
    target: row.target,
    ...(JSON.parse(row.detail_json) as Record<string, unknown>),
  }))

const localAudit = (node: TestNode, action: string) =>
  node.agent.state.auditEntries().filter((entry) => entry.action === action)

const edit = (path: string, change: (json: Record<string, unknown>) => void) => {
  const json = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  change(json)
  writeFileSync(path, JSON.stringify(json))
}

/** Enrols a node without starting it, so the test can tamper with its files first. */
async function enrolOnly(label: string): Promise<{ dir: string; id: string }> {
  const dir = join(h.dir, `manual-${label}`)
  const config = await enrol(h.conductor.enrolment.createCode(label, 'test'), dir)
  return { dir, id: config.nodeId }
}

/** A conductor-signed instruction built by hand, to probe what the node itself checks. */
function sign(
  node: TestNode,
  overrides: Partial<Instruction> = {},
  key = h.conductor.identity.priv,
) {
  const now = Date.now()
  const instruction = {
    op: 'policy.set',
    nodeId: node.id,
    counter: h.conductor.store.reserveInstruction(node.id),
    issuedAt: now,
    expiresAt: now + 60_000,
    version: 7,
    policy: NodePolicy.parse({ node: node.label }),
    ...overrides,
  } as Instruction
  return { counter: instruction.counter, frame: signInstruction(key, instruction) }
}

describe('mutual authentication (acceptance 2)', () => {
  it('a node with a wrong conductor key pin refuses to connect', async () => {
    const { dir, id } = await enrolOnly('alpha')
    edit(join(dir, 'node.json'), (config) => {
      config.conductorSignPub = generateKeyPair('ed25519').pub
    })
    const agent = h.agent(dir, 'alpha')
    agent.start()
    try {
      await waitFor(
        () => agent.state.auditEntries().some((entry) => entry.action === 'conductor.rejected'),
        'the node to reject the conductor',
      )
      await sleep(150)
      expect(agent.connected).toBe(false)
      expect(h.conductor.hub.isOnline(id)).toBe(false)
    } finally {
      await agent.stop()
    }
  })

  it('a node with an unregistered key or an unknown id is refused', async () => {
    const { dir, id } = await enrolOnly('alpha')
    edit(join(dir, 'keys.json'), (keys) => {
      keys.sign = generateKeyPair('ed25519')
    })
    const agent = h.agent(dir, 'alpha')
    agent.start()
    await waitFor(() => audit('node.auth_refused').length > 0, 'the conductor to refuse the key')
    await agent.stop()
    expect(audit('node.auth_refused')[0]).toEqual({ target: id, reason: 'bad_signature' })
    expect(h.conductor.hub.isOnline(id)).toBe(false)

    edit(join(dir, 'node.json'), (config) => {
      config.nodeId = 'node_never_enrolled'
    })
    const stranger = h.agent(dir, 'alpha')
    stranger.start()
    await waitFor(
      () => h.logs.some((line) => line.includes('unknown_node')),
      'the unknown node to be refused',
    )
    await stranger.stop()
    expect(h.conductor.hub.online()).toEqual([])
  })

  it('rejects a replayed handshake', async () => {
    const proxy = await FaultProxy.start(`${h.conductor.url.replace('http', 'ws')}/v1/ws`)
    try {
      const node = await h.addNode('alpha', { wsUrl: proxy.url })
      const [hello, auth] = proxy.seen.filter((f) => f.direction === 'toConductor' && !f.isBinary)
      await node.agent.stop()

      // Someone who recorded the handshake replays it word for word.
      const socket = new WebSocket(`${h.conductor.url.replace('http', 'ws')}/v1/ws`)
      const replies: string[] = []
      socket.on('message', (data) => replies.push(String(data)))
      await new Promise((resolve) => socket.once('open', resolve))
      socket.send(String(hello?.data))
      await waitFor(() => replies.length === 1, 'a fresh challenge')
      socket.send(String(auth?.data))
      await new Promise((resolve) => socket.once('close', resolve))

      expect(JSON.parse(replies[1] ?? '{}')).toMatchObject({ t: 'error', code: 'bad_signature' })
      expect(h.conductor.hub.isOnline(node.id)).toBe(false)
    } finally {
      proxy.close()
    }
  })

  it.each([
    ['removed', (id: string) => h.conductor.removeNode(id, 'test')],
    [
      're-keyed',
      (id: string) => {
        const fresh = generateKeyPair('ed25519').pub
        h.conductor.store.setNodeKeys(id, fresh, generateKeyPair('x25519').pub)
      },
    ],
  ])('refuses the old key of a node %s between the challenge and its answer', async (_, change) => {
    const { dir, id } = await enrolOnly('alpha')
    const keys = JSON.parse(readFileSync(join(dir, 'keys.json'), 'utf8')) as { sign: KeyPair }
    const socket = new WebSocket(`${h.conductor.url.replace('http', 'ws')}/v1/ws`)
    const replies: Record<string, unknown>[] = []
    socket.on('message', (data) => replies.push(JSON.parse(String(data))))
    await new Promise((resolve) => socket.once('open', resolve))
    const hello = { nonce: randomToken(32), eph: generateKeyPair('x25519').pub }
    socket.send(JSON.stringify({ t: 'hello', protocol: PROTOCOL_VERSION, nodeId: id, ...hello }))
    await waitFor(() => replies.length === 1, 'the challenge')
    const challenge = replies[0] as { nonce: string; eph: string }

    change(id)
    const sig = signDetached(keys.sign.priv, transcript('node', id, hello, challenge))
    socket.send(JSON.stringify({ t: 'auth', sig }))
    await new Promise((resolve) => socket.once('close', resolve))

    expect(replies[1]).toMatchObject({ t: 'error' })
    expect(h.conductor.hub.isOnline(id)).toBe(false)
  })

  it('rejects a replayed message in either direction and recovers', async () => {
    const proxy = await FaultProxy.start(`${h.conductor.url.replace('http', 'ws')}/v1/ws`)
    try {
      const node = await h.addNode('alpha', { wsUrl: proxy.url })
      await waitFor(() => node.agent.state.policyVersion === 1, 'the first policy')
      const once = (direction: 'toConductor' | 'toNode') => {
        let fired = false
        proxy.decide = (frame) => {
          if (fired || frame.direction !== direction || !frame.isBinary) return 'pass'
          fired = true
          return 'duplicate'
        }
      }

      // Node to conductor: the next sealed frame arrives twice.
      let sessions = h.sessions(node.id)
      once('toConductor')
      await waitFor(
        () => audit('session.rejected').length === 1,
        'the conductor to end the session',
      )
      expect(audit('session.rejected')[0]).toMatchObject({ target: node.id })
      await h.nextSession(node, sessions)

      // Conductor to node: a signed instruction arrives twice. It runs once.
      sessions = h.sessions(node.id)
      once('toNode')
      const next = h.conductor.policies.set(node.id, NodePolicy.parse({ node: 'alpha' }), 'test')
      // The session dies before the answer comes back, so the answer itself may be lost.
      await h.conductor.hub.instruct(node.id, {
        op: 'policy.set',
        version: next.version,
        policy: next.policy,
      })
      await waitFor(
        () => localAudit(node, 'session.rejected').length === 1,
        'the node to end the session',
      )
      expect(node.agent.state.policyVersion).toBe(2)

      // Reconnecting re-sends nothing: the node already holds the active version.
      await h.nextSession(node, sessions)
      await sleep(100)
      const executed = localAudit(node, 'instruction.executed').map((entry) => entry.detail.op)
      expect(executed).toEqual(['policy.set', 'policy.set'])
    } finally {
      proxy.close()
    }
  })

  it('tells an incompatible node which protocol it speaks', async () => {
    const socket = new WebSocket(`${h.conductor.url.replace('http', 'ws')}/v1/ws`)
    const replies: string[] = []
    socket.on('message', (data) => replies.push(String(data)))
    await new Promise((resolve) => socket.once('open', resolve))
    socket.send(JSON.stringify({ t: 'hello', protocol: 2, nodeId: 'node_x', nonce: 'n', eph: 'e' }))
    await new Promise((resolve) => socket.once('close', resolve))
    expect(JSON.parse(replies[0] ?? '{}')).toMatchObject({
      code: 'unsupported_protocol',
      message: expect.stringMatching(/unsupported protocol 2: this build speaks protocol 1/),
    })
  })
})

describe('signed instructions on the node', () => {
  it('runs a valid instruction and refuses forged, misaddressed, replayed, expired and unknown ones', async () => {
    const node = await h.addNode('alpha')
    const other = await h.addNode('beta')
    const send = (signed: ReturnType<typeof sign>) =>
      h.conductor.hub.sendInstructionFrame(node.id, signed.counter, signed.frame)

    const valid = sign(node)
    expect(await send(valid)).toEqual({ ok: true })
    expect(node.agent.state.policyVersion).toBe(7)

    const cases: [string, ReturnType<typeof sign>][] = [
      ['bad_signature', sign(node, {}, generateKeyPair('ed25519').priv)],
      ['wrong_node', sign(node, { nodeId: other.id })],
      ['replayed', valid],
      ['expired', sign(node, { expiresAt: Date.now() - MAX_CLOCK_SKEW_MS })],
      ['malformed', sign(node, { op: 'shell.exec' } as unknown as Partial<Instruction>)],
      ['wrong_node', sign(node, { policy: NodePolicy.parse({ node: 'beta' }) })],
    ]
    for (const [code, signed] of cases) {
      expect(await send(signed), code).toMatchObject({ ok: false, code })
    }
    // Nothing above changed the node, and each refusal is in its local record.
    expect(node.agent.state.policyVersion).toBe(7)
    expect(localAudit(node, 'instruction.rejected').map((entry) => entry.detail.code)).toEqual([
      'bad_signature',
      'wrong_node',
      'replayed',
      'expired',
      'malformed',
    ])
    expect(localAudit(node, 'instruction.refused').map((entry) => entry.detail.code)).toEqual([
      'wrong_node',
    ])
  })

  it('refuses a handover of the conductor role not signed by the pinned key (acceptance 23d)', async () => {
    const node = await h.addNode('alpha')
    const pinned = node.agent.state.config.conductorSignPub
    const handover = {
      op: 'conductor.handover',
      url: 'http://127.0.0.1:9',
      signPub: generateKeyPair('ed25519').pub,
      until: Date.now() + 60_000,
      // Not part of a handover: drop the defaults of sign().
      version: undefined,
      policy: undefined,
    } as unknown as Partial<Instruction>
    const forged = sign(node, handover, generateKeyPair('ed25519').priv)
    expect(
      await h.conductor.hub.sendInstructionFrame(node.id, forged.counter, forged.frame),
    ).toMatchObject({
      ok: false,
      code: 'bad_signature',
    })
    expect(node.agent.state.handover).toBeNull()
    expect(node.agent.state.config.conductorSignPub).toBe(pinned)
    expect(localAudit(node, 'instruction.rejected').map((entry) => entry.detail.code)).toEqual([
      'bad_signature',
    ])
    // The same handover signed by the pinned key is taken: the refusal was the signature alone.
    const valid = sign(node, handover)
    expect(await h.conductor.hub.sendInstructionFrame(node.id, valid.counter, valid.frame)).toEqual(
      {
        ok: true,
      },
    )
    expect(node.agent.state.handover).not.toBeNull()
  })

  it('keeps the instruction counter across a node restart', async () => {
    const node = await h.addNode('alpha')
    const first = sign(node)
    expect(await h.conductor.hub.sendInstructionFrame(node.id, first.counter, first.frame)).toEqual(
      { ok: true },
    )
    await node.agent.stop()

    const restarted = h.agent(node.dir, 'alpha')
    restarted.start()
    try {
      await waitFor(
        () => h.conductor.hub.isOnline(node.id) && restarted.connected,
        'the restarted node',
      )
      const replay = await h.conductor.hub.sendInstructionFrame(node.id, first.counter, first.frame)
      expect(replay).toMatchObject({ ok: false, code: 'replayed' })
    } finally {
      await restarted.stop()
    }
  })

  it('notices when the conductor store is behind the node', async () => {
    const node = await h.addNode('alpha')
    await waitFor(() => node.agent.state.policyVersion === 1, 'the first policy')
    // As if the database had been restored from a backup taken before the last instruction.
    h.conductor.store.db
      .prepare('UPDATE nodes SET instr_counter = 1, instr_hash = NULL WHERE id = ?')
      .run(node.id)
    node.agent.dropConnection()
    await waitFor(() => audit('audit.mismatch').length === 1, 'the mismatch to be audited')
    expect(audit('audit.mismatch')[0]).toMatchObject({ target: node.id, storeCounter: 1 })
  })
})

describe('sessions', () => {
  it('a frame the conductor fails to handle is logged and the session goes on', async () => {
    const node = await h.addNode('alpha')
    let thrown = 0
    h.conductor.hub.prependListener('frame', () => {
      thrown++
      throw new Error('handler bug')
    })
    await waitFor(() => thrown >= 2, 'two frames')
    expect(h.conductor.hub.isOnline(node.id)).toBe(true)
    expect(h.logs.join('\n')).toContain('handling a node frame failed')
  })

  it('reports metrics', async () => {
    // The host's real numbers, not the harness's fixed ones.
    const node = await h.addNode('alpha', { metrics: hostMetrics })
    const metrics = await waitFor(
      () => h.conductor.store.node(node.id)?.last_metrics_json,
      'metrics',
    )
    expect(JSON.parse(metrics)).toMatchObject({
      t: 'metrics',
      runningWorkers: 0,
      // The node reports the sandbox the host has: none here, bwrap or sandbox-exec elsewhere.
      sandbox: expect.stringMatching(/^(none|bwrap|sandbox-exec)$/),
      cores: expect.any(Number),
      freeMemMB: expect.any(Number),
    })
    expect(JSON.parse(metrics).totalMemMB).toBeGreaterThan(JSON.parse(metrics).freeMemMB)
  })

  it('survives delay, and resets on dropped or reordered frames', async () => {
    const proxy = await FaultProxy.start(`${h.conductor.url.replace('http', 'ws')}/v1/ws`)
    try {
      const node = await h.addNode('alpha', { wsUrl: proxy.url })
      const policy = NodePolicy.parse({ node: 'alpha' })
      const instruct = (version: number) =>
        h.conductor.hub.instruct(node.id, { op: 'policy.set', version, policy })

      proxy.decide = () => ({ delayMs: 40 })
      expect((await instruct(2)).ok).toBe(true)
      expect(audit('session.rejected')).toHaveLength(0)

      for (const [fault, version] of [
        ['drop', 3],
        ['hold', 4],
      ] as const) {
        let fired = false
        const rejected = audit('session.rejected').length
        const sessions = h.sessions(node.id)
        proxy.decide = (frame) => {
          if (fired || frame.direction !== 'toConductor' || !frame.isBinary) return 'pass'
          fired = true
          return fault
        }
        await waitFor(
          () => audit('session.rejected').length === rejected + 1,
          `a reset after ${fault}`,
        )
        proxy.decide = () => 'pass'
        await h.nextSession(node, sessions)
        // The fresh session works and the instruction counter kept moving forward.
        expect((await instruct(version)).ok, fault).toBe(true)
        expect(node.agent.state.policyVersion).toBe(version)
      }
    } finally {
      proxy.close()
    }
  })

  it('reconnects after the conductor restarts, with nothing to re-send', async () => {
    const node = await h.addNode('alpha')
    await waitFor(() => node.agent.state.policyVersion === 1, 'the first policy')
    const executed = localAudit(node, 'instruction.executed').length

    await h.restartConductor()
    await waitFor(() => h.conductor.hub.isOnline(node.id) && node.agent.connected, 'reconnect')
    await sleep(100)
    expect(localAudit(node, 'instruction.executed')).toHaveLength(executed)
    expect(h.conductor.policies.active(node.id)).toMatchObject({ version: 1 })
  })

  it('revocation deletes the key, closes the socket and keeps the node out', async () => {
    const node = await h.addNode('alpha')
    h.conductor.removeNode(node.id, 'test')
    await waitFor(() => !h.conductor.hub.isOnline(node.id), 'the socket to close')
    expect(h.conductor.store.node(node.id)).toMatchObject({ status: 'removed', pubkey: null })
    // The node was told and stopped by itself.
    await waitFor(() => node.agent.state.removed, 'the node to learn it was removed')

    // A copy of its key (stolen, or a node that ignores the notice) gets nowhere.
    edit(join(node.dir, 'state.json'), (state) => {
      state.removed = false
    })
    const stubborn = h.agent(node.dir, 'alpha')
    stubborn.start()
    await waitFor(
      () => h.logs.some((line) => line.includes('unknown_node')),
      'the reconnect to be refused',
    )
    await stubborn.stop()
    expect(h.conductor.hub.isOnline(node.id)).toBe(false)
    // The label is free again.
    expect(() => h.conductor.enrolment.createCode('alpha', 'test')).not.toThrow()
  })

  it('rotates a node key without dropping the session', async () => {
    const node = await h.addNode('alpha')
    const before = h.conductor.store.node(node.id)?.pubkey
    const sessions = h.sessions(node.id)
    await h.conductor.rotateNodeKey(node.id, 'test')
    const after = h.conductor.store.node(node.id)?.pubkey
    expect(after).not.toBe(before)
    expect(h.conductor.hub.isOnline(node.id)).toBe(true)
    expect(h.sessions(node.id)).toBe(sessions)

    // The next session authenticates with the new key and the old one is gone for good.
    node.agent.dropConnection()
    await h.nextSession(node, sessions)
    const policy = NodePolicy.parse({ node: 'alpha' })
    const sent = await h.conductor.hub.instruct(node.id, { op: 'policy.set', version: 9, policy })
    expect(sent.ok).toBe(true)
    expect(node.agent.state.keys.sign.pub).toBe(after)
    expect(node.agent.state.keys.next).toBeUndefined()
    expect(audit('node.key_rotated')).toHaveLength(1)
  })

  it('goes back to the current key when the conductor never stored the rotated one', async () => {
    const node = await h.addNode('alpha')
    const sessions = h.sessions(node.id)
    const current = node.agent.state.keys.sign.pub
    // The node offered new keys, but the answer never reached the conductor.
    node.agent.state.saveKeys({
      ...node.agent.state.keys,
      next: { sign: generateKeyPair('ed25519'), box: generateKeyPair('x25519') },
    })
    node.agent.dropConnection()
    await h.nextSession(node, sessions)
    expect(node.agent.state.keys.sign.pub).toBe(current)
    expect(node.agent.state.keys.next).toBeUndefined()
  })
})

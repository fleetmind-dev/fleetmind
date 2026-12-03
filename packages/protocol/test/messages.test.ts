import { generateKeyPair, sealTo } from '@fleetmind/core'
import { describe, expect, it } from 'vitest'
import {
  Bitmap,
  ConductorFrame,
  Instruction,
  InstructionError,
  MAX_CLOCK_SKEW_MS,
  NodeFrame,
  signInstruction,
  verifyInstruction,
} from '../src/index.js'

const conductor = generateKeyPair('ed25519')
const now = 1_800_000_000_000

const stop = (overrides: Record<string, unknown> = {}) =>
  Instruction.parse({
    op: 'worker.stop',
    nodeId: 'node_a',
    counter: 5,
    issuedAt: now,
    expiresAt: now + 60_000,
    workerId: 'wrk_1',
    mode: 'kill',
    reason: 'test',
    ...overrides,
  })

const context = { conductorPub: conductor.pub, nodeId: 'node_a', lastCounter: 4, now }
const code = (run: () => unknown): string => {
  try {
    run()
  } catch (error) {
    if (error instanceof InstructionError) return error.code
    throw error
  }
  return 'accepted'
}

describe('signed instructions', () => {
  it('accepts a valid instruction', () => {
    expect(verifyInstruction(signInstruction(conductor.priv, stop()), context)).toMatchObject({
      op: 'worker.stop',
      workerId: 'wrk_1',
    })
  })

  it('rejects unsigned, forged, wrong-node, replayed and expired instructions', () => {
    const frame = signInstruction(conductor.priv, stop())
    const forged = signInstruction(generateKeyPair('ed25519').priv, stop())
    const edited = { ...frame, payload: frame.payload.replace('wrk_1', 'wrk_2') }
    expect(code(() => verifyInstruction(forged, context))).toBe('bad_signature')
    expect(code(() => verifyInstruction(edited, context))).toBe('bad_signature')
    expect(code(() => verifyInstruction(frame, { ...context, nodeId: 'node_b' }))).toBe(
      'wrong_node',
    )
    expect(code(() => verifyInstruction(frame, { ...context, lastCounter: 5 }))).toBe('replayed')
    const late = now + 60_000 + MAX_CLOCK_SKEW_MS
    expect(code(() => verifyInstruction(frame, { ...context, now: late }))).toBe('expired')
  })

  it("accepts an instruction from a conductor whose clock is minutes behind the node's", () => {
    const frame = signInstruction(conductor.priv, stop())
    const ahead = now + 60_000 + MAX_CLOCK_SKEW_MS - 1
    expect(code(() => verifyInstruction(frame, { ...context, now: now + 120_000 }))).toBe(
      'accepted',
    )
    expect(code(() => verifyInstruction(frame, { ...context, now: ahead }))).toBe('accepted')
    expect(() => verifyInstruction(frame, { ...context, now: now + 3_600_000 })).toThrow(
      /issued 3600 s ago by this machine's clock/,
    )
  })

  it('rejects operations outside the fixed set, even when signed', () => {
    const payload = JSON.stringify({ ...stop(), op: 'shell.exec', command: 'id' })
    const frame = signInstruction(conductor.priv, stop())
    const signed = { ...signInstruction(conductor.priv, JSON.parse(payload)), payload }
    expect(code(() => verifyInstruction(signed, context))).toBe('malformed')
    expect(code(() => verifyInstruction({ ...frame, payload: 'not json' }, context))).toBe(
      'bad_signature',
    )
    expect(() => Instruction.parse({ ...stop(), extra: 1 })).toThrow()
  })

  it('validates a spawn with a sealed credential and applies defaults', () => {
    const sealed = sealTo(generateKeyPair('x25519').pub, Buffer.from('token'))
    const spawn = Instruction.parse({
      op: 'worker.spawn',
      nodeId: 'node_a',
      counter: 1,
      issuedAt: now,
      expiresAt: now + 1,
      workerId: 'wrk_1',
      accountId: 'personal-account',
      adapter: 'claude-code',
      credential: { kind: 'oauthToken', sealed },
      ttlSeconds: 600,
      classification: 'personal',
    })
    expect(spawn).toMatchObject({ limits: {}, artifactRule: { leaveHome: true } })
    expect(() => Instruction.parse({ ...spawn, accountId: 'Not A Slug' })).toThrow()
    expect(() =>
      Instruction.parse({ ...spawn, credential: { kind: 'oauthToken', sealed: 'raw' } }),
    ).toThrow()
  })
})

describe('frames', () => {
  it('accepts known node frames and rejects unknown or malformed ones', () => {
    expect(
      NodeFrame.parse({
        t: 'metrics',
        freeMemMB: 2048,
        totalMemMB: 8192,
        load1: 0.4,
        cores: 4,
        runningWorkers: 0,
        sandbox: 'none',
        adapters: ['claude-code'],
      }),
    ).toMatchObject({ tags: [] })
    expect(
      NodeFrame.parse({
        t: 'worker.event',
        workerId: 'wrk_1',
        taskId: 'tsk_1',
        seq: 0,
        ts: now,
        event: { type: 'text', text: 'hi' },
      }),
    ).toMatchObject({ event: { type: 'text', text: 'hi' } })
    expect(() => NodeFrame.parse({ t: 'instr', payload: '{}', sig: 'x' })).toThrow()
    expect(() => NodeFrame.parse({ t: 'metrics', freeMemMB: -1 })).toThrow()
    expect(() => ConductorFrame.parse({ t: 'exec', command: 'id' })).toThrow()
    expect(ConductorFrame.parse({ t: 'ack', workerId: 'wrk_1', seq: 3 })).toBeTruthy()
  })
})

describe('Bitmap', () => {
  it('tracks chunks and survives encoding', () => {
    const bitmap = new Bitmap(11)
    expect(bitmap.missing()).toHaveLength(11)
    for (const index of [0, 3, 10]) bitmap.set(index)
    expect(bitmap.has(3)).toBe(true)
    expect(bitmap.has(4)).toBe(false)
    expect(bitmap.count).toBe(3)
    const copy = new Bitmap(11, bitmap.toString())
    expect(copy.missing()).toEqual([1, 2, 4, 5, 6, 7, 8, 9])
    expect(() => bitmap.set(11)).toThrow(RangeError)
    expect(bitmap.has(99)).toBe(false)
    for (const index of copy.missing()) copy.set(index)
    expect(copy.complete).toBe(true)
    expect(new Bitmap(0).complete).toBe(true)
  })
})

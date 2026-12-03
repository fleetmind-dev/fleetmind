import { generateKeyPair, randomToken, signDetached, verifyDetached } from '@fleetmind/core'
import { describe, expect, it } from 'vitest'
import {
  decodeEnrolmentCode,
  encodeEnrolmentCode,
  enrolmentCodeHash,
  enrolmentKey,
  enrolProofMessage,
  FrameError,
  openChannel,
  protocolMismatch,
  transcript,
} from '../src/index.js'

describe('enrolment code', () => {
  const code = { url: 'https://conductor.example', fp: 'ab'.repeat(32), secret: randomToken(16) }

  it('round-trips url, fingerprint and secret', () => {
    const text = encodeEnrolmentCode(code)
    expect(text.startsWith('fm1.')).toBe(true)
    expect(decodeEnrolmentCode(`  ${text}\n`)).toEqual(code)
  })

  it('rejects anything that is not a whole code', () => {
    const text = encodeEnrolmentCode(code)
    expect(() => decodeEnrolmentCode('hello')).toThrow(/not a Fleetmind/)
    expect(() => decodeEnrolmentCode(text.slice(0, -8))).toThrow(/damaged/)
    expect(() => decodeEnrolmentCode('fm1.e30')).toThrow(/damaged/)
    const bad = { ...code, url: 'ftp://conductor.example' }
    expect(() => decodeEnrolmentCode(encodeEnrolmentCode(bad))).toThrow(/damaged/)
  })

  it('proves knowledge of the secret without sending it', () => {
    const node = generateKeyPair('ed25519')
    const box = generateKeyPair('x25519')
    const key = enrolmentKey(code.secret)
    const message = enrolProofMessage(node.pub, box.pub, code.fp)
    const proof = signDetached(key.priv, message)
    // The conductor stored only the hash of the proof key.
    expect(enrolmentCodeHash(key.pub)).toBe(enrolmentCodeHash(enrolmentKey(code.secret).pub))
    expect(verifyDetached(key.pub, message, proof)).toBe(true)
    const stranger = enrolmentKey(randomToken(16))
    expect(enrolmentCodeHash(stranger.pub)).not.toBe(enrolmentCodeHash(key.pub))
    expect(verifyDetached(stranger.pub, message, proof)).toBe(false)
    // A proof for one key pair is useless for another.
    const other = enrolProofMessage(generateKeyPair('ed25519').pub, box.pub, code.fp)
    expect(verifyDetached(key.pub, other, proof)).toBe(false)
  })
})

describe('protocol version', () => {
  it('accepts version 1 and explains anything else', () => {
    expect(protocolMismatch(1)).toBeNull()
    expect(protocolMismatch(2)).toMatch(/unsupported protocol 2.*speaks protocol 1/)
    expect(protocolMismatch(undefined)).toMatch(/unsupported protocol/)
  })
})

function channels() {
  const hello = { nonce: randomToken(32), eph: generateKeyPair('x25519') }
  const challenge = { nonce: randomToken(32), eph: generateKeyPair('x25519') }
  return {
    node: openChannel('node', hello.eph.priv, challenge.eph.pub, hello.nonce, challenge.nonce),
    conductor: openChannel(
      'conductor',
      challenge.eph.priv,
      hello.eph.pub,
      hello.nonce,
      challenge.nonce,
    ),
  }
}

describe('secure channel', () => {
  it('carries headers and binary payloads both ways', () => {
    const { node, conductor } = channels()
    const payload = Buffer.from([0, 1, 2, 255])
    expect(conductor.open(node.seal({ t: 'metrics', n: 1 }, payload))).toEqual({
      header: { t: 'metrics', n: 1 },
      payload,
    })
    expect(node.open(conductor.seal({ t: 'ack' })).header).toEqual({ t: 'ack' })
    expect(conductor.open(node.seal({ second: true })).header).toEqual({ second: true })
  })

  it('hides the content on the wire', () => {
    const { node } = channels()
    expect(node.seal({ secret: 'canary-value' }).includes(Buffer.from('canary-value'))).toBe(false)
  })

  it('rejects a replayed frame', () => {
    const { node, conductor } = channels()
    const frame = node.seal({ n: 1 })
    conductor.open(frame)
    expect(() => conductor.open(frame)).toThrow(FrameError)
  })

  it('rejects dropped and reordered frames', () => {
    const { node, conductor } = channels()
    const first = node.seal({ n: 1 })
    const second = node.seal({ n: 2 })
    expect(() => conductor.open(second)).toThrow(/counter/)
    // A failed frame does not advance the counter, so the stream is still strict.
    expect(conductor.open(first).header).toEqual({ n: 1 })
    expect(conductor.open(second).header).toEqual({ n: 2 })
  })

  it('rejects tampered frames and frames from another session', () => {
    const { node, conductor } = channels()
    const frame = node.seal({ n: 1 })
    const tampered = Buffer.from(frame)
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1
    expect(() => conductor.open(tampered)).toThrow(/authentication/)
    expect(() => channels().conductor.open(frame)).toThrow(/authentication/)
    expect(() => conductor.open(Buffer.alloc(4))).toThrow(/too short/)
    // A frame cannot be reflected back to its sender.
    expect(() => node.open(frame)).toThrow(/authentication/)
  })

  it('binds signatures to the role, the node and both nonces', () => {
    const hello = { nonce: 'n1', eph: 'e1' }
    const challenge = { nonce: 'n2', eph: 'e2' }
    const base = transcript('node', 'node_1', hello, challenge)
    expect(transcript('conductor', 'node_1', hello, challenge)).not.toBe(base)
    expect(transcript('node', 'node_2', hello, challenge)).not.toBe(base)
    expect(transcript('node', 'node_1', hello, { nonce: 'n3', eph: 'e2' })).not.toBe(base)
  })
})

import { aeadOpen, aeadSeal, ecdh, hkdf, unb64u } from '@fleetmind/core'
import { z } from 'zod'
import { Id, Key, Sig } from './enrol.js'

// Handshake (PLAN 5.3): signed challenge in both directions, then an X25519 session key.
// These three messages travel as text frames; everything after them is a sealed binary frame.

export const Hello = z.strictObject({
  t: z.literal('hello'),
  protocol: z.number().int(),
  nodeId: Id,
  nonce: Key,
  eph: Key,
})
export type Hello = z.infer<typeof Hello>

export const Challenge = z.strictObject({
  t: z.literal('challenge'),
  protocol: z.number().int(),
  nonce: Key,
  eph: Key,
  sig: Sig,
})
export type Challenge = z.infer<typeof Challenge>

export const Auth = z.strictObject({ t: z.literal('auth'), sig: Sig })
export type Auth = z.infer<typeof Auth>

export const HandshakeError = z.strictObject({
  t: z.literal('error'),
  code: z.string(),
  message: z.string(),
})
export type HandshakeError = z.infer<typeof HandshakeError>

export type Role = 'conductor' | 'node'

/** What each side signs. Both nonces and both ephemeral keys make every handshake unique. */
export function transcript(
  signer: Role,
  nodeId: string,
  hello: { nonce: string; eph: string },
  challenge: { nonce: string; eph: string },
): string {
  return JSON.stringify([
    'fleetmind-handshake-v1',
    signer,
    nodeId,
    hello.nonce,
    hello.eph,
    challenge.nonce,
    challenge.eph,
  ])
}

export class FrameError extends Error {}

const COUNTER = 8
const NONCE = 12

/**
 * AES-256-GCM over the session key, one key per direction. Frames carry a counter that must
 * advance by exactly one, so a replayed, dropped, duplicated or reordered frame ends the session.
 */
export class SecureChannel {
  private sent = 0n
  private received = 0n

  constructor(
    private readonly sendKey: Buffer,
    private readonly receiveKey: Buffer,
  ) {}

  /** Frame: counter, then AEAD of (header length, header JSON, binary payload). */
  seal(header: unknown, payload: Uint8Array = Buffer.alloc(0)): Buffer {
    this.sent += 1n
    const head = Buffer.from(JSON.stringify(header))
    const length = Buffer.alloc(4)
    length.writeUInt32BE(head.length)
    const counter = Buffer.alloc(COUNTER)
    counter.writeBigUInt64BE(this.sent)
    const nonce = Buffer.concat([Buffer.alloc(NONCE - COUNTER), counter])
    const sealed = aeadSeal(this.sendKey, nonce, Buffer.concat([length, head, payload]))
    return Buffer.concat([counter, sealed])
  }

  open(frame: Uint8Array): { header: unknown; payload: Buffer } {
    const data = Buffer.from(frame)
    if (data.length < COUNTER + 16 + 4) throw new FrameError('frame too short')
    const counter = data.readBigUInt64BE(0)
    if (counter !== this.received + 1n) {
      throw new FrameError(`frame counter ${counter} is not ${this.received + 1n}`)
    }
    const nonce = Buffer.concat([Buffer.alloc(NONCE - COUNTER), data.subarray(0, COUNTER)])
    let plain: Buffer
    try {
      plain = aeadOpen(this.receiveKey, nonce, data.subarray(COUNTER))
    } catch {
      throw new FrameError('frame failed authentication')
    }
    const length = plain.readUInt32BE(0)
    if (length > plain.length - 4) throw new FrameError('frame header overruns the frame')
    let header: unknown
    try {
      header = JSON.parse(plain.subarray(4, 4 + length).toString('utf8'))
    } catch {
      throw new FrameError('frame header is not JSON')
    }
    this.received = counter
    return { header, payload: plain.subarray(4 + length) }
  }
}

/** Derives the two direction keys from the ephemeral exchange and both nonces. */
export function openChannel(
  role: Role,
  ephemeralPriv: string,
  peerEphemeralPub: string,
  helloNonce: string,
  challengeNonce: string,
): SecureChannel {
  const shared = ecdh(ephemeralPriv, peerEphemeralPub)
  const salt = Buffer.concat([unb64u(helloNonce), unb64u(challengeNonce)])
  const toNode = hkdf(shared, salt, 'fleetmind-session-v1 conductor->node')
  const toConductor = hkdf(shared, salt, 'fleetmind-session-v1 node->conductor')
  return role === 'conductor'
    ? new SecureChannel(toNode, toConductor)
    : new SecureChannel(toConductor, toNode)
}

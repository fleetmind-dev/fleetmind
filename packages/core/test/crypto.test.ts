import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  aeadOpen,
  aeadSeal,
  decrypt,
  ecdh,
  encrypt,
  fingerprint,
  generateKeyPair,
  keyPairFromSeed,
  newId,
  openSealed,
  safeEqual,
  sealTo,
  signDetached,
  unb64u,
  verifyDetached,
} from '../src/index.js'

describe('signatures', () => {
  it('verifies its own signature and rejects any change', () => {
    const key = generateKeyPair('ed25519')
    const other = generateKeyPair('ed25519')
    const sig = signDetached(key.priv, 'hello')
    expect(verifyDetached(key.pub, 'hello', sig)).toBe(true)
    expect(verifyDetached(key.pub, 'hellp', sig)).toBe(false)
    expect(verifyDetached(other.pub, 'hello', sig)).toBe(false)
    expect(verifyDetached(key.pub, 'hello', 'not-a-signature')).toBe(false)
    expect(verifyDetached('short', 'hello', sig)).toBe(false)
  })

  it('derives the same key pair from the same seed', () => {
    const seed = randomBytes(32)
    expect(keyPairFromSeed('ed25519', seed)).toEqual(keyPairFromSeed('ed25519', seed))
    expect(keyPairFromSeed('ed25519', seed).pub).not.toBe(
      keyPairFromSeed('ed25519', randomBytes(32)).pub,
    )
  })

  it('exposes raw 32-byte keys and a stable fingerprint', () => {
    const key = generateKeyPair('ed25519')
    expect(unb64u(key.pub)).toHaveLength(32)
    expect(unb64u(key.priv)).toHaveLength(32)
    expect(fingerprint(key.pub)).toMatch(/^[0-9a-f]{64}$/)
    expect(() => fingerprint('AAAA')).toThrow(/32 bytes/)
  })
})

describe('encryption', () => {
  it('agrees on an X25519 secret', () => {
    const a = generateKeyPair('x25519')
    const b = generateKeyPair('x25519')
    expect(ecdh(a.priv, b.pub).equals(ecdh(b.priv, a.pub))).toBe(true)
  })

  it('opens AEAD output only with the same key, nonce and AAD', () => {
    const key = randomBytes(32)
    const nonce = randomBytes(12)
    const sealed = aeadSeal(key, nonce, Buffer.from('payload'), 'aad')
    expect(aeadOpen(key, nonce, sealed, 'aad').toString()).toBe('payload')
    expect(() => aeadOpen(key, nonce, sealed, 'other')).toThrow()
    expect(() => aeadOpen(randomBytes(32), nonce, sealed, 'aad')).toThrow()
    sealed[0] = (sealed[0] ?? 0) ^ 1
    expect(() => aeadOpen(key, nonce, sealed, 'aad')).toThrow()
  })

  it('encrypts at rest with a fresh nonce each time', () => {
    const key = randomBytes(32)
    const first = encrypt(key, Buffer.from('token'))
    const second = encrypt(key, Buffer.from('token'))
    expect(first.equals(second)).toBe(false)
    expect(first.includes(Buffer.from('token'))).toBe(false)
    expect(decrypt(key, first).toString()).toBe('token')
    expect(() => decrypt(key, first.subarray(0, 10))).toThrow(/too short/)
  })

  it('seals to a public key so that only its holder can open it', () => {
    const node = generateKeyPair('x25519')
    const other = generateKeyPair('x25519')
    const sealed = sealTo(node.pub, Buffer.from('credential'), 'worker-1')
    expect(openSealed(node, sealed, 'worker-1').toString()).toBe('credential')
    expect(() => openSealed(other, sealed, 'worker-1')).toThrow()
    expect(() => openSealed(node, sealed, 'worker-2')).toThrow()
    expect(sealTo(node.pub, Buffer.from('credential'), 'worker-1')).not.toBe(sealed)
  })
})

describe('helpers', () => {
  it('compares in constant time and by length', () => {
    expect(safeEqual('abc', 'abc')).toBe(true)
    expect(safeEqual('abc', 'abd')).toBe(false)
    expect(safeEqual('abc', 'abcd')).toBe(false)
  })

  it('makes unique prefixed ids', () => {
    expect(newId('node')).toMatch(/^node_[0-9a-f]{20}$/)
    expect(newId('node')).not.toBe(newId('node'))
  })
})

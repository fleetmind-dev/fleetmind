import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
} from 'node:crypto'

// Only Node `crypto` primitives are used here: Ed25519, X25519, HKDF-SHA256, AES-256-GCM.

export type KeyKind = 'ed25519' | 'x25519'

/** Raw 32-byte keys, base64url encoded. */
export interface KeyPair {
  pub: string
  priv: string
}

// DER prefixes that wrap a raw 32-byte key (RFC 8410).
const PKCS8_PREFIX: Record<KeyKind, Buffer> = {
  ed25519: Buffer.from('302e020100300506032b657004220420', 'hex'),
  x25519: Buffer.from('302e020100300506032b656e04220420', 'hex'),
}
const SPKI_PREFIX: Record<KeyKind, Buffer> = {
  ed25519: Buffer.from('302a300506032b6570032100', 'hex'),
  x25519: Buffer.from('302a300506032b656e032100', 'hex'),
}

export const b64u = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url')

export function unb64u(text: string): Buffer {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('invalid base64url')
  return Buffer.from(text, 'base64url')
}

function raw32(text: string, what: string): Buffer {
  const raw = unb64u(text)
  if (raw.length !== 32) throw new Error(`${what} must be 32 bytes`)
  return raw
}

function privateKey(kind: KeyKind, priv: string): KeyObject {
  return createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX[kind], raw32(priv, 'private key')]),
    format: 'der',
    type: 'pkcs8',
  })
}

function publicKey(kind: KeyKind, pub: string): KeyObject {
  return createPublicKey({
    key: Buffer.concat([SPKI_PREFIX[kind], raw32(pub, 'public key')]),
    format: 'der',
    type: 'spki',
  })
}

const rawPublic = (key: KeyObject): Buffer =>
  key.export({ format: 'der', type: 'spki' }).subarray(12)

export function generateKeyPair(kind: KeyKind): KeyPair {
  const pair = kind === 'ed25519' ? generateKeyPairSync('ed25519') : generateKeyPairSync('x25519')
  return {
    pub: b64u(rawPublic(pair.publicKey)),
    priv: b64u(pair.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(16)),
  }
}

/** Deterministic key pair from a 32-byte seed (used for the enrolment proof). */
export function keyPairFromSeed(kind: KeyKind, seed: Uint8Array): KeyPair {
  const priv = b64u(seed)
  return { pub: b64u(rawPublic(createPublicKey(privateKey(kind, priv)))), priv }
}

export function signDetached(priv: string, data: Uint8Array | string): string {
  return b64u(sign(null, Buffer.from(data), privateKey('ed25519', priv)))
}

export function verifyDetached(pub: string, data: Uint8Array | string, signature: string): boolean {
  try {
    return verify(null, Buffer.from(data), publicKey('ed25519', pub), unb64u(signature))
  } catch {
    return false
  }
}

export function sha256(...parts: (Uint8Array | string)[]): Buffer {
  const hash = createHash('sha256')
  for (const part of parts) hash.update(part)
  return hash.digest()
}

export const sha256Hex = (...parts: (Uint8Array | string)[]): string =>
  sha256(...parts).toString('hex')

/** Fingerprint of a public key: hex SHA-256 of the raw key. */
export const fingerprint = (pub: string): string => sha256Hex(raw32(pub, 'public key'))

export function safeEqual(a: Uint8Array | string, b: Uint8Array | string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

export function ecdh(priv: string, pub: string): Buffer {
  return diffieHellman({
    privateKey: privateKey('x25519', priv),
    publicKey: publicKey('x25519', pub),
  })
}

export function hkdf(
  secret: Uint8Array,
  salt: Uint8Array | string,
  info: Uint8Array | string,
  length = 32,
): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, Buffer.from(salt), Buffer.from(info), length))
}

const TAG = 16
const NONCE = 12

/** AES-256-GCM with a caller-chosen nonce. Returns ciphertext followed by the tag. */
export function aeadSeal(
  key: Uint8Array,
  nonce: Uint8Array,
  plaintext: Uint8Array,
  aad?: Uint8Array | string,
): Buffer {
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  if (aad !== undefined) cipher.setAAD(Buffer.from(aad))
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])
}

/** Opens `aeadSeal` output. Throws when the key, nonce, data or AAD do not match. */
export function aeadOpen(
  key: Uint8Array,
  nonce: Uint8Array,
  sealed: Uint8Array,
  aad?: Uint8Array | string,
): Buffer {
  if (sealed.length < TAG) throw new Error('ciphertext too short')
  const body = Buffer.from(sealed)
  const decipher = createDecipheriv('aes-256-gcm', key, nonce)
  if (aad !== undefined) decipher.setAAD(Buffer.from(aad))
  decipher.setAuthTag(body.subarray(body.length - TAG))
  return Buffer.concat([decipher.update(body.subarray(0, body.length - TAG)), decipher.final()])
}

/** Encryption at rest: random nonce, then ciphertext and tag. */
export function encrypt(key: Uint8Array, plaintext: Uint8Array, aad?: Uint8Array | string): Buffer {
  const nonce = randomBytes(NONCE)
  return Buffer.concat([nonce, aeadSeal(key, nonce, plaintext, aad)])
}

export function decrypt(key: Uint8Array, blob: Uint8Array, aad?: Uint8Array | string): Buffer {
  const data = Buffer.from(blob)
  if (data.length < NONCE + TAG) throw new Error('ciphertext too short')
  return aeadOpen(key, data.subarray(0, NONCE), data.subarray(NONCE), aad)
}

const SEAL_INFO = 'fleetmind-seal-v1'

/**
 * Sealed box: anyone can encrypt to an X25519 public key, only its holder can open it.
 * Output is the ephemeral public key (32 bytes) followed by ciphertext and tag.
 */
export function sealTo(
  recipientPub: string,
  plaintext: Uint8Array,
  aad?: Uint8Array | string,
): string {
  return b64u(sealBytes(recipientPub, plaintext, aad))
}

/** `sealTo` as raw bytes, for payloads too large for a string. */
export function sealBytes(
  recipientPub: string,
  plaintext: Uint8Array,
  aad?: Uint8Array | string,
): Buffer {
  const ephemeral = generateKeyPair('x25519')
  const ephemeralPub = unb64u(ephemeral.pub)
  const salt = Buffer.concat([ephemeralPub, unb64u(recipientPub)])
  const key = hkdf(ecdh(ephemeral.priv, recipientPub), salt, SEAL_INFO)
  // The key is used once, so a fixed nonce is safe.
  return Buffer.concat([ephemeralPub, aeadSeal(key, Buffer.alloc(NONCE), plaintext, aad)])
}

export function openSealed(recipient: KeyPair, sealed: string, aad?: Uint8Array | string): Buffer {
  return openSealedBytes(recipient, unb64u(sealed), aad)
}

export function openSealedBytes(
  recipient: KeyPair,
  data: Uint8Array,
  aad?: Uint8Array | string,
): Buffer {
  if (data.length < 32 + TAG) throw new Error('sealed box too short')
  const ephemeralPub = Buffer.from(data.subarray(0, 32))
  const salt = Buffer.concat([ephemeralPub, unb64u(recipient.pub)])
  const key = hkdf(ecdh(recipient.priv, b64u(ephemeralPub)), salt, SEAL_INFO)
  return aeadOpen(key, Buffer.alloc(NONCE), data.subarray(32), aad)
}

export const randomToken = (bytes = 32): string => b64u(randomBytes(bytes))

/** Random id with a readable prefix, safe in file names and URLs. */
export const newId = (prefix: string): string => `${prefix}_${randomBytes(10).toString('hex')}`

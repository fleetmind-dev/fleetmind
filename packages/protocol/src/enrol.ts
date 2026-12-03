import { b64u, hkdf, type KeyPair, keyPairFromSeed, sha256Hex, unb64u } from '@fleetmind/core'
import { z } from 'zod'

export const PROTOCOL_VERSION = 1
export const ENROLMENT_TTL_MS = 15 * 60_000

/** A raw 32-byte key, base64url. */
export const Key = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'expected a 32-byte base64url key')
/** An Ed25519 signature, base64url. */
export const Sig = z.string().regex(/^[A-Za-z0-9_-]{86}$/, 'expected a 64-byte base64url signature')
export const Id = z
  .string()
  .regex(/^[A-Za-z0-9_.-]{1,128}$/, 'expected an id of letters, digits, dot, dash or underscore')

/** Clear message for a version this build does not speak, or null when it is fine. */
export function protocolMismatch(received: unknown): string | null {
  if (received === PROTOCOL_VERSION) return null
  return `unsupported protocol ${String(received)}: this build speaks protocol ${PROTOCOL_VERSION}; upgrade the older side`
}

/** One-time enrolment code: conductor URL, conductor key fingerprint and a 128-bit secret. */
export const EnrolmentCode = z.strictObject({
  url: z.url({ protocol: /^https?$/ }),
  fp: z.string().regex(/^[0-9a-f]{64}$/),
  secret: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
})
export type EnrolmentCode = z.infer<typeof EnrolmentCode>

const CODE_PREFIX = 'fm1.'

export const encodeEnrolmentCode = (code: EnrolmentCode): string =>
  CODE_PREFIX + b64u(Buffer.from(JSON.stringify([code.url, code.fp, code.secret])))

export function decodeEnrolmentCode(text: string): EnrolmentCode {
  const trimmed = text.trim()
  if (!trimmed.startsWith(CODE_PREFIX)) throw new Error('not a Fleetmind enrolment code')
  let fields: unknown
  try {
    fields = JSON.parse(unb64u(trimmed.slice(CODE_PREFIX.length)).toString('utf8'))
  } catch {
    throw new Error('the enrolment code is damaged')
  }
  if (!Array.isArray(fields)) throw new Error('the enrolment code is damaged')
  const parsed = EnrolmentCode.safeParse({ url: fields[0], fp: fields[1], secret: fields[2] })
  if (!parsed.success) throw new Error('the enrolment code is damaged')
  return parsed.data
}

/**
 * The secret never crosses the wire. It seeds a signing key; the conductor stores only the
 * hash of the public half, so a leaked database row cannot enrol a node.
 */
export function enrolmentKey(secret: string): KeyPair {
  return keyPairFromSeed('ed25519', hkdf(unb64u(secret), 'fleetmind-enrol-v1', 'proof-key'))
}

export const enrolmentCodeHash = (enrolPub: string): string => sha256Hex(unb64u(enrolPub))

/** Signed by the enrolment key: binds the new node keys to the pinned conductor. */
export const enrolProofMessage = (signPub: string, boxPub: string, conductorFp: string): string =>
  JSON.stringify(['fleetmind-enrol-v1', signPub, boxPub, conductorFp])

/** Signed by the conductor: tells the node its id, and proves who answered. */
export const enrolledMessage = (nodeId: string, signPub: string, boxPub: string): string =>
  JSON.stringify(['fleetmind-enrolled-v1', nodeId, signPub, boxPub])

/** Signed by the new node key during rotation, inside an authenticated session. */
export const rotateMessage = (nodeId: string, signPub: string, boxPub: string): string =>
  JSON.stringify(['fleetmind-rotate-v1', nodeId, signPub, boxPub])

export const IdentityResponse = z.object({
  protocol: z.number().int(),
  signPub: Key,
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
})
export type IdentityResponse = z.infer<typeof IdentityResponse>

export const EnrolRequest = z.strictObject({
  protocol: z.number().int(),
  enrolPub: Key,
  signPub: Key,
  boxPub: Key,
  proof: Sig,
  agentVersion: z.string().max(64).optional(),
  platform: z.string().max(64).optional(),
})
export type EnrolRequest = z.infer<typeof EnrolRequest>

export const EnrolResponse = z.object({
  protocol: z.number().int(),
  nodeId: Id,
  label: z.string(),
  sig: Sig,
})
export type EnrolResponse = z.infer<typeof EnrolResponse>

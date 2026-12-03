import { createHash, createPublicKey, type KeyObject, randomBytes, verify } from 'node:crypto'
import { HttpError } from './http.js'
import type { Store } from './store.js'

const MAX_CHALLENGES = 1000
const CHALLENGE_TTL_MS = 5 * 60_000
const ALGORITHMS = [-7, -257] // ES256, RS256
const FLAG_UP = 0x01
const FLAG_AT = 0x40

const b64u = (bytes: Buffer): string => bytes.toString('base64url')
const fromB64u = (text: unknown, what: string): Buffer => {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text) || text.length > 8192) {
    throw new HttpError(400, `${what} is not base64url`)
  }
  return Buffer.from(text, 'base64url')
}
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest()

interface Challenge {
  kind: 'create' | 'get'
  operatorId?: string
  expiresAt: number
}

/** What the authenticator signed over, parsed from authenticator data (WebAuthn 6.1). */
function authData(bytes: Buffer, rpId: string) {
  if (bytes.length < 37) throw new HttpError(400, 'authenticator data is too short')
  if (!bytes.subarray(0, 32).equals(sha256(rpId))) {
    throw new HttpError(400, 'the passkey is for another site')
  }
  const flags = bytes[32] as number
  if (!(flags & FLAG_UP)) throw new HttpError(400, 'the authenticator saw no user')
  const signCount = bytes.readUInt32BE(33)
  let credentialId: Buffer | undefined
  if (flags & FLAG_AT) {
    if (bytes.length < 55) throw new HttpError(400, 'authenticator data is too short')
    const length = bytes.readUInt16BE(53)
    credentialId = bytes.subarray(55, 55 + length)
  }
  return { signCount, credentialId }
}

/**
 * Passkeys for the web UI (PLAN 5.18 Sign-in): the operator adds one while signed in, then signs
 * in with it. Only public keys are stored. Attestation is not asked for (`none`): the browser
 * reports the public key (`getPublicKey()`) and the authenticator data, and every sign-in is a
 * signature over a one-time challenge checked against that key.
 */
export class Passkeys {
  private readonly challenges = new Map<string, Challenge>()

  constructor(
    private readonly store: Store,
    /** The address the web UI is served under: its host is the relying party id. */
    private readonly origin: () => string,
  ) {}

  private get rpId(): string {
    return new URL(this.origin()).hostname
  }

  private challenge(kind: Challenge['kind'], operatorId?: string): string {
    const now = this.store.now()
    for (const [key, item] of this.challenges)
      if (item.expiresAt <= now) this.challenges.delete(key)
    // Asking for a challenge needs no session: bound what a flood can hold in memory.
    if (this.challenges.size >= MAX_CHALLENGES) {
      throw new HttpError(429, 'too many sign-ins in progress: try again in a few minutes')
    }
    const value = b64u(randomBytes(32))
    this.challenges.set(value, { kind, operatorId, expiresAt: now + CHALLENGE_TTL_MS })
    return value
  }

  /** Checks the client data of a ceremony and uses its challenge up. */
  private clientData(raw: Buffer, kind: Challenge['kind']): Challenge {
    let data: { type?: unknown; challenge?: unknown; origin?: unknown }
    try {
      data = JSON.parse(raw.toString('utf8'))
    } catch {
      throw new HttpError(400, 'client data is not JSON')
    }
    if (data.type !== `webauthn.${kind}`) throw new HttpError(400, 'wrong kind of ceremony')
    if (data.origin !== new URL(this.origin()).origin) {
      throw new HttpError(400, 'the passkey answered another site')
    }
    const challenge =
      typeof data.challenge === 'string' ? this.challenges.get(data.challenge) : undefined
    if (!challenge || challenge.kind !== kind || challenge.expiresAt <= this.store.now()) {
      throw new HttpError(400, 'this sign-in is not valid any more; try again')
    }
    this.challenges.delete(data.challenge as string)
    return challenge
  }

  registerOptions(operatorId: string) {
    return {
      challenge: this.challenge('create', operatorId),
      rp: { id: this.rpId, name: 'Fleetmind' },
      user: { id: b64u(Buffer.from(operatorId)), name: 'operator', displayName: 'Operator' },
      pubKeyCredParams: ALGORITHMS.map((alg) => ({ type: 'public-key', alg })),
      excludeCredentials: this.store.passkeys().map((row) => ({ type: 'public-key', id: row.id })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
      attestation: 'none',
      timeout: CHALLENGE_TTL_MS,
    }
  }

  /** Stores a new passkey for the signed-in operator. */
  register(operatorId: string, body: Record<string, unknown>, label: string): { id: string } {
    const client = fromB64u(body.clientDataJSON, 'clientDataJSON')
    const challenge = this.clientData(client, 'create')
    if (challenge.operatorId !== operatorId) throw new HttpError(400, 'started by another session')
    const parsed = authData(fromB64u(body.authenticatorData, 'authenticatorData'), this.rpId)
    const id = fromB64u(body.id, 'id')
    if (!parsed.credentialId?.equals(id) || id.length < 16) {
      throw new HttpError(400, 'the credential id does not match the authenticator data')
    }
    const algorithm = Number(body.publicKeyAlgorithm)
    if (!ALGORITHMS.includes(algorithm)) throw new HttpError(400, 'unsupported key algorithm')
    const spki = fromB64u(body.publicKey, 'publicKey')
    let key: KeyObject
    try {
      key = createPublicKey({ key: spki, format: 'der', type: 'spki' })
    } catch {
      throw new HttpError(400, 'the public key cannot be read')
    }
    const details = key.asymmetricKeyDetails ?? {}
    // ES256 is P-256 only; RS256 below 2048 bits is too weak to sign anyone in.
    const fits =
      algorithm === -7
        ? key.asymmetricKeyType === 'ec' && details.namedCurve === 'prime256v1'
        : key.asymmetricKeyType === 'rsa' && (details.modulusLength ?? 0) >= 2048
    if (!fits) {
      throw new HttpError(400, 'the public key does not match its algorithm')
    }
    if (this.store.passkey(b64u(id))) throw new HttpError(409, 'this passkey is already added')
    this.store.addPasskey({
      id: b64u(id),
      operator_id: operatorId,
      public_key: b64u(spki),
      algorithm,
      label: label.slice(0, 80) || 'Passkey',
      created_at: this.store.now(),
    })
    this.store.audit(operatorId, 'web.passkey_added', null, { label })
    return { id: b64u(id) }
  }

  loginOptions() {
    return {
      challenge: this.challenge('get'),
      rpId: this.rpId,
      userVerification: 'preferred',
      timeout: CHALLENGE_TTL_MS,
    }
  }

  /** Checks a sign-in; returns the operator it signs in. */
  login(body: Record<string, unknown>): string {
    const id = b64u(fromB64u(body.id, 'id'))
    const row = this.store.passkey(id)
    const client = fromB64u(body.clientDataJSON, 'clientDataJSON')
    this.clientData(client, 'get')
    if (!row) {
      this.store.auditRefusal('web.login_refused', 'unknown passkey')
      throw new HttpError(401, 'this passkey is not known here')
    }
    const auth = fromB64u(body.authenticatorData, 'authenticatorData')
    const parsed = authData(auth, this.rpId)
    const key = createPublicKey({
      key: Buffer.from(row.public_key, 'base64url'),
      format: 'der',
      type: 'spki',
    })
    const signed = Buffer.concat([auth, sha256(client)])
    const ok = verify('sha256', signed, key, fromB64u(body.signature, 'signature'))
    // A counter that goes back means a copied authenticator; zero means it keeps none.
    // A counter never falls back to 0 once it has counted (a cloned authenticator).
    const replayed =
      (parsed.signCount !== 0 || row.sign_count !== 0) && parsed.signCount <= row.sign_count
    if (!ok || replayed) {
      this.store.audit('web', 'web.login_refused', null, { reason: ok ? 'counter' : 'signature' })
      throw new HttpError(401, 'that passkey did not work')
    }
    this.store.usePasskey(id, parsed.signCount)
    return row.operator_id
  }

  remove(id: string, actor: string): number {
    const removed = this.store.removePasskey(id)
    if (removed) this.store.audit(actor, 'web.passkey_removed', null, {})
    return removed
  }
}

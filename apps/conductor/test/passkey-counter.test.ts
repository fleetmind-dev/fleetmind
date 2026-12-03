import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { Harness, openLink } from './harness.js'

let h: Harness
afterEach(() => h?.close())

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest()
const b64u = (data: Buffer) => data.toString('base64url')

/** A software authenticator: one P-256 key, a counter, and the bytes WebAuthn defines. */
class Authenticator {
  readonly id = randomBytes(32)
  private readonly keys = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  counter = 0

  constructor(private readonly origin: string) {}

  private get rpId(): string {
    return new URL(this.origin).hostname
  }

  create(challenge: string, origin = this.origin) {
    const client = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge, origin }))
    const length = Buffer.alloc(2)
    length.writeUInt16BE(this.id.length)
    const auth = Buffer.concat([
      sha256(this.rpId),
      Buffer.from([0x41]), // user present, attested credential data
      Buffer.alloc(4),
      Buffer.alloc(16), // AAGUID
      length,
      this.id,
    ])
    return {
      id: b64u(this.id),
      clientDataJSON: b64u(client),
      authenticatorData: b64u(auth),
      publicKey: b64u(this.keys.publicKey.export({ type: 'spki', format: 'der' })),
      publicKeyAlgorithm: -7,
      label: 'Test key',
    }
  }

  get(challenge: string, options: { origin?: string; key?: KeyObject; counter?: number } = {}) {
    const client = Buffer.from(
      JSON.stringify({ type: 'webauthn.get', challenge, origin: options.origin ?? this.origin }),
    )
    const count = Buffer.alloc(4)
    count.writeUInt32BE(options.counter ?? ++this.counter)
    const auth = Buffer.concat([sha256(this.rpId), Buffer.from([0x05]), count])
    const signature = sign(
      'sha256',
      Buffer.concat([auth, sha256(client)]),
      options.key ?? this.keys.privateKey,
    )
    return {
      id: b64u(this.id),
      clientDataJSON: b64u(client),
      authenticatorData: b64u(auth),
      signature: b64u(signature),
    }
  }
}

async function call(path: string, body: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(`${h.conductor.web.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  return {
    status: response.status,
    cookie: (response.headers.get('set-cookie') ?? '').split(';')[0] as string,
    body: (await response.json()) as Record<string, unknown>,
  }
}

async function linkSession(): Promise<{ cookie: string; csrf: string }> {
  const operator = h.conductor.store.operators()[0]?.id as string
  const opened = await openLink(h.conductor.web.loginLink(operator))
  const cookie = (opened.headers.get('set-cookie') ?? '').split(';')[0] as string
  const page = await (await fetch(`${h.conductor.web.url}/fleet`, { headers: { cookie } })).text()
  return { cookie, csrf: /<meta name="csrf" content="([^"]+)">/.exec(page)?.[1] as string }
}

describe('passkey sign-in counter (DECISIONS 148)', () => {
  it('refuses a counter that falls back to zero after it grew', async () => {
    h = await Harness.start()
    await h.pair()
    const key = new Authenticator(new URL(h.conductor.web.url).origin)
    const auth = await linkSession()
    const asSession = { cookie: auth.cookie, 'x-csrf-token': auth.csrf }
    const options = await call('/api/passkey/register/options', {}, asSession)
    const created = key.create(options.body.challenge as string)
    expect((await call('/api/passkey/register', created, asSession)).status).toBe(200)
    const fresh = async () =>
      (await call('/api/passkey/login/options', {})).body.challenge as string
    expect((await call('/api/passkey/login', key.get(await fresh(), { counter: 5 }))).status).toBe(
      200,
    )
    // A copy of the authenticator that reports no counter must not sign in once it was 5.
    expect((await call('/api/passkey/login', key.get(await fresh(), { counter: 0 }))).status).toBe(
      401,
    )
  })
})

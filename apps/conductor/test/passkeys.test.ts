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

describe('passkey sign-in (PLAN 5.18 Sign-in)', () => {
  it('adds a passkey in a signed-in session, then signs in with it and nothing else', async () => {
    h = await Harness.start()
    await h.pair()
    const origin = new URL(h.conductor.web.url).origin
    const key = new Authenticator(origin)
    const auth = await linkSession()
    const asSession = { cookie: auth.cookie, 'x-csrf-token': auth.csrf }

    // Adding one needs a session and its form token.
    expect((await call('/api/passkey/register/options', {})).status).toBe(401)
    const options = await call('/api/passkey/register/options', {}, asSession)
    expect(options.body).toMatchObject({
      rp: { id: new URL(origin).hostname, name: 'Fleetmind' },
      attestation: 'none',
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
    })
    const challenge = options.body.challenge as string
    // A ceremony made for another site is refused, and uses nothing up.
    const elsewhere = await call(
      '/api/passkey/register',
      key.create(challenge, 'https://elsewhere.example.com'),
      asSession,
    )
    expect(elsewhere).toMatchObject({
      status: 400,
      body: { error: expect.stringMatching(/another site/) },
    })
    // A key that does not fit its algorithm is refused: ES256 is P-256, RS256 at least 2048 bits.
    const weak = [
      { alg: -7, pub: generateKeyPairSync('ec', { namedCurve: 'P-384' }).publicKey },
      { alg: -257, pub: generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey },
    ]
    for (const { alg, pub } of weak) {
      const fresh = (await call('/api/passkey/register/options', {}, asSession)).body
      const body = {
        ...key.create(fresh.challenge as string),
        publicKey: b64u(pub.export({ type: 'spki', format: 'der' })),
        publicKeyAlgorithm: alg,
      }
      expect(await call('/api/passkey/register', body, asSession)).toMatchObject({
        status: 400,
        body: { error: expect.stringMatching(/does not match its algorithm/) },
      })
    }
    expect((await call('/api/passkey/register', key.create(challenge), asSession)).status).toBe(200)
    // A challenge works once.
    expect((await call('/api/passkey/register', key.create(challenge), asSession)).status).toBe(400)
    expect(h.conductor.store.passkeys()).toHaveLength(1)
    const security = await (
      await fetch(`${h.conductor.web.url}/settings/security`, { headers: { cookie: auth.cookie } })
    ).text()
    expect(security).toContain('Test key')
    expect(security).toContain('data-passkey-add')

    // Sign in with it, from a browser without a session.
    const signin = await (await fetch(`${h.conductor.web.url}/fleet`)).text()
    expect(signin).toContain('data-passkey-login')
    const login = await call('/api/passkey/login/options', {})
    const signed = await call('/api/passkey/login', key.get(login.body.challenge as string))
    expect(signed.status).toBe(200)
    expect(signed.cookie).toMatch(/^fm_session=[\w-]{40,}$/)
    expect(
      (await fetch(`${h.conductor.web.url}/fleet`, { headers: { cookie: signed.cookie } })).status,
    ).toBe(200)

    // Refused: a replayed challenge, a wrong signature, a counter that went back, another site,
    // an unknown passkey, and a request a page of another site starts.
    const fresh = async () =>
      (await call('/api/passkey/login/options', {})).body.challenge as string
    expect((await call('/api/passkey/login', key.get(login.body.challenge as string))).status).toBe(
      400,
    )
    const other = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey
    expect((await call('/api/passkey/login', key.get(await fresh(), { key: other }))).status).toBe(
      401,
    )
    expect((await call('/api/passkey/login', key.get(await fresh(), { counter: 1 }))).status).toBe(
      401,
    )
    expect(
      (
        await call(
          '/api/passkey/login',
          key.get(await fresh(), { origin: 'https://elsewhere.example.com' }),
        )
      ).status,
    ).toBe(400)
    const stranger = new Authenticator(origin)
    expect((await call('/api/passkey/login', stranger.get(await fresh()))).status).toBe(401)
    expect(
      (await call('/api/passkey/login/options', {}, { origin: 'https://elsewhere.example.com' }))
        .status,
    ).toBe(403)
    expect(
      h.conductor.store.auditRows({ action: 'web.login_refused', limit: 10 }).length,
    ).toBeGreaterThanOrEqual(3)

    // Removed, it signs nobody in. Only its public key was ever stored.
    const stored = JSON.stringify(h.conductor.store.passkeys())
    expect(stored).not.toContain('PRIVATE')
    expect((await call('/api/passkey/remove', { id: b64u(key.id) }, asSession)).body).toEqual({
      removed: 1,
    })
    expect((await call('/api/passkey/login', key.get(await fresh()))).status).toBe(401)
  })
})

import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  hkdfSync,
  type JsonWebKey,
  randomBytes,
  sign,
} from 'node:crypto'
import type { Logger } from '@fleetmind/core'
import { HttpError } from './http.js'
import type { Store } from './store.js'

const VAULT_KEY = '_internal/web-push-key'
const RECORD_SIZE = 4096
const TTL_SECONDS = 24 * 3600

/** One browser's push subscription, as `PushSubscription.toJSON()` gives it. */
export interface Subscription {
  endpoint: string
  keys: { p256dh: string; auth: string }
}

/** What a notification says. Never task text: the lock screen of a phone is not private. */
export interface PushMessage {
  title: string
  body: string
  url: string
}

interface KeyStore {
  get(name: string): string | undefined
  set(name: string, value: string): void
}

const b64u = (bytes: Buffer) => bytes.toString('base64url')

/** Where a browser's push service is: HTTPS only, except on this machine for tests. */
function checkEndpoint(endpoint: unknown): URL {
  let url: URL
  try {
    url = new URL(String(endpoint))
  } catch {
    throw new HttpError(400, 'the subscription has no valid endpoint')
  }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new HttpError(400, 'a push endpoint must use HTTPS')
  }
  if (String(endpoint).length > 2048) throw new HttpError(400, 'the endpoint is too long')
  return url
}

/**
 * The payload encrypted for one subscription (RFC 8291, `aes128gcm` of RFC 8188): only the
 * browser can read it, not the push service that carries it.
 */
export function encryptPayload(subscription: Subscription, plaintext: Buffer): Buffer {
  const receiver = Buffer.from(subscription.keys.p256dh, 'base64url')
  const authSecret = Buffer.from(subscription.keys.auth, 'base64url')
  if (receiver.length !== 65 || authSecret.length < 16) {
    throw new HttpError(400, 'the subscription keys are not valid')
  }
  const ecdh = createECDH('prime256v1')
  const sender = ecdh.generateKeys()
  const shared = ecdh.computeSecret(receiver)
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), receiver, sender])
  const ikm = Buffer.from(hkdfSync('sha256', shared, authSecret, info, 32))
  const salt = randomBytes(16)
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: aes128gcm\0', 16))
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: nonce\0', 12))
  const cipher = createCipheriv('aes-128-gcm', cek, nonce)
  // One record: the text, then the delimiter of the last record.
  const body = Buffer.concat([
    cipher.update(Buffer.concat([plaintext, Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ])
  const header = Buffer.alloc(21)
  salt.copy(header, 0)
  header.writeUInt32BE(RECORD_SIZE, 16)
  header[20] = sender.length
  return Buffer.concat([header, sender, body])
}

/**
 * Web push for the installed web app (PLAN 5.18, PWA): a browser that allowed notifications
 * subscribes, and the conductor tells it when a request waits for the operator or a task ends.
 * The application server key (VAPID) is made once and kept in the vault.
 */
export class WebPush {
  constructor(
    private readonly store: Store,
    private readonly vault: KeyStore,
    private readonly origin: () => string,
    private readonly log: Logger,
  ) {}

  /** The VAPID key pair, as a JWK in the vault. */
  private keys(): { publicKey: Buffer; jwk: JsonWebKey } {
    let stored = this.vault.get(VAULT_KEY)
    if (!stored) {
      const ecdh = createECDH('prime256v1')
      const publicKey = ecdh.generateKeys()
      const jwk = {
        kty: 'EC',
        crv: 'P-256',
        x: b64u(publicKey.subarray(1, 33)),
        y: b64u(publicKey.subarray(33, 65)),
        d: b64u(ecdh.getPrivateKey()),
      }
      stored = JSON.stringify(jwk)
      this.vault.set(VAULT_KEY, stored)
    }
    const jwk = JSON.parse(stored) as { x: string; y: string }
    const publicKey = Buffer.concat([
      Buffer.from([4]),
      Buffer.from(jwk.x, 'base64url'),
      Buffer.from(jwk.y, 'base64url'),
    ])
    return { publicKey, jwk: jwk as JsonWebKey }
  }

  /** The key a browser subscribes with (`applicationServerKey`). */
  publicKey(): string {
    return b64u(this.keys().publicKey)
  }

  subscribe(input: unknown, actor: string): { ok: true } {
    const sub = input as Partial<Subscription> | undefined
    const endpoint = checkEndpoint(sub?.endpoint).toString()
    const p256dh = String(sub?.keys?.p256dh ?? '')
    const auth = String(sub?.keys?.auth ?? '')
    if (
      Buffer.from(p256dh, 'base64url').length !== 65 ||
      Buffer.from(auth, 'base64url').length < 16
    ) {
      throw new HttpError(400, 'the subscription keys are not valid')
    }
    this.store.addPushSubscription(endpoint, p256dh, auth)
    this.store.audit(actor, 'web.push_subscribed', null, { service: new URL(endpoint).host })
    return { ok: true }
  }

  /** Matches the endpoint the way `subscribe` stored it, so turning notifications off works. */
  unsubscribe(endpoint: string): number {
    let stored = endpoint
    try {
      stored = new URL(endpoint).toString()
    } catch {
      // not a URL: nothing was stored under it
    }
    return this.store.removePushSubscription(stored)
  }

  /** A signed token that says this conductor sends to the push service (RFC 8292). */
  private vapid(endpoint: URL): string {
    const { jwk, publicKey } = this.keys()
    const header = b64u(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })))
    const origin = this.origin()
    const claims = {
      aud: endpoint.origin,
      exp: Math.floor(Date.now() / 1000) + 12 * 3600,
      ...(origin.startsWith('https:') ? { sub: origin } : {}),
    }
    const body = b64u(Buffer.from(JSON.stringify(claims)))
    const key = createPrivateKey({ key: jwk, format: 'jwk' })
    const signature = sign('sha256', Buffer.from(`${header}.${body}`), {
      key,
      dsaEncoding: 'ieee-p1363',
    })
    return `vapid t=${header}.${body}.${b64u(signature)}, k=${b64u(publicKey)}`
  }

  /** Sends to every subscribed browser; a subscription the service says is gone is dropped. */
  async send(message: PushMessage): Promise<number> {
    const rows = this.store.pushSubscriptions()
    let delivered = 0
    await Promise.all(
      rows.map(async (row) => {
        const subscription = {
          endpoint: row.endpoint,
          keys: { p256dh: row.p256dh, auth: row.auth },
        }
        try {
          const endpoint = new URL(row.endpoint)
          const response = await fetch(endpoint, {
            method: 'POST',
            headers: {
              authorization: this.vapid(endpoint),
              'content-encoding': 'aes128gcm',
              'content-type': 'application/octet-stream',
              ttl: String(TTL_SECONDS),
              urgency: 'high',
            },
            body: encryptPayload(subscription, Buffer.from(JSON.stringify(message))),
            // A push service answers itself; a redirect could point the conductor anywhere.
            redirect: 'error',
            signal: AbortSignal.timeout(10_000),
          })
          if (response.status === 404 || response.status === 410) {
            this.store.removePushSubscription(row.endpoint)
          } else if (response.ok) {
            delivered += 1
          } else {
            this.log.warn('a push was not accepted', {
              status: response.status,
              host: endpoint.host,
            })
          }
        } catch (error) {
          this.log.warn('a push could not be sent', { err: error })
        }
      }),
    )
    return delivered
  }
}

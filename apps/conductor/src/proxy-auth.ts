import { createPublicKey, type JsonWebKey, verify } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Config } from './config.js'

type Mode = NonNullable<Config['web']['trustedProxyAuth']>
export type KeyFetcher = (url: string) => Promise<{ keys: (JsonWebKey & { kid?: string })[] }>

/** A refusal with a fixed reason; any other error is reported without its text. */
class Refused extends Error {}

const b64json = (part: string) => {
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
  } catch {
    throw new Refused('malformed token')
  }
}

/**
 * An access proxy in front of the web page vouches for the operator (PLAN 5.20). Cloudflare
 * Access: an RS256 token in `Cf-Access-Jwt-Assertion`, checked against the team's published
 * keys, audience, issuer and lifetime. Header mode: a plain identity header, believed only from
 * the listed proxy addresses. Either way the identity must be the operator's e-mail.
 */
export class ProxyAuth {
  private keys = new Map<string, JsonWebKey>()
  private fetchedAt = Number.NEGATIVE_INFINITY

  constructor(
    private readonly mode: Mode,
    private readonly operatorEmail: string,
    private readonly now: () => number,
    private readonly fetchKeys: KeyFetcher = async (url) => {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) })
      if (!res.ok) throw new Error(`keys: HTTP ${res.status}`)
      return (await res.json()) as { keys: JsonWebKey[] }
    },
  ) {}

  /** `ok` with the identity, or why it was refused. Never throws. */
  async check(req: IncomingMessage): Promise<{ ok: true } | { ok: false; why: string }> {
    try {
      const email = await this.identity(req)
      if (email.toLowerCase() !== this.operatorEmail.toLowerCase()) return no('not the operator')
      return { ok: true }
    } catch (error) {
      // The reason is audited: never text a request chose (a parser's message quotes its input).
      return no(error instanceof Refused ? error.message : 'unreadable token')
    }
  }

  private async identity(req: IncomingMessage): Promise<string> {
    if (this.mode.mode === 'header') {
      const value = req.headers[this.mode.header.toLowerCase()]
      if (typeof value !== 'string' || !value) throw new Refused('no identity header')
      const from = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '')
      if (!this.mode.trustedProxies.includes(from)) throw new Refused('not from a trusted proxy')
      return value
    }
    const token = req.headers['cf-access-jwt-assertion']
    if (typeof token !== 'string' || !token) throw new Refused('no access token')
    const [head, body, sig] = token.split('.')
    if (!head || !body || !sig) throw new Refused('malformed token')
    const header = b64json(head) as { alg?: string; kid?: string }
    if (header.alg !== 'RS256' || !header.kid) throw new Refused('unexpected token algorithm')
    const key = await this.key(header.kid)
    const good = verify(
      'RSA-SHA256',
      Buffer.from(`${head}.${body}`),
      createPublicKey({ key, format: 'jwk' }),
      Buffer.from(sig, 'base64url'),
    )
    if (!good) throw new Refused('bad signature')
    const claims = b64json(body) as {
      aud?: string | string[]
      iss?: string
      exp?: number
      nbf?: number
      email?: string
    }
    const now = this.now() / 1000
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
    if (!aud.includes(this.mode.audience)) throw new Refused('wrong audience')
    if (claims.iss !== `https://${this.mode.teamDomain}`) throw new Refused('wrong issuer')
    if (typeof claims.exp !== 'number' || claims.exp <= now) throw new Refused('expired token')
    if (typeof claims.nbf === 'number' && claims.nbf > now + 60)
      throw new Refused('token not yet valid')
    if (typeof claims.email !== 'string') throw new Refused('no e-mail in token')
    return claims.email
  }

  /** The team's key for `kid`; the set is fetched again when a key is unknown (rotation). */
  private async key(kid: string): Promise<JsonWebKey> {
    if (this.mode.mode !== 'cloudflare-access') throw new Refused('no keys in header mode')
    // At most one fetch a minute, so made-up key ids cannot turn requests into fetches.
    if (!this.keys.has(kid) && this.now() - this.fetchedAt > 60_000) {
      this.fetchedAt = this.now()
      const set = await this.fetchKeys(
        `https://${this.mode.teamDomain}/cdn-cgi/access/certs`,
      ).catch(() => {
        throw new Refused('cannot fetch the signing keys')
      })
      this.keys = new Map(set.keys.filter((k) => k.kid).map((k) => [k.kid as string, k]))
    }
    const key = this.keys.get(kid)
    if (!key) throw new Refused('unknown signing key')
    return key
  }
}

const no = (why: string) => ({ ok: false as const, why })

import { generateKeyPairSync, type KeyObject, sign } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Harness, openLink } from './harness.js'

/** Acceptance 24 (a) to (d): sign-in links that survive previews, and a trusted access proxy. */

let h: Harness
afterEach(() => {
  vi.unstubAllGlobals()
  return h?.close()
})

const TEAM = 'example.cloudflareaccess.com'
const AUDIENCE = 'aud-tag-123'
const OPERATOR = 'operator@example.com'

const keyPair = (kid: string) => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  return { kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256' } }
}
const good = keyPair('k1')
const stranger = keyPair('k1')

function token(
  key: { kid: string; privateKey: KeyObject },
  claims: Record<string, unknown> = {},
): string {
  const now = Math.floor(Date.now() / 1000)
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const head = part({ alg: 'RS256', kid: key.kid, typ: 'JWT' })
  const body = part({
    aud: [AUDIENCE],
    iss: `https://${TEAM}`,
    email: OPERATOR,
    iat: now,
    nbf: now,
    exp: now + 300,
    ...claims,
  })
  const sig = sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key.privateKey)
  return `${head}.${body}.${sig.toString('base64url')}`
}

/** The team's key set, served in place of the access provider's. */
function serveKeys(): string[] {
  const asked: string[] = []
  const real = globalThis.fetch
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.startsWith(`https://${TEAM}/`)) {
      asked.push(url)
      return Promise.resolve(Response.json({ keys: [good.jwk] }))
    }
    return real(input, init)
  })
  return asked
}

const audit = (action: string) =>
  h.conductor.store
    .auditRows({ action, limit: 100 })
    .map((row) => JSON.parse(row.detail_json) as Record<string, unknown>)

async function me(headers: Record<string, string> = {}) {
  const res = await fetch(`${h.conductor.web.url}/api/me`, { headers })
  return { status: res.status, cookie: res.headers.getSetCookie()[0] ?? '' }
}

describe('sign-in links (PLAN 5.20)', () => {
  it('opening a link uses nothing; Continue signs in once; the link lives web.linkTtlMinutes', async () => {
    h = await Harness.start({ config: { web: { bind: '127.0.0.1:0', linkTtlMinutes: 20 } } })
    const link = h.conductor.web.loginLink('operator-1')
    // A preview, a prefetch and the operator's own open: all show the Continue page.
    for (let i = 0; i < 3; i++) {
      const page = await fetch(link, { redirect: 'manual' })
      expect(page.status).toBe(200)
      expect(await page.text()).toContain('Nothing happens until you press Continue')
    }
    const signed = await openLink(link)
    expect(signed.status).toBe(303)
    expect(signed.headers.getSetCookie()[0]).toMatch(/^fm_session=/)
    // The second post, and a post without the cookie of the page that showed it, are refused.
    expect((await openLink(link)).status).toBe(401)

    const other = h.conductor.web.loginLink('operator-1')
    const forged = await fetch(new URL('/login', other), {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: new URL(other).searchParams.get('token') as string }),
    })
    expect(forged.status).toBe(401)
    // That refusal did not burn it: the real browser still signs in.
    expect((await openLink(other)).status).toBe(303)
    expect(audit('web.login_refused').map((row) => row.why)).toEqual(['forged', 'used'])

    const late = h.conductor.web.loginLink('operator-1')
    h.advance(19 * 60_000)
    expect((await fetch(late, { redirect: 'manual' })).status).toBe(200)
    h.advance(61_000)
    const expired = await fetch(late, { redirect: 'manual' })
    expect(expired.status).toBe(401)
    expect(await expired.text()).toContain('This link expired')

    // Spent links and ended sessions are dropped a day after they end, not only on a sign-out.
    const { store } = h.conductor
    const rows = () =>
      ['web_logins', 'web_sessions'].map((table) =>
        h.conductor.store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get(),
      )
    store.pruneWebSignIns(store.now() - 86_400_000)
    expect((await fetch(late, { redirect: 'manual' })).status).toBe(401)
    expect(await (await fetch(late, { redirect: 'manual' })).text()).toContain('This link expired')
    h.advance(13 * 3_600_000)
    store.pruneWebSignIns(store.now() - 86_400_000)
    expect(rows()).toEqual([{ n: 3 }, { n: 2 }])
    h.advance(24 * 3_600_000)
    store.pruneWebSignIns(store.now() - 86_400_000)
    expect(rows()).toEqual([{ n: 0 }, { n: 0 }])
  })

  it('a scanner on the sign-in page makes one audit row a minute, not one a request', async () => {
    h = await Harness.start()
    const base = h.conductor.web.url
    const refusals = () => audit('web.login_refused').map((row) => row.why)
    for (let i = 0; i < 5; i++) {
      expect((await fetch(`${base}/login`, { redirect: 'manual' })).status).toBe(401)
      expect((await fetch(`${base}/login?token=guess${i}`, { redirect: 'manual' })).status).toBe(
        401,
      )
      const post = await fetch(`${base}/login`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: 'fm_login=x' },
        body: new URLSearchParams({ token: `guess${i}`, nonce: 'x' }),
      })
      expect(post.status).toBe(401)
    }
    expect(refusals()).toEqual(['unknown'])
    h.advance(60_000)
    expect((await fetch(`${base}/login`, { redirect: 'manual' })).status).toBe(401)
    expect(refusals()).toEqual(['unknown', 'unknown'])
    // A real link misused is still recorded, under its own reason.
    const link = h.conductor.web.loginLink('operator-1')
    expect((await openLink(link)).status).toBe(303)
    expect((await openLink(link)).status).toBe(401)
    expect(refusals()[0]).toBe('used')
  })

  it('signing out everywhere also kills links not opened yet', async () => {
    h = await Harness.start()
    const unopened = h.conductor.web.loginLink('operator-1')
    expect((await openLink(h.conductor.web.loginLink('operator-1'))).status).toBe(303)
    expect(h.conductor.web.logout('operator-1')).toBe(1)
    expect((await openLink(unopened)).status).toBe(401)
    // A new link after the sign-out works.
    expect((await openLink(h.conductor.web.loginLink('operator-1'))).status).toBe(303)
  })

  it('refuses a Continue post from another site', async () => {
    h = await Harness.start()
    const link = h.conductor.web.loginLink('operator-1')
    const res = await fetch(new URL('/login', link), {
      method: 'POST',
      redirect: 'manual',
      headers: { origin: 'https://evil.example.com' },
    })
    expect(res.status).toBe(403)
  })

  it('lets a browser post Continue from the page itself (no Origin: null)', async () => {
    h = await Harness.start()
    const link = h.conductor.web.loginLink('operator-1')
    const page = await fetch(link, { redirect: 'manual' })
    // Browsers send `Origin: null` on a page's own posts under no-referrer.
    expect(page.headers.get('referrer-policy')).toBe('same-origin')
  })
})

describe('trusted proxy identity (PLAN 5.20)', () => {
  const cloudflare = {
    web: {
      bind: '127.0.0.1:0',
      trustedProxyAuth: { mode: 'cloudflare-access', teamDomain: TEAM, audience: AUDIENCE },
      operatorEmail: OPERATOR,
    },
  }

  it('Cloudflare Access: a valid assertion signs the operator in; anything else is refused and audited', async () => {
    const asked = serveKeys()
    h = await Harness.start({ config: cloudflare })
    const assertion = (claims?: Record<string, unknown>, key = good) => ({
      'cf-access-jwt-assertion': token(key, claims),
    })

    const ok = await me(assertion())
    expect(ok.status).toBe(200)
    expect(ok.cookie).toMatch(/^fm_session=/)
    // The cookie it set works on its own afterwards.
    expect((await me({ cookie: ok.cookie.split(';')[0] as string })).status).toBe(200)
    const [operator] = h.conductor.store.operators()
    expect(operator).toMatchObject({ chat_surface: 'web' })
    expect(audit('web.login').at(-1)).toMatchObject({ with: 'proxy' })

    const now = Math.floor(Date.now() / 1000)
    const refused: [string, Record<string, string>][] = [
      ['expired token', assertion({ exp: now - 10 })],
      ['wrong audience', assertion({ aud: ['another-app'] })],
      ['wrong issuer', assertion({ iss: 'https://other.cloudflareaccess.com' })],
      ['bad signature', assertion({}, stranger)],
      ['not the operator', assertion({ email: 'someone@example.com' })],
      ['no access token', {}],
      ['malformed token', { 'cf-access-jwt-assertion': 'not-a-token' }],
    ]
    for (const [why, headers] of refused) {
      expect((await me(headers)).status, why).toBe(401)
    }
    expect(audit('web.proxy_refused').map((row) => row.why)).toEqual(
      refused.map(([why]) => why).reverse(),
    )
    // The key set was fetched once; an unknown key id does not fetch it again within a minute.
    expect((await me({ 'cf-access-jwt-assertion': token(keyPair('k9')) })).status).toBe(401)
    expect(asked).toHaveLength(1)
    expect(h.conductor.store.operators()).toHaveLength(1)
    // Requests with no token at all (scanners, probes) make one audit row a minute, not one each.
    const noToken = () => audit('web.proxy_refused').filter((row) => row.why === 'no access token')
    for (let i = 0; i < 5; i++) expect((await me()).status).toBe(401)
    expect(noToken()).toHaveLength(1)
    h.advance(60_000)
    expect((await me()).status).toBe(401)
    expect(noToken()).toHaveLength(2)
    h.advance(60_000)
    // A token that does not parse is refused under a fixed reason, never with the request's text.
    const junk = `${Buffer.from('{"alg":').toString('base64url')}.e30.c2ln`
    expect((await me({ 'cf-access-jwt-assertion': junk })).status).toBe(401)
    expect(
      (
        await me({
          'cf-access-jwt-assertion': `${Buffer.from('null').toString('base64url')}.e30.c2ln`,
        })
      ).status,
    ).toBe(401)
    expect(
      audit('web.proxy_refused')
        .slice(0, 2)
        .map((row) => row.why),
    ).toEqual(['unreadable token', 'malformed token'])
  })

  it('header mode believes the header only from a trusted proxy address', async () => {
    const web = (trustedProxies: string[]) => ({
      web: {
        bind: '127.0.0.1:0',
        trustedProxyAuth: { mode: 'header', header: 'X-Auth-Email', trustedProxies },
        operatorEmail: OPERATOR,
      },
    })
    h = await Harness.start({ config: web(['127.0.0.1']) })
    expect((await me({ 'x-auth-email': OPERATOR })).status).toBe(200)
    expect((await me({ 'x-auth-email': 'someone@example.com' })).status).toBe(401)
    await h.close()

    h = await Harness.start({ config: web(['192.0.2.10']) })
    expect((await me({ 'x-auth-email': OPERATOR })).status).toBe(401)
    expect((await me({})).status).toBe(401)
    expect(audit('web.proxy_refused').map((row) => row.why)).toEqual([
      'no identity header',
      'not from a trusted proxy',
    ])
  })

  it('refuses a proxy setting without the operator e-mail', async () => {
    await expect(
      Harness.start({
        config: { web: { trustedProxyAuth: cloudflare.web.trustedProxyAuth } },
      }),
    ).rejects.toThrow(/operatorEmail/)
  })
})

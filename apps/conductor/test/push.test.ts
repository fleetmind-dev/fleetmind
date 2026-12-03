import {
  createDecipheriv,
  createECDH,
  createPublicKey,
  hkdfSync,
  randomBytes,
  verify,
} from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { Harness, openLink, waitFor } from './harness.js'

let h: Harness
let server: Server | undefined
afterEach(async () => {
  await h?.close()
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)))
  server = undefined
})

interface Received {
  path: string
  headers: Record<string, string | string[] | undefined>
  body: Buffer
}

/** A push service on this machine: records what it is sent, answers with `status`. */
async function pushService(status: () => number): Promise<{ url: string; got: Received[] }> {
  const got: Received[] = []
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      got.push({ path: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) })
      res.writeHead(status())
      res.end()
    })
  })
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, got }
}

/** What a browser keeps for its subscription, and how it reads a push (RFC 8291). */
function browser() {
  const ecdh = createECDH('prime256v1')
  const publicKey = ecdh.generateKeys()
  const auth = randomBytes(16)
  return {
    keys: { p256dh: publicKey.toString('base64url'), auth: auth.toString('base64url') },
    read(body: Buffer): unknown {
      const salt = body.subarray(0, 16)
      const idLength = body[20] as number
      const sender = body.subarray(21, 21 + idLength)
      const sealed = body.subarray(21 + idLength)
      const shared = ecdh.computeSecret(sender)
      const info = Buffer.concat([Buffer.from('WebPush: info\0'), publicKey, sender])
      const ikm = Buffer.from(hkdfSync('sha256', shared, auth, info, 32))
      const cek = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: aes128gcm\0', 16))
      const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: nonce\0', 12))
      const decipher = createDecipheriv('aes-128-gcm', cek, nonce)
      decipher.setAuthTag(sealed.subarray(-16))
      const plain = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()])
      expect(plain.at(-1)).toBe(2)
      return JSON.parse(plain.subarray(0, -1).toString('utf8'))
    },
  }
}

/** Checks the VAPID header (RFC 8292) against the key the conductor publishes. */
function checkVapid(header: string, key: string, audience: string): void {
  const [, token, k] = /^vapid t=([\w-]+\.[\w-]+\.[\w-]+), k=([\w-]+)$/.exec(header) ?? []
  expect(k).toBe(key)
  const [head, claims, signature] = (token as string).split('.') as [string, string, string]
  const raw = Buffer.from(key, 'base64url')
  const publicKey = createPublicKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: raw.subarray(1, 33).toString('base64url'),
      y: raw.subarray(33).toString('base64url'),
    },
    format: 'jwk',
  })
  expect(
    verify(
      'sha256',
      Buffer.from(`${head}.${claims}`),
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      Buffer.from(signature, 'base64url'),
    ),
  ).toBe(true)
  const body = JSON.parse(Buffer.from(claims, 'base64url').toString()) as {
    aud: string
    exp: number
  }
  expect(body.aud).toBe(audience)
  expect(body.exp * 1000).toBeGreaterThan(Date.now())
}

async function session(): Promise<{ cookie: string; csrf: string }> {
  const operator = h.conductor.store.operators()[0]?.id as string
  const opened = await openLink(h.conductor.web.loginLink(operator))
  const cookie = (opened.headers.get('set-cookie') ?? '').split(';')[0] as string
  const page = await (await fetch(`${h.conductor.web.url}/fleet`, { headers: { cookie } })).text()
  return { cookie, csrf: /<meta name="csrf" content="([^"]+)">/.exec(page)?.[1] as string }
}

describe('web push to the installed app (PLAN 5.18)', () => {
  it('tells a subscribed browser about a waiting request and a finished task, encrypted', async () => {
    let status = 201
    const service = await pushService(() => status)
    h = await Harness.start({ config: { approvals: { mode: 'chat' } } })
    const node = await h.addNode('alpha')
    await h.pair()
    await h.heard(/Paired/)
    await h.allow(node, 'personal-account')
    const auth = await session()
    const post = (path: string, body: unknown) =>
      fetch(`${h.conductor.web.url}${path}`, {
        method: 'POST',
        headers: {
          cookie: auth.cookie,
          'x-csrf-token': auth.csrf,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      })
    const key = (await (
      await fetch(`${h.conductor.web.url}/api/push/key`, { headers: { cookie: auth.cookie } })
    ).json()) as { key: string }
    expect(Buffer.from(key.key, 'base64url')).toHaveLength(65)

    // Only a browser's real subscription is kept: HTTPS (or this machine), valid keys.
    const phone = browser()
    const endpoint = `${service.url}/push/device-1`
    const bad = await post('/api/push/subscribe', {
      subscription: { endpoint: 'http://push.example.com/x', keys: phone.keys },
    })
    expect(bad.status).toBe(400)
    expect(
      (
        await post('/api/push/subscribe', {
          subscription: { endpoint, keys: { p256dh: 'x', auth: 'y' } },
        })
      ).status,
    ).toBe(400)
    expect(
      (await post('/api/push/subscribe', { subscription: { endpoint, keys: phone.keys } })).status,
    ).toBe(200)

    // A request that waits for the operator.
    await h.surface.say('/policy alpha allow some-account')
    await waitFor(() => service.got.length === 1, 'the push for the approval')
    const first = service.got[0] as Received
    expect(first.path).toBe('/push/device-1')
    expect(first.headers['content-encoding']).toBe('aes128gcm')
    expect(first.headers.ttl).toBe('86400')
    checkVapid(first.headers.authorization as string, key.key, service.url)
    expect(phone.read(first.body)).toEqual({
      title: 'Fleetmind',
      body: 'A request waits for your answer.',
      url: '/waiting',
    })
    // The push service sees no text.
    expect(first.body.toString('latin1')).not.toContain('request')

    // A task that ends.
    await h.surface.say('/run !echo private result text')
    await waitFor(() => service.got.length === 2, 'the push for the finished task')
    const done = phone.read((service.got[1] as Received).body) as { body: string }
    expect(done.body).toBe('Task t1 is done.')
    expect(JSON.stringify(done)).not.toContain('private result text')

    // Turning notifications off finds the subscription however the browser spells its endpoint.
    const bare = service.url // no path: stored as `${service.url}/`
    expect(
      (await post('/api/push/subscribe', { subscription: { endpoint: bare, keys: phone.keys } }))
        .status,
    ).toBe(200)
    const off = await post('/api/push/unsubscribe', { endpoint: bare })
    expect(((await off.json()) as { removed: number }).removed).toBe(1)

    // A subscription the service says is gone is dropped.
    status = 410
    expect(await h.conductor.push.send({ title: 'x', body: 'y', url: '/' })).toBe(0)
    expect(h.conductor.store.pushSubscriptions()).toEqual([])
  })
})

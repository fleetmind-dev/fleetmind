import { randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { silentLogger } from '@fleetmind/core'
import { describe, expect, it } from 'vitest'
import { OAuthFlows } from '../src/oauth.js'
import { Store } from '../src/store.js'
import { FileVault } from '../src/vault.js'

const NAME = '_internal/oauth/notes'

/** A token endpoint that answers only when the test says so. */
function setup() {
  const store = new Store(':memory:')
  const vault = new FileVault(
    join(mkdtempSync(join(tmpdir(), 'fleetmind-oauth-')), 'vault.json'),
    randomBytes(32),
  )
  let answer: (() => void) | undefined
  const fetchFn = (() =>
    new Promise<Response>((resolve) => {
      answer = () =>
        resolve(Response.json({ access_token: 'refreshed', refresh_token: 'r2', expires_in: 3600 }))
    })) as typeof fetch
  const flows = new OAuthFlows(store, vault, () => 'https://example.com/cb', silentLogger, fetchFn)
  // A grant whose access token has already ended, so the next use refreshes it.
  vault.set(
    NAME,
    JSON.stringify({
      resource: 'https://example.com/mcp',
      issuer: 'https://example.com',
      authorizationEndpoint: 'https://example.com/authorize',
      tokenEndpoint: 'https://example.com/token',
      clientId: 'client',
      redirectUri: 'https://example.com/cb',
      accessToken: 'old',
      refreshToken: 'r1',
      expiresAt: store.now() - 1,
    }),
  )
  const reply = async () => {
    await new Promise((resolve) => setImmediate(resolve))
    answer?.()
  }
  return { store, vault, flows, reply }
}

describe('OAuth sign-in races (decision 361)', () => {
  it('a refresh that ends after the connection was removed does not bring its tokens back', async () => {
    const { vault, flows, reply } = setup()
    const token = flows.accessToken('notes')
    flows.forget('notes')
    await reply()
    await expect(token).rejects.toThrow(/sign in again/)
    expect(vault.get(NAME)).toBeUndefined()
  })

  it('a sign-in that finishes during a refresh keeps its tokens', async () => {
    const { vault, flows, reply } = setup()
    const token = flows.accessToken('notes')
    const signedIn = { ...JSON.parse(vault.get(NAME) as string), accessToken: 'new' }
    signedIn.refreshToken = 'r-new'
    signedIn.expiresAt = Date.now() + 3_600_000
    vault.set(NAME, JSON.stringify(signedIn))
    await reply()
    expect(await token).toBe('new')
    expect(JSON.parse(vault.get(NAME) as string)).toMatchObject({
      accessToken: 'new',
      refreshToken: 'r-new',
    })
  })

  it('a refresh keeps a sign-in started meanwhile', async () => {
    const { vault, flows, reply } = setup()
    const token = flows.accessToken('notes')
    const grant = JSON.parse(vault.get(NAME) as string)
    vault.set(NAME, JSON.stringify({ ...grant, pending: { ...grant, clientId: 'client-2' } }))
    await reply()
    expect(await token).toBe('refreshed')
    expect(JSON.parse(vault.get(NAME) as string)).toMatchObject({
      accessToken: 'refreshed',
      refreshToken: 'r2',
      pending: { clientId: 'client-2' },
    })
  })

  it('callbacks with made-up states make one audit row a minute', async () => {
    const { store, flows } = setup()
    for (const state of ['a', 'b', 'c', 'd']) {
      await expect(flows.callback(new URLSearchParams({ state, code: 'x' }))).rejects.toThrow(
        /unknown, used or expired/,
      )
    }
    const rows = store
      .auditRows({ limit: 100 })
      .filter((row) => row.action === 'connection.oauth_refused')
    expect(rows).toHaveLength(1)
  })
})

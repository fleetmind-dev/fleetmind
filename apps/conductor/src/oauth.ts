import { createHash } from 'node:crypto'
import { type Logger, randomToken, sha256Hex } from '@fleetmind/core'
import { HttpError } from './http.js'
import type { Store } from './store.js'
import type { FileVault } from './vault.js'

/** How long a token whose server named no lifetime is used before it is refreshed. */
const DEFAULT_TOKEN_TTL_MS = 60 * 60_000
/** How long an authorization link may wait for the operator. */
const STATE_TTL_MS = 10 * 60_000
const TIMEOUT_MS = 15_000
/** An access token this close to its end is refreshed before it is handed out. */
const REFRESH_MARGIN_MS = 60_000

/** What the conductor keeps of one connection's OAuth sign-in, as one vault entry. */
interface Grant {
  resource: string
  issuer: string
  authorizationEndpoint: string
  tokenEndpoint: string
  scope?: string
  clientId: string
  clientSecret?: string
  redirectUri: string
  accessToken?: string
  refreshToken?: string
  expiresAt?: number
  /** A sign-in started but not finished: it replaces the grant only when its callback lands. */
  pending?: Omit<Grant, 'pending'>
}

interface Discovery {
  issuer: string
  authorizationEndpoint: string
  tokenEndpoint: string
  registrationEndpoint?: string
  scope?: string
}

const vaultName = (connectionId: string) => `_internal/oauth/${connectionId}`

/** Tokens and codes only travel to HTTPS, or to this machine (a local server, a test). */
function checkEndpoint(raw: unknown, what: string): string {
  if (typeof raw !== 'string') throw new Error(`the server's metadata has no ${what}`)
  const url = new URL(raw)
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error(`the ${what} ${url.origin} is not HTTPS`)
  }
  return url.toString()
}

/** `resource_metadata="…"` of a `WWW-Authenticate: Bearer …` header. */
export function resourceMetadataUrl(header: string | null): string | undefined {
  return header ? /resource_metadata="([^"]+)"/i.exec(header)?.[1] : undefined
}

/** RFC 8414 / RFC 9728 well-known addresses: the suffix goes between origin and path. */
function wellKnown(base: string, suffix: string): string[] {
  const url = new URL(base)
  const path = url.pathname.replace(/\/+$/, '')
  const candidates = [`${url.origin}/.well-known/${suffix}${path}`]
  if (path) candidates.push(`${url.origin}/.well-known/${suffix}`)
  return candidates
}

/**
 * OAuth for remote MCP servers (PLAN 5.22), run by the conductor: discovery of the protected
 * resource and its authorization server, dynamic client registration when offered, the
 * authorization code flow with PKCE and a single-use `state` bound to the operator and the
 * connection, and refresh. Tokens live only in the vault; a worker's node gets a short-lived
 * access token sealed to it at spawn.
 */
export class OAuthFlows {
  private readonly refreshing = new Map<string, Promise<string>>()

  constructor(
    private readonly store: Store,
    private readonly files: FileVault,
    private readonly callbackUrl: () => string,
    private readonly log: Logger,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  private grant(connectionId: string): Grant | undefined {
    const text = this.files.get(vaultName(connectionId))
    return text ? (JSON.parse(text) as Grant) : undefined
  }

  private save(connectionId: string, grant: Grant): void {
    this.files.set(vaultName(connectionId), JSON.stringify(grant))
  }

  forget(connectionId: string): void {
    this.files.delete(vaultName(connectionId))
  }

  /** Whether the conductor holds a token for this connection. */
  signedIn(connectionId: string): boolean {
    const grant = this.grant(connectionId)
    return Boolean(grant?.accessToken || grant?.refreshToken)
  }

  /** Metadata addresses come from the MCP server itself: HTTPS (or this machine) only, no redirects. */
  private async getJson(url: string): Promise<Record<string, unknown> | undefined> {
    try {
      const response = await this.fetchFn(checkEndpoint(url, 'metadata document'), {
        headers: { accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      if (!response.ok) return undefined
      return (await response.json()) as Record<string, unknown>
    } catch {
      return undefined
    }
  }

  /** Finds the authorization server of an MCP server from its 401 and metadata documents. */
  async discover(resource: string): Promise<Discovery> {
    let metadataUrl: string | undefined
    try {
      const probe = await this.fetchFn(resource, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      metadataUrl = resourceMetadataUrl(probe.headers.get('www-authenticate'))
      await probe.body?.cancel()
    } catch {
      // Not reachable this way: the well-known addresses may still answer.
    }
    let prm: Record<string, unknown> | undefined
    for (const url of [
      ...(metadataUrl ? [metadataUrl] : []),
      ...wellKnown(resource, 'oauth-protected-resource'),
    ]) {
      prm = await this.getJson(url)
      if (prm) break
    }
    const servers = prm?.authorization_servers
    const issuer =
      Array.isArray(servers) && typeof servers[0] === 'string'
        ? servers[0]
        : new URL(resource).origin
    let as: Record<string, unknown> | undefined
    for (const url of [
      ...wellKnown(issuer, 'oauth-authorization-server'),
      ...wellKnown(issuer, 'openid-configuration'),
    ]) {
      as = await this.getJson(url)
      if (as) break
    }
    if (!as) throw new Error(`no OAuth metadata found for ${new URL(resource).origin}`)
    // RFC 8414 3.3: the document must name the issuer it was fetched for.
    const trim = (value: string) => value.replace(/\/+$/, '')
    if (typeof as.issuer === 'string' && trim(as.issuer) !== trim(issuer)) {
      throw new Error(`the authorization server's metadata names another issuer: ${as.issuer}`)
    }
    const methods = as.code_challenge_methods_supported
    if (!Array.isArray(methods) || !methods.includes('S256')) {
      throw new Error('the authorization server does not support PKCE with S256')
    }
    const scopes = prm?.scopes_supported
    return {
      issuer,
      authorizationEndpoint: checkEndpoint(as.authorization_endpoint, 'authorization endpoint'),
      tokenEndpoint: checkEndpoint(as.token_endpoint, 'token endpoint'),
      registrationEndpoint:
        as.registration_endpoint === undefined
          ? undefined
          : checkEndpoint(as.registration_endpoint, 'registration endpoint'),
      scope: Array.isArray(scopes) && scopes.length > 0 ? scopes.join(' ') : undefined,
    }
  }

  /** Dynamic client registration (RFC 7591), as a public client. */
  private async register(found: Discovery, redirectUri: string) {
    if (!found.registrationEndpoint) {
      throw new Error(
        'the authorization server offers no dynamic client registration, which Fleetmind needs',
      )
    }
    const response = await this.fetchFn(found.registrationEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        client_name: 'Fleetmind',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>
    if (!response.ok || typeof body.client_id !== 'string') {
      throw new Error(`client registration was refused (HTTP ${response.status})`)
    }
    return {
      clientId: body.client_id,
      clientSecret: typeof body.client_secret === 'string' ? body.client_secret : undefined,
    }
  }

  /**
   * Starts a sign-in: returns the authorization link for the operator. The `state` in it is
   * single-use, expires after ten minutes and names the connection and the operator.
   */
  async start(connectionId: string, resource: string, operatorId: string): Promise<string> {
    const redirectUri = this.callbackUrl()
    const found = await this.discover(resource)
    const previous = this.grant(connectionId)
    const sameClient =
      previous && previous.issuer === found.issuer && previous.redirectUri === redirectUri
    const client = sameClient
      ? { clientId: previous.clientId, clientSecret: previous.clientSecret }
      : await this.register(found, redirectUri)
    // The working grant stays in use until this sign-in's callback lands.
    const pending: Omit<Grant, 'pending'> = {
      ...(sameClient ? { refreshToken: previous.refreshToken } : {}),
      resource,
      issuer: found.issuer,
      authorizationEndpoint: found.authorizationEndpoint,
      tokenEndpoint: found.tokenEndpoint,
      scope: found.scope,
      redirectUri,
      ...client,
    }
    this.save(connectionId, previous ? { ...previous, pending } : pending)
    const state = randomToken(24)
    const verifier = randomToken(32)
    this.store.addOAuthState({
      state_hash: sha256Hex(state),
      connection_id: connectionId,
      operator_id: operatorId,
      verifier,
      redirect_uri: redirectUri,
      expires_at: this.store.now() + STATE_TTL_MS,
    })
    const url = new URL(found.authorizationEndpoint)
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    for (const [key, value] of Object.entries({
      response_type: 'code',
      client_id: client.clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
      resource,
      ...(found.scope ? { scope: found.scope } : {}),
    })) {
      url.searchParams.set(key, value)
    }
    this.store.audit(operatorId, 'connection.oauth_started', connectionId, {
      issuer: found.issuer,
    })
    return url.toString()
  }

  /**
   * The authorization server sent the operator's browser back. An unknown, used or expired
   * state is refused before anything else; the code is exchanged once.
   */
  async callback(query: URLSearchParams): Promise<{ connectionId: string; operatorId: string }> {
    const state = query.get('state') ?? ''
    const row = state ? this.store.takeOAuthState(sha256Hex(state)) : undefined
    if (!row || row.expires_at <= this.store.now()) {
      // Anyone can open this address: an unknown state is audited once a minute (decision 361).
      if (row) {
        this.store.audit('stranger', 'connection.oauth_refused', row.connection_id, {
          reason: 'expired',
        })
      } else this.store.auditRefusal('connection.oauth_refused', 'unknown state')
      throw new HttpError(400, 'this sign-in link is unknown, used or expired: start it again')
    }
    const saved = this.grant(row.connection_id)
    const grant = saved?.pending ?? saved
    const code = query.get('code')
    if (!grant || !code) {
      const reason = query.get('error') ?? 'no code'
      this.store.audit(row.operator_id, 'connection.oauth_failed', row.connection_id, { reason })
      throw new HttpError(400, `the sign-in did not finish: ${reason.slice(0, 100)}`)
    }
    await this.token(row.connection_id, grant, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: row.redirect_uri,
      code_verifier: row.verifier,
    })
    this.store.audit(row.operator_id, 'connection.oauth_connected', row.connection_id)
    return { connectionId: row.connection_id, operatorId: row.operator_id }
  }

  private async token(
    connectionId: string,
    grant: Grant,
    fields: Record<string, string>,
  ): Promise<string> {
    const body = new URLSearchParams({
      ...fields,
      client_id: grant.clientId,
      resource: grant.resource,
      ...(grant.clientSecret ? { client_secret: grant.clientSecret } : {}),
    })
    const response = await this.fetchFn(grant.tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const answer = (await response.json().catch(() => ({}))) as Record<string, unknown>
    if (!response.ok || typeof answer.access_token !== 'string') {
      const reason = typeof answer.error === 'string' ? answer.error : `HTTP ${response.status}`
      throw new HttpError(502, `the authorization server refused the token request: ${reason}`)
    }
    // The grant may have changed while the server answered (decision 361).
    const now = this.grant(connectionId)
    if (!now) throw new HttpError(409, `connection ${connectionId} was removed`)
    if (fields.grant_type === 'refresh_token' && now.accessToken !== grant.accessToken) {
      // A sign-in finished meanwhile: its tokens win over this refresh.
      if (now.accessToken) return now.accessToken
      throw new HttpError(409, `the sign-in of ${connectionId} changed`)
    }
    const expiresIn = typeof answer.expires_in === 'number' ? answer.expires_in : undefined
    const refreshToken =
      typeof answer.refresh_token === 'string' ? answer.refresh_token : grant.refreshToken
    this.save(connectionId, {
      ...grant,
      // A refresh keeps a sign-in started meanwhile; a finished sign-in clears its own.
      ...(fields.grant_type === 'refresh_token' && now.pending ? { pending: now.pending } : {}),
      accessToken: answer.access_token,
      // A server that does not rotate the refresh token keeps the one it gave before.
      refreshToken,
      // No lifetime named: refresh after an hour when we can, rather than hand out a dead token.
      expiresAt:
        expiresIn !== undefined
          ? this.store.now() + expiresIn * 1000
          : refreshToken
            ? this.store.now() + DEFAULT_TOKEN_TTL_MS
            : undefined,
    })
    return answer.access_token
  }

  /** A valid access token for a worker, refreshed first when it is about to end. */
  accessToken(connectionId: string): Promise<string> {
    const grant = this.grant(connectionId)
    if (!grant?.accessToken) {
      return Promise.reject(new Error(`connection ${connectionId} is not signed in yet`))
    }
    const fresh =
      grant.expiresAt === undefined || grant.expiresAt - REFRESH_MARGIN_MS > this.store.now()
    if (fresh) return Promise.resolve(grant.accessToken)
    if (!grant.refreshToken) {
      return Promise.reject(new Error(`the sign-in of ${connectionId} expired: sign in again`))
    }
    // One refresh at a time per connection: a rotated refresh token is valid only once.
    const running = this.refreshing.get(connectionId)
    if (running) return running
    const refresh = this.token(connectionId, grant, {
      grant_type: 'refresh_token',
      refresh_token: grant.refreshToken,
    })
      .catch((error: Error) => {
        this.log.warn('an OAuth refresh failed', { connection: connectionId })
        this.store.audit('conductor', 'connection.oauth_expired', connectionId, {
          reason: error.message,
        })
        throw new Error(`the sign-in of ${connectionId} expired: sign in again`)
      })
      .finally(() => this.refreshing.delete(connectionId))
    this.refreshing.set(connectionId, refresh)
    return refresh
  }
}

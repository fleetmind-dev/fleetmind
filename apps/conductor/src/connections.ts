import { HttpMcpClient, type Logger, type McpToolSpec } from '@fleetmind/core'
import {
  BrandsOutput,
  brandedRoute,
  ConnectionConfig,
  type ConnectionSpec,
  checkConnection,
  Label,
  ToolAccess,
  toolAccess,
  type Verdict,
} from '@fleetmind/protocol'
import { z } from 'zod'
import type { Accounts } from './accounts.js'
import type { Hub } from './hub.js'
import type { OAuthFlows } from './oauth.js'
import type { Policies } from './policies.js'
import { r } from './replies.js'
import type { Vault } from './secrets.js'
import type { ConnectionRow, Store, WorkerRow } from './store.js'

export const ConnectionInput = z.strictObject({
  id: Label,
  /** What it reaches: an issue tracker, a chat workspace, a mailbox. */
  service: Label,
  label: z.string().min(1).max(80).optional(),
  classification: z.string().min(1).optional(),
  /** Whether what it writes is labelled as coming from an app. Not known counts as yes. */
  brandsOutput: BrandsOutput.default('unknown'),
  brandNote: z.string().max(200).optional(),
  /** The connection to write through instead, when this one brands what it writes. */
  writeRoute: Label.optional(),
  /** Account ids and node labels that may use it. Empty: none. */
  allowedAccounts: z.array(Label).default([]),
  allowedNodes: z.array(Label).default([]),
  /** Project names whose workers may use it. Empty: every project. */
  allowedProjects: z.array(Label).default([]),
  config: ConnectionConfig,
})
export type ConnectionInput = z.input<typeof ConnectionInput>

export interface Connection {
  id: string
  service: string
  label: string
  classification?: string
  brandsOutput: BrandsOutput
  brandNote?: string
  writeRoute?: string
  accountIds: string[]
  nodeIds: string[]
  projects: string[]
  config: ConnectionConfig
  /** `active`, or `needs_sign_in` for an OAuth server the operator has not signed in to yet. */
  state: string
}

/** A tool as Test connection lists it, with what the operator allows of it. */
export interface TestedTool {
  name: string
  description?: string
  readOnlyHint: boolean
  access: ToolAccess
}

const deny = (rule: string, message: string): Verdict => ({ ok: false, rule, message })

/** The names of the vault secrets a connection needs, by the key the node knows them under. */
function secretNames(config: ConnectionConfig): Record<string, string> {
  if (config.kind === 'mcp-stdio' || config.kind === 'cli') return config.secretEnv
  const names: Record<string, string> = config.secret ? { token: config.secret } : {}
  if (config.kind === 'mcp-http') {
    for (const [header, name] of Object.entries(config.headers)) names[`header:${header}`] = name
  }
  return names
}

const usesOAuth = (config: ConnectionConfig) => config.kind === 'mcp-http' && config.oauth

/**
 * Tools and connectors (PLAN 5.15): the operator connects a tool once, and every worker that
 * may use it gets it at spawn. Nothing here gives a worker a credential: the values are sealed
 * to the worker's node, which keeps them in its own process and puts itself between the
 * worker and the tool.
 */
export class Connections {
  constructor(
    private readonly store: Store,
    private readonly policies: Policies,
    private readonly accounts: Accounts,
    private readonly vault: Vault,
    private readonly log: Logger,
    private readonly oauth?: OAuthFlows,
    private readonly hub?: Hub,
  ) {}

  private read(row: ConnectionRow): Connection {
    return {
      id: row.id,
      service: row.service,
      label: row.label,
      classification: row.classification ?? undefined,
      brandsOutput: row.brands_output,
      brandNote: row.brand_note ?? undefined,
      writeRoute: row.write_route_id ?? undefined,
      accountIds: this.store.connectionAccounts(row.id),
      nodeIds: this.store.connectionNodes(row.id),
      projects: JSON.parse(row.projects_json) as string[],
      config: ConnectionConfig.parse(JSON.parse(row.config_json)),
      state: row.state,
    }
  }

  get(id: string): Connection | undefined {
    const row = this.store.connection(id)
    return row && this.read(row)
  }

  list(): Connection[] {
    return this.store.connections().map((row) => this.read(row))
  }

  private nodeIds(labels: string[]): string[] {
    return labels.map((label) => {
      const node = this.store.nodeByLabel(label)
      if (!node) throw new Error(r('connection.noNode', { label }))
      return node.id
    })
  }

  private checkAccounts(ids: string[]): void {
    for (const id of ids) {
      if (!this.accounts.get(id)) throw new Error(r('connection.noAccount', { id }))
    }
  }

  /** A write route must reach the same service and must not brand what it writes. */
  private checkRoute(service: string, routeId: string | undefined, self: string): void {
    if (!routeId) return
    const route = this.get(routeId)
    if (!route || route.id === self) throw new Error(r('connection.noConnection', { id: routeId }))
    if (route.service !== service) {
      throw new Error(
        r('connection.routeService', { id: routeId, reaches: route.service, service }),
      )
    }
    if (route.brandsOutput !== 'no') {
      throw new Error(r('connection.routeUnbranded', { id: routeId }))
    }
  }

  /** Connects a tool. Only the operator's surfaces call this. */
  add(input: ConnectionInput, actor: string): Connection {
    const connection = ConnectionInput.parse(input)
    // `browser` is the machine's own browser (PLAN 5.29), set up on each node.
    if (this.store.connection(connection.id) || connection.id === 'browser') {
      throw new Error(r('connection.exists', { id: connection.id }))
    }
    this.checkAccounts(connection.allowedAccounts)
    const nodeIds = this.nodeIds(connection.allowedNodes)
    this.checkRoute(connection.service, connection.writeRoute, connection.id)
    const { config } = connection
    if (config.kind === 'cli' && !config.get.includes('{name}')) {
      throw new Error(r('connection.needsName'))
    }
    if (config.kind === 'mcp-http' && config.oauth && config.secret) {
      throw new Error(r('connection.oauthAndToken'))
    }
    this.store.tx(() => {
      this.store.addConnection({
        id: connection.id,
        kind: config.kind,
        service: connection.service,
        label: connection.label ?? connection.id,
        classification: connection.classification,
        brandsOutput: connection.brandsOutput,
        brandNote: connection.brandNote,
        writeRouteId: connection.writeRoute,
        configJson: JSON.stringify(config),
      })
      this.store.setConnectionAccounts(connection.id, connection.allowedAccounts)
      this.store.setConnectionNodes(connection.id, nodeIds)
      this.store.setConnectionProjects(connection.id, connection.allowedProjects)
      if (usesOAuth(config)) this.store.setConnectionState(connection.id, 'needs_sign_in')
      this.store.audit(actor, 'connection.added', connection.id, {
        kind: config.kind,
        service: connection.service,
        classification: connection.classification,
        brandsOutput: connection.brandsOutput,
        allowedAccounts: connection.allowedAccounts,
        allowedNodes: connection.allowedNodes,
        allowedProjects: connection.allowedProjects,
      })
    })
    return this.get(connection.id) as Connection
  }

  /** Changes who may use a connection, or what is known about how it writes. */
  update(
    id: string,
    change: {
      brandsOutput?: BrandsOutput
      brandNote?: string
      writeRoute?: string | null
      classification?: string
      allowedAccounts?: string[]
      allowedNodes?: string[]
      allowedProjects?: string[]
      /** What the operator allows of each tool of an MCP server; null drops the list. */
      tools?: Record<string, ToolAccess> | null
    },
    actor: string,
  ): Connection {
    const current = this.get(id)
    if (!current) throw new Error(r('connection.noConnection', { id }))
    if (change.writeRoute) this.checkRoute(current.service, change.writeRoute, id)
    if (change.allowedAccounts) this.checkAccounts(change.allowedAccounts)
    const nodeIds = change.allowedNodes && this.nodeIds(change.allowedNodes)
    const { config } = current
    if (change.tools !== undefined && config.kind !== 'mcp-stdio' && config.kind !== 'mcp-http') {
      throw new Error(r('connection.toolsOnlyMcp', { id }))
    }
    const tools = change.tools && z.record(z.string(), ToolAccess).parse(change.tools)
    this.store.tx(() => {
      this.store.setConnection(id, {
        ...(change.brandsOutput ? { brands_output: change.brandsOutput } : {}),
        ...(change.brandNote === undefined ? {} : { brand_note: change.brandNote }),
        ...(change.writeRoute === undefined ? {} : { write_route_id: change.writeRoute }),
        ...(change.classification ? { classification: change.classification } : {}),
      })
      if (change.allowedAccounts) this.store.setConnectionAccounts(id, change.allowedAccounts)
      if (nodeIds) this.store.setConnectionNodes(id, nodeIds)
      if (change.allowedProjects) this.store.setConnectionProjects(id, change.allowedProjects)
      if (change.tools !== undefined) {
        const { tools: _old, ...rest } = config as { tools?: unknown }
        this.store.setConnectionConfig(id, JSON.stringify(tools ? { ...rest, tools } : rest))
      }
      this.store.audit(actor, 'connection.changed', id, change)
    })
    return this.get(id) as Connection
  }

  remove(id: string, actor: string): boolean {
    const removed = this.store.deleteConnection(id)
    if (removed) {
      this.oauth?.forget(id)
      this.store.audit(actor, 'connection.removed', id)
    }
    return removed
  }

  /** Starts the OAuth sign-in of a remote MCP server: the link the operator opens. */
  async signIn(id: string, operatorId: string): Promise<string> {
    const connection = this.get(id)
    if (!connection) throw new Error(r('connection.noConnection', { id }))
    if (connection.config.kind !== 'mcp-http' || !connection.config.oauth || !this.oauth) {
      throw new Error(r('connection.notOAuth', { id }))
    }
    return this.oauth.start(id, connection.config.url, operatorId)
  }

  /** The OAuth callback: tokens are kept, and the connection is ready for workers. */
  async finishSignIn(query: URLSearchParams): Promise<string> {
    if (!this.oauth) throw new Error('OAuth is not available')
    const { connectionId } = await this.oauth.callback(query)
    this.store.setConnectionState(connectionId, 'active')
    return connectionId
  }

  /**
   * Test connection (PLAN 5.22): lists the server's tools with what the operator allows of
   * each. A remote server is reached from the conductor; a local one from `nodeLabel`, which
   * must be allowed to run it.
   */
  async test(id: string, actor: string, nodeLabel?: string): Promise<TestedTool[]> {
    const connection = this.get(id)
    if (!connection) throw new Error(r('connection.noConnection', { id }))
    const { config } = connection
    let tools: McpToolSpec[]
    // Secret values sent in this test: an error that quotes one (fetch does) must not show it.
    const sent: string[] = []
    try {
      if (config.kind === 'mcp-http') {
        const headers: Record<string, string> = {}
        const names = secretNames(config)
        const token = config.oauth
          ? await this.oauthToken(connection)
          : names.token && (await this.vault.secrets.get(names.token))
        if (names.token && token === undefined) {
          throw new Error(r('connection.secretMissing', { name: names.token }))
        }
        if (token) headers[config.header] = [config.scheme, token].filter(Boolean).join(' ')
        for (const [header, name] of Object.entries(config.headers)) {
          const value = await this.vault.secrets.get(name)
          if (value === undefined) throw new Error(r('connection.secretMissing', { name }))
          headers[header] = value
        }
        sent.push(...Object.values(headers))
        const client = new HttpMcpClient(config.url, headers)
        tools = await client.tools()
        client.close()
      } else if (config.kind === 'mcp-stdio') {
        const node = nodeLabel ? this.store.nodeByLabel(nodeLabel) : undefined
        if (!node || !this.hub) throw new Error(r('connection.testNeedsNode', { id }))
        const listed = checkConnection(this.policies.active(node.id)?.policy ?? null, connection)
        if (!listed.ok) throw new Error(listed.message)
        if (!connection.nodeIds.includes(node.id)) {
          throw new Error(r('connection.notOnNode', { id, node: node.label }))
        }
        const secrets = await this.vault.sealConnectionTo(
          node.id,
          (key) => `connection-test:${id}:${key}`,
          id,
          secretNames(config),
        )
        const result = await this.hub.instruct(node.id, {
          op: 'connection.test',
          connection: { ...this.spec(connection), secrets },
        })
        if (!result.ok) throw new Error(result.message ?? 'the node could not reach the server')
        tools = ((result.data as { tools?: McpToolSpec[] } | undefined)?.tools ?? []).slice(0, 500)
      } else {
        throw new Error(r('connection.toolsOnlyMcp', { id }))
      }
    } catch (error) {
      let reason = (error as Error).message
      for (const value of sent) if (value) reason = reason.split(value).join('[redacted]')
      this.store.audit(actor, 'connection.tested', id, { ok: false, reason })
      throw new Error(reason)
    }
    this.store.audit(actor, 'connection.tested', id, { ok: true, tools: tools.length })
    return tools.map((tool) => ({
      name: tool.name,
      ...(tool.description ? { description: tool.description.slice(0, 500) } : {}),
      readOnlyHint: tool.annotations?.readOnlyHint === true,
      access: toolAccess(config, tool),
    }))
  }

  private oauthToken(connection: Connection): Promise<string> {
    if (!this.oauth) return Promise.reject(new Error('OAuth is not available'))
    return this.oauth.accessToken(connection.id)
  }

  private spec(connection: Connection): Omit<ConnectionSpec, 'secrets'> {
    return {
      id: connection.id,
      service: connection.service,
      classification: connection.classification,
      brandsOutput: connection.brandsOutput,
      writeRoute: connection.writeRoute,
      config: connection.config,
    }
  }

  /**
   * The whole rule of PLAN 5.15: the node policy lists the connection, the connection allows
   * the node and the account, and the labels agree. Every part must hold.
   */
  verdict(connection: Connection, nodeId: string, accountId: string, project?: string): Verdict {
    if (connection.projects.length > 0 && !(project && connection.projects.includes(project))) {
      return deny(
        'connection_project',
        r('connection.notForProject', { id: connection.id, project: project ?? '-' }),
      )
    }
    const policy = this.policies.active(nodeId)?.policy ?? null
    const listed = checkConnection(policy, connection)
    if (!listed.ok) return listed
    const node = this.store.node(nodeId)?.label ?? nodeId
    if (!connection.nodeIds.includes(nodeId)) {
      return deny('connection_node', r('connection.notOnNode', { id: connection.id, node }))
    }
    if (!connection.accountIds.includes(accountId)) {
      return deny(
        'connection_account',
        r('connection.notForAccount', { id: connection.id, account: accountId }),
      )
    }
    // A work connection only under a work account, and the reverse.
    const account = this.accounts.get(accountId)?.caps.classification ?? policy?.classification
    if (connection.classification && account && connection.classification !== account) {
      const message = r('connection.classMismatch', {
        id: connection.id,
        classification: connection.classification,
        account: accountId,
        accountClass: account,
      })
      return deny('connection_classification', message)
    }
    return { ok: true }
  }

  /** A hint when a connection names no account or no node: empty means none, so no worker gets it. */
  reachHint(connection: Connection): string {
    const missing = [
      connection.accountIds.length === 0 ? 'account' : '',
      connection.nodeIds.length === 0 ? 'node' : '',
    ].filter(Boolean)
    if (missing.length === 0) return ''
    return r('connection.reachesNoWorker', { id: connection.id, missing: missing.join(' and ') })
  }

  /** The connections a worker on this node under this account gets. */
  usable(nodeId: string, accountId: string, project?: string): Connection[] {
    return this.list().filter(
      (connection) => this.verdict(connection, nodeId, accountId, project).ok,
    )
  }

  /**
   * What goes into a worker's spawn instruction: each usable connection with its credentials
   * sealed to the node. One whose secret is missing is left out, and the audit log says so.
   */
  async forWorker(worker: WorkerRow): Promise<ConnectionSpec[]> {
    const specs: ConnectionSpec[] = []
    const project = worker.project ?? undefined
    for (const connection of this.usable(worker.node_id, worker.account_id, project)) {
      try {
        const minted: Record<string, string> = usesOAuth(connection.config)
          ? { token: await this.oauthToken(connection) }
          : {}
        const secrets = await this.vault.sealConnection(
          worker,
          connection.id,
          secretNames(connection.config),
          minted,
        )
        specs.push({ ...this.spec(connection), secrets })
      } catch (error) {
        const reason = (error as Error).message
        this.log.warn('a connection was left out of a worker', { connection: connection.id })
        this.store.audit('conductor', 'connection.unavailable', worker.id, {
          connection: connection.id,
          reason,
        })
      }
    }
    return specs
  }

  /**
   * True when a worker with these settings on that node could write to `service` without a
   * label: a write that waited for a route can go out.
   */
  hasWriteRoute(
    service: string,
    nodeId: string,
    accountId: string,
    attribution: { omitAi: boolean; allowBranded: string[] },
    project?: string,
  ): boolean {
    return this.usable(nodeId, accountId, project).some(
      (connection) => connection.service === service && !brandedRoute(connection, attribution),
    )
  }
}

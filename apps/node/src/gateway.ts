import { accessSync, constants, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { run, terminate, type WriteRoute } from '@fleetmind/adapter-sdk'
import type { McpResult, McpToolSpec } from '@fleetmind/core'
import {
  brandedRoute,
  type ConnectionSpec,
  toolAccess,
  type WorkerEvent,
  type WorkerSettings,
} from '@fleetmind/protocol'
import { z } from 'zod'
import {
  checkCommits,
  checkContent,
  checkRoute,
  type GateVerdict,
  MAX_PUSH_COMMITS,
  MAX_PUSH_TEXT,
  writeRoutes,
} from './gate.js'
import { HttpMcpClient, StdioMcpClient, type ToolClient } from './mcp-client.js'

/** A connection with its credentials opened. They exist only in the node agent's memory. */
export interface OpenConnection {
  spec: ConnectionSpec
  secrets: Record<string, string>
  /**
   * For a server a repository declares: where it runs and its whole environment, which are
   * the worker's own. An operator's connection runs apart from the worker instead.
   */
  confined?: { cwd: string; env: Record<string, string> }
}

export interface GatewayOptions {
  /** The worker's private directory: wrappers and the servers' working directory live in it. */
  dir: string
  settings: WorkerSettings
  connections: OpenConnection[]
  /** Where programs are looked up: the worker's PATH, without the wrappers. */
  path: string
  /** How this program is started again: `[node, bundle]`. */
  self: string[]
  /** The names of the secrets the worker's scope holds right now. */
  scopeSecrets(): string[]
  holdsSecret(text: string): boolean
  learnSecret(value: string): void
  emit(event: WorkerEvent): void
}

/**
 * The MCP client for a connection, with its credentials: a static token and header secrets for
 * a remote server (`header:<Name>` keys), the environment for a local one. Undefined for kinds
 * that are not MCP servers.
 */
export function openClient(
  { spec, secrets, confined }: OpenConnection,
  cwd: string,
  path: string,
): ToolClient | undefined {
  const { config } = spec
  if (config.kind === 'mcp-stdio') {
    // The server gets a path, what its configuration names, and nothing of the worker's.
    const env = { PATH: path, HOME: cwd, TMPDIR: cwd, ...config.env, ...secrets }
    return new StdioMcpClient(config.command, confined ?? { cwd, env })
  }
  if (config.kind !== 'mcp-http') return undefined
  const headers = authHeaders(config, secrets.token)
  for (const name of Object.keys(config.headers)) {
    const value = secrets[`header:${name}`]
    if (value !== undefined) headers[name] = value
  }
  return new HttpMcpClient(config.url, headers)
}

/** Between a connection's name and a tool's: `tracker__comment`. */
const SEPARATOR = '__'
const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']
const TIMEOUT_MS = 30_000
const MAX_TEXT = 256 * 1024
const MAX_WRITE_SUMMARY = 2000

const Commit = z.object({
  sha: z.string().max(64),
  author: z.string().max(500),
  committer: z.string().max(500),
  message: z.string(),
  added: z.string(),
})
/** What a command-line wrapper asks before it lets a write out. */
const CheckRequest = z.object({
  channel: z.enum(['git', 'cli']),
  service: z.string().min(1).max(80),
  item: z.string().min(1).max(200),
  commits: z
    .array(Commit)
    .max(MAX_PUSH_COMMITS)
    .refine(
      (commits) =>
        commits.reduce((sum, commit) => sum + commit.added.length + commit.message.length, 0) <=
        MAX_PUSH_TEXT,
    )
    .optional(),
  payload: z.unknown().optional(),
})
const CliRequest = z.object({ name: z.string(), argv: z.array(z.string().max(4000)).max(64) })

const shellQuoted = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`

/** The first executable named `name` on `path`, or undefined. */
export function findProgram(name: string, path: string): string | undefined {
  for (const dir of path.split(delimiter).filter(Boolean)) {
    const file = join(dir, name)
    try {
      if (!statSync(file).isFile()) continue
      accessSync(file, constants.X_OK)
      return file
    } catch {
      // not here
    }
  }
  return undefined
}

/**
 * What stands between one worker and its connections (PLAN 5.15, 5.17). The worker's agent
 * sees one MCP server, the node's bridge; behind it this gateway offers the tools of every
 * connection the worker may use, makes each call itself with the credential, and puts every
 * write through the outbound-write gate first. Command-line writes (a push, a pull request,
 * the secrets manager) reach it through small wrappers on the worker's PATH.
 */
export class WorkerGateway {
  private readonly clients = new Map<string, ToolClient>()
  /** The tools of each MCP connection as last listed, to know which ones write. */
  private readonly listed = new Map<string, McpToolSpec[]>()
  /** Blocked attempts in a row, per item. */
  private readonly attempts = new Map<string, number>()
  /** Services with a blocked write since their last write that went out. */
  private readonly troubled = new Set<string>()

  /** Calls from the command-line wrappers, next to the MCP methods on the worker's socket. */
  readonly methods: Record<string, (params: unknown) => Promise<unknown>> = {
    'gate/check': async (params) => this.check(params),
    'cli/run': (params) => this.runCli(params),
  }

  constructor(private readonly options: GatewayOptions) {
    for (const connection of options.connections) this.connect(connection)
  }

  private connect(connection: OpenConnection): void {
    const client = openClient(connection, join(this.options.dir, 'tmp'), this.options.path)
    if (client) this.clients.set(connection.spec.id, client)
  }

  has(id: string): boolean {
    return this.options.connections.some(({ spec }) => spec.id === id)
  }

  /** Adds a connection found after the worker started (a server its repository declares). */
  add(connection: OpenConnection): void {
    this.options.connections.push(connection)
    this.connect(connection)
  }

  /** Where writes to each service go, for the agent's instructions. */
  routes(): WriteRoute[] {
    return writeRoutes(this.specs(), this.options.settings)
  }

  private specs(): ConnectionSpec[] {
    return this.options.connections.map((connection) => connection.spec)
  }

  // --- tools ------------------------------------------------------------------------------------

  /** The tools of every connection, under `<connection>__<tool>`. */
  async tools(): Promise<McpToolSpec[]> {
    const all: McpToolSpec[] = []
    for (const { spec } of this.options.connections) {
      // A connection that brands what it writes is read-only here: its write tools are left out.
      const readOnly = brandedRoute(spec, this.options.settings)
      if (spec.config.kind === 'api') {
        all.push(apiTool(spec, readOnly))
        continue
      }
      const client = this.clients.get(spec.id)
      if (!client) continue
      try {
        this.listed.set(spec.id, await client.tools())
      } catch (error) {
        const message = `connection ${spec.id} is not available: ${(error as Error).message}`
        this.options.emit({ type: 'error', code: 'connection_failed', message })
        continue
      }
      for (const tool of this.listed.get(spec.id) ?? []) {
        const access = toolAccess(spec.config, tool)
        if (access === 'blocked' || (readOnly && access !== 'read')) continue
        all.push({
          ...tool,
          name: `${spec.id}${SEPARATOR}${tool.name}`,
          description: `[${spec.service}] ${tool.description ?? ''}`,
        })
      }
    }
    return all
  }

  /** Handles a tool of a connection. Undefined when the name is not one of this worker's. */
  call(name: string, args: Record<string, unknown>): Promise<McpResult> | undefined {
    const at = name.indexOf(SEPARATOR)
    const open = this.options.connections.find(({ spec }) => spec.id === name.slice(0, at))
    if (at <= 0 || !open) return undefined
    return this.use(open, name.slice(at + SEPARATOR.length), args)
  }

  private async use(
    open: OpenConnection,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<McpResult> {
    const { spec } = open
    let item = `${spec.id}${SEPARATOR}${tool}`
    const client = this.clients.get(spec.id)
    let write: boolean
    if (spec.config.kind === 'api') {
      if (tool !== 'request') return { text: `unknown tool ${item}`, isError: true }
      const method = String(args.method ?? 'GET').toUpperCase()
      write = !['GET', 'HEAD'].includes(method)
      // One item per endpoint: a write to one place is not cleared by a write to another.
      item = `${item} ${method} ${String(args.path ?? '')}`
    } else {
      if (!client) return { text: `unknown tool ${item}`, isError: true }
      if (!this.listed.has(spec.id)) this.listed.set(spec.id, await client.tools())
      const known = this.listed.get(spec.id)?.find((candidate) => candidate.name === tool)
      const access = known && toolAccess(spec.config, known)
      if (!access || access === 'blocked') return { text: `unknown tool ${item}`, isError: true }
      write = access === 'write'
    }
    if (write) {
      const summary = `${item} ${JSON.stringify(args)}`.slice(0, MAX_WRITE_SUMMARY)
      const route = checkRoute(spec, this.specs(), this.options.settings)
      const verdict = route.ok
        ? checkContent(args, this.options.settings, this.options.holdsSecret)
        : route
      const channel = spec.config.kind === 'api' ? 'api' : 'mcp'
      this.record(channel, spec.service, spec.id, item, verdict, summary)
      if (!verdict.ok) return { text: verdict.message, isError: true }
    }
    const result =
      spec.config.kind === 'api'
        ? await this.request(open, args)
        : await (client as ToolClient).call(tool, args)
    if (write && !result.isError) this.wentOut(spec.service, spec.id, item)
    return result
  }

  /** One request to a service's API (`api` connection), with the operator's token added here. */
  private async request(open: OpenConnection, args: Record<string, unknown>): Promise<McpResult> {
    const { config } = open.spec
    if (config.kind !== 'api') throw new Error('not an API connection')
    const method = String(args.method ?? 'GET').toUpperCase()
    if (!HTTP_METHODS.includes(method))
      return { text: `unsupported method ${method}`, isError: true }
    const base = new URL(config.baseUrl.endsWith('/') ? config.baseUrl : `${config.baseUrl}/`)
    let target: URL
    try {
      target = new URL(String(args.path ?? '').replace(/^\/+/, ''), base)
    } catch {
      return { text: 'invalid path', isError: true }
    }
    // The token goes to this API and nowhere else.
    if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname)) {
      return { text: 'that path is outside the API of this connection', isError: true }
    }
    for (const [key, value] of Object.entries((args.query ?? {}) as Record<string, unknown>)) {
      target.searchParams.set(key, String(value))
    }
    const body = args.body === undefined ? undefined : JSON.stringify(args.body)
    const response = await fetch(target, {
      method,
      headers: {
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...authHeaders(config, open.secrets.token),
      },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const text = (await response.text()).slice(0, MAX_TEXT)
    return { text: `HTTP ${response.status}\n${text}`, isError: response.status >= 400 }
  }

  // --- the gate ---------------------------------------------------------------------------------

  /** Reports a refused write to the conductor, with how often this item was refused in a row. */
  private record(
    channel: string,
    service: string,
    connection: string | undefined,
    item: string,
    verdict: GateVerdict,
    write?: string,
  ): void {
    if (verdict.ok) return
    const key = `${channel}:${item}`
    const attempt = (this.attempts.get(key) ?? 0) + 1
    this.attempts.set(key, attempt)
    this.troubled.add(verdict.outcome === 'blocked' ? `${service}\n${item}` : service)
    this.options.emit({
      type: 'attribution',
      outcome: verdict.outcome,
      channel,
      service,
      connection,
      item,
      rules: verdict.rules,
      matches: verdict.matches,
      hashes: verdict.hashes,
      attempt,
      ...(verdict.outcome === 'no_route' && write ? { write } : {}),
    })
  }

  /** A write passed: if earlier ones to that service were refused, the conductor learns it. */
  private wentOut(service: string, connection: string | undefined, item: string): void {
    for (const key of this.attempts.keys()) if (key.endsWith(`:${item}`)) this.attempts.delete(key)
    const content = this.troubled.delete(`${service}\n${item}`)
    const route = this.troubled.delete(service)
    if (!content && !route) return
    this.options.emit({ type: 'attribution', outcome: 'written', service, connection, item })
  }

  /** A command-line wrapper asks whether a push or a pull request may go out. */
  private check(params: unknown): GateVerdict {
    const request = CheckRequest.parse(params)
    const { settings } = this.options
    const verdict =
      request.channel === 'git'
        ? checkCommits(request.commits ?? [], settings, this.options.holdsSecret)
        : checkContent(request.payload, settings, this.options.holdsSecret)
    this.record(request.channel, request.service, undefined, request.item, verdict)
    if (verdict.ok) this.wentOut(request.service, undefined, request.item)
    return verdict
  }

  /**
   * Runs the secrets manager of a `cli` connection for the worker: only the one invocation its
   * configuration allows, only for a secret the worker's scope names, with the tool's own
   * credential set here and never in the worker.
   */
  private async runCli(params: unknown): Promise<{ code: number; stdout: string; stderr: string }> {
    const { name, argv } = CliRequest.parse(params)
    const refuse = (message: string) => {
      const detail = { tool: name, input: argv.join(' ').slice(0, 300) }
      this.options.emit({ type: 'error', code: 'permission_denied', message, detail })
      return { code: 126, stdout: '', stderr: `${name}: ${message}\n` }
    }
    const open = this.options.connections.find(
      ({ spec }) => spec.config.kind === 'cli' && spec.config.binary === name,
    )
    const config = open?.spec.config
    if (!open || config?.kind !== 'cli') return refuse('this worker has no such connection')
    const { get } = config
    const matches =
      argv.length === get.length && get.every((part, i) => part === '{name}' || part === argv[i])
    if (!matches) {
      return refuse(`only "${name} ${get.join(' ')}" is available to a worker`)
    }
    const secret = argv[get.indexOf('{name}')] as string
    if (!this.options.scopeSecrets().includes(secret)) {
      return refuse(`the secret ${secret} is not in the scope of this worker`)
    }
    const real = findProgram(name, this.options.path)
    if (!real) return refuse('that program is not installed on this node')
    const cwd = join(this.options.dir, 'tmp')
    const env = { PATH: this.options.path, HOME: cwd, TMPDIR: cwd, ...open.secrets }
    const running = run([real, ...argv], { cwd, env })
    const timer = setTimeout(() => void terminate(running, 'kill'), TIMEOUT_MS)
    let stdout = ''
    for await (const line of running.lines) if (stdout.length < MAX_TEXT) stdout += `${line}\n`
    const exit = await running.exit
    clearTimeout(timer)
    // The worker now holds this value: keep it out of everything the node reports.
    if (exit.code === 0 && stdout.trim()) this.options.learnSecret(stdout.trim())
    return { code: exit.code ?? 1, stdout, stderr: running.stderr() }
  }

  // --- command-line wrappers ----------------------------------------------------------------------

  /**
   * Writes the wrappers into the worker's own `bin` and returns that directory, to go first on
   * its PATH: `git` (a push passes the gate), `gh` when attribution is omitted, and the program
   * of each `cli` connection (its credential stays here).
   */
  installWrappers(socket: string): string | undefined {
    const { settings, path, self, dir } = this.options
    const bin = join(dir, 'bin')
    const wrap = (name: string, direct: boolean): boolean => {
      const real = findProgram(name, path)
      if (!real && direct) return false
      const call = [...self, 'cli-wrap', socket, name, real ?? ''].map(shellQuoted).join(' ')
      // Most git commands publish nothing: only one that may push takes the slower way through
      // the gate. An alias may push too, so any alias, or configuration given on the command
      // line or another repository, also goes the slow way.
      const git = shellQuoted(real ?? '')
      const fast =
        name === 'git'
          ? `case " $* " in *' push '*|*' send-pack '*|*' http-push '*|*' -c '*|*' -C '*|*--git-dir*|*--config-env*|*alias*) ;; *) ${git} config --get-regexp '^alias\\.' >/dev/null 2>&1 || exec ${git} "$@" ;; esac\n`
          : ''
      mkdirSync(bin, { recursive: true, mode: 0o700 })
      writeFileSync(
        join(bin, name),
        `#!/bin/sh\n# Written by the Fleetmind node agent: what this publishes passes its gate.\n${fast}exec ${call} "$@"\n`,
        { mode: 0o755 },
      )
      return true
    }
    let any = false
    any = wrap('git', true)
    if (settings.omitAi) any = wrap('gh', true) || any
    for (const { spec } of this.options.connections) {
      if (spec.config.kind === 'cli') any = wrap(spec.config.binary, false) || any
    }
    return any ? bin : undefined
  }

  close(): void {
    for (const client of this.clients.values()) client.close()
    this.clients.clear()
  }
}

function authHeaders(
  config: { header: string; scheme: string },
  token: string | undefined,
): Record<string, string> {
  return token ? { [config.header]: [config.scheme, token].filter(Boolean).join(' ') } : {}
}

function apiTool(spec: ConnectionSpec, readOnly: boolean): McpToolSpec {
  const methods = readOnly ? ['GET', 'HEAD'] : HTTP_METHODS
  const base = spec.config.kind === 'api' ? spec.config.baseUrl : ''
  return {
    name: `${spec.id}${SEPARATOR}request`,
    description: `[${spec.service}] Calls the ${spec.service} API as the operator. Paths are relative to ${base}.${readOnly ? ' Read only.' : ''}`,
    inputSchema: {
      type: 'object',
      properties: {
        method: { type: 'string', enum: methods },
        path: { type: 'string' },
        query: { type: 'object' },
        body: {},
      },
      required: ['path'],
    },
  }
}

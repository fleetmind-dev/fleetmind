import type { McpResult, McpToolSpec } from './mcp.js'

/** Something connection tools are served from: an MCP server, local or remote. */
export interface ToolClient {
  tools(): Promise<McpToolSpec[]>
  call(name: string, args: Record<string, unknown>): Promise<McpResult>
  close(): void
}

const TIMEOUT_MS = 30_000
export const MCP_PROTOCOL = '2025-06-18'
export const MCP_CLIENT = { name: 'fleetmind-node', version: '0.1.0' }
const MAX_TEXT = 256 * 1024

export interface RpcResponse {
  id?: unknown
  result?: unknown
  error?: { message?: string }
}

/** The text of a `tools/call` result, as the gateway hands it on. */
export function toResult(result: unknown): McpResult {
  const { content, isError } = (result ?? {}) as {
    content?: { type?: string; text?: string }[]
    isError?: boolean
  }
  const text = (content ?? [])
    .map((part) => part.text ?? '')
    .join('\n')
    .slice(0, MAX_TEXT)
  return { text, isError: isError === true }
}

/**
 * A remote MCP server (`mcp-http`) over the streamable HTTP transport: one POST per request,
 * answered as JSON or as a short event stream. The node holds the token and adds it here.
 */
export class HttpMcpClient implements ToolClient {
  private session?: string
  /** The protocol version the server agreed to, sent on every later request. */
  private version?: string
  private ready?: Promise<void>
  private nextId = 1

  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string>,
  ) {}

  private async post(body: Record<string, unknown>): Promise<RpcResponse | undefined> {
    const response = await fetch(this.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(this.session ? { 'mcp-session-id': this.session } : {}),
        // Required on every request after initialize by the 2025-06-18 transport.
        ...(this.version ? { 'mcp-protocol-version': this.version } : {}),
        ...this.headers,
      },
      body: JSON.stringify(body),
      // A redirect could carry the token to another host.
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    this.session = response.headers.get('mcp-session-id') ?? this.session
    if (response.status === 404 && this.session && body.method !== 'initialize') {
      throw new SessionExpired()
    }
    if (!response.ok) throw new Error(`the server answered HTTP ${response.status}`)
    if (body.id === undefined) return undefined
    const text = await readCapped(response, MAX_RESPONSE_BYTES)
    if (!(response.headers.get('content-type') ?? '').includes('text/event-stream')) {
      return JSON.parse(text) as RpcResponse
    }
    // An event stream: the answer is the event whose data carries this request's id.
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n')
      if (!data) continue
      try {
        const message = JSON.parse(data) as RpcResponse
        if (message.id === body.id) return message
      } catch {
        // not JSON: a comment or a ping
      }
    }
    throw new Error('the server sent no answer')
  }

  private async request(method: string, params: unknown, retry = true): Promise<unknown> {
    let response: RpcResponse | undefined
    const session = this.session
    try {
      response = await this.post({ jsonrpc: '2.0', id: this.nextId++, method, params })
    } catch (error) {
      if (!(error instanceof SessionExpired) || !retry) throw error
      // The server ended the session: start a new one and ask once more.
      if (this.session === session) {
        this.session = undefined
        this.version = undefined
        this.ready = undefined
      }
      await this.start()
      return this.request(method, params, false)
    }
    if (response?.error) throw new Error(response.error.message ?? 'the server refused')
    return response?.result
  }

  private start(): Promise<void> {
    this.ready ??= (async () => {
      const init = (await this.request(
        'initialize',
        { protocolVersion: MCP_PROTOCOL, capabilities: {}, clientInfo: MCP_CLIENT },
        false,
      )) as { protocolVersion?: unknown } | undefined
      this.version = typeof init?.protocolVersion === 'string' ? init.protocolVersion : MCP_PROTOCOL
      await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' })
    })().catch((error: unknown) => {
      // A failed start is tried again on the next call, not kept for the worker's lifetime.
      this.ready = undefined
      this.session = undefined
      this.version = undefined
      throw error
    })
    return this.ready
  }

  async tools(): Promise<McpToolSpec[]> {
    await this.start()
    return listAllTools((method, params) => this.request(method, params))
  }

  async call(name: string, args: Record<string, unknown>): Promise<McpResult> {
    await this.start()
    return toResult(await this.request('tools/call', { name, arguments: args }))
  }

  close(): void {}
}

/** HTTP 404 on a request that carried a session id: the server has forgotten the session. */
class SessionExpired extends Error {
  constructor() {
    super('the server ended the session')
  }
}

/** The largest answer read from a remote MCP server. */
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024
/** Bounds on `tools/list` paging, against a server that never stops. */
const MAX_TOOL_PAGES = 20
const MAX_TOOLS = 500

async function readCapped(response: Response, max: number): Promise<string> {
  if (!response.body) return ''
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength
    if (size > max) {
      await response.body.cancel().catch(() => undefined)
      throw new Error(`the server's answer is larger than ${max} bytes`)
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Every page of `tools/list`, following `nextCursor` within fixed bounds. */
export async function listAllTools(
  request: (method: string, params: unknown) => Promise<unknown>,
): Promise<McpToolSpec[]> {
  const tools: McpToolSpec[] = []
  let cursor: string | undefined
  for (let page = 0; page < MAX_TOOL_PAGES && tools.length < MAX_TOOLS; page++) {
    const listed = (await request('tools/list', cursor ? { cursor } : {})) as {
      tools?: McpToolSpec[]
      nextCursor?: unknown
    }
    tools.push(...(listed?.tools ?? []))
    if (typeof listed?.nextCursor !== 'string' || !listed.nextCursor) break
    cursor = listed.nextCursor
  }
  return tools.slice(0, MAX_TOOLS)
}

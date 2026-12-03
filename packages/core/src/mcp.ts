import { chmodSync, existsSync, lstatSync, mkdirSync, rmSync } from 'node:fs'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'

export interface McpToolSpec {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  annotations?: Record<string, unknown>
}

export interface McpResult {
  text: string
  isError?: boolean
}

export interface McpHandlers {
  /** The tools this caller may see. Asked on every `tools/list`. */
  tools(): McpToolSpec[] | Promise<McpToolSpec[]>
  call(name: string, args: Record<string, unknown>): Promise<McpResult>
  /** Other JSON-RPC methods served on the same socket, by name. */
  methods?: Record<string, (params: unknown) => Promise<unknown>>
}

/** The longest single message accepted on the socket, in characters. */
const MAX_MESSAGE_CHARS = 8 * 1024 * 1024

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

/**
 * Serves MCP over a Unix socket: newline-delimited JSON-RPC, the tool subset of the protocol.
 * An agent CLI reaches it through `runBridge`, which it starts as a stdio MCP server. Nothing
 * here listens on the network.
 */
export function serveMcp(socketPath: string, handlers: McpHandlers): Server {
  rmSync(socketPath, { force: true })
  const server = createServer((socket) => {
    socket.on('error', () => socket.destroy())
    const reply = (id: unknown, body: object) => {
      if (!socket.destroyed) socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...body })}\n`)
    }
    // Newline-delimited messages, each bounded: the peer is a worker, and one endless line
    // must not grow the node agent's memory without limit.
    let buffered = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      buffered += chunk
      for (let at = buffered.indexOf('\n'); at >= 0; at = buffered.indexOf('\n')) {
        const line = buffered.slice(0, at).replace(/\r$/, '')
        buffered = buffered.slice(at + 1)
        onLine(line)
      }
      if (buffered.length > MAX_MESSAGE_CHARS) {
        buffered = ''
        reply(null, { error: { code: -32600, message: 'message too large' } })
        socket.removeAllListeners('data')
        socket.end()
      }
    })
    const onLine = (line: string) => {
      let message: { id?: unknown; method?: string; params?: Record<string, unknown> }
      try {
        message = JSON.parse(line)
      } catch {
        return reply(null, { error: { code: -32700, message: 'parse error' } })
      }
      // Notifications carry no id and expect no answer.
      if (message.id === undefined || typeof message.method !== 'string') return
      const { id, method, params = {} } = message
      void (async () => {
        if (method === 'initialize') {
          const asked = String(params.protocolVersion)
          return reply(id, {
            result: {
              protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
              capabilities: { tools: {} },
              serverInfo: { name: 'fleetmind', version: '0.1.0' },
            },
          })
        }
        if (method === 'ping') return reply(id, { result: {} })
        if (method === 'tools/list') return reply(id, { result: { tools: await handlers.tools() } })
        if (method === 'tools/call') {
          const args = (params.arguments ?? {}) as Record<string, unknown>
          const result = await handlers.call(String(params.name), args)
          return reply(id, {
            result: {
              content: [{ type: 'text', text: result.text }],
              isError: result.isError === true,
            },
          })
        }
        const extra = handlers.methods?.[method]
        if (extra) return reply(id, { result: await extra(params) })
        reply(id, { error: { code: -32601, message: `method not found: ${method}` } })
      })().catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        // A failing tool is a tool result the agent can read, not a broken connection.
        if (method === 'tools/call') {
          reply(id, { result: { content: [{ type: 'text', text: message }], isError: true } })
        } else {
          reply(id, { error: { code: -32603, message } })
        }
      })
    }
  })
  server.listen(socketPath)
  server.on('listening', () => chmodSync(socketPath, 0o600))
  return server
}

/**
 * The stdio side of the bridge: relays standard input and output to the Unix socket. It holds
 * no credential and adds nothing; whoever serves the socket decides what the caller may do.
 */
export function runBridge(socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket: Socket = connect(socketPath)
    socket.once('error', reject)
    socket.once('connect', () => {
      process.stdin.pipe(socket)
      socket.pipe(process.stdout)
    })
    socket.once('close', () => resolve())
    process.stdin.once('end', () => socket.end())
  })
}

/**
 * A private directory for sockets with a short path: Unix socket paths are limited to about
 * 100 bytes, less than many state directories. Mode 0700, owned by this user, or it throws.
 */
export function socketDir(): string {
  const uid = process.getuid?.() ?? 0
  const dir = join('/tmp', `fleetmind-${uid}`)
  if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 })
  const stat = lstatSync(dir)
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
    throw new Error(`${dir} is not a private directory of this user`)
  }
  return dir
}

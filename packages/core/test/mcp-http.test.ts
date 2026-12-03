import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { HttpMcpClient } from '../src/index.js'

const servers: Server[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})

interface Seen {
  method: string
  session?: string
  version?: string
}

/** A remote MCP server that can forget its sessions and fail its first starts. */
async function remote(options: { failStarts?: number } = {}) {
  const seen: Seen[] = []
  let failStarts = options.failStarts ?? 0
  let sessions = 0
  const live = new Set<string>()
  const read = (req: IncomingMessage) =>
    new Promise<string>((resolve) => {
      let body = ''
      req.on('data', (chunk) => {
        body += chunk
      })
      req.on('end', () => resolve(body))
    })
  const server = createServer(async (req, res) => {
    const message = JSON.parse(await read(req))
    const session = req.headers['mcp-session-id'] as string | undefined
    seen.push({
      method: message.method,
      session,
      version: req.headers['mcp-protocol-version'] as string | undefined,
    })
    if (message.method === 'initialize') {
      if (failStarts-- > 0) {
        res.writeHead(503).end()
        return
      }
      const id = `session-${++sessions}`
      live.add(id)
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': id })
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result: { protocolVersion: '2025-03-26' },
        }),
      )
      return
    }
    if (!session || !live.has(session)) {
      res.writeHead(404).end()
      return
    }
    if (message.id === undefined) {
      res.writeHead(202).end()
      return
    }
    const result =
      message.method === 'tools/list'
        ? { tools: [{ name: 'echo', description: '', inputSchema: {} }] }
        : { content: [{ type: 'text', text: `echo ${message.params.arguments.text}` }] }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
  return { url, seen, forget: () => live.clear() }
}

describe('a remote MCP server over HTTP', () => {
  it('sends the agreed protocol version and starts a new session when the server ends one', async () => {
    const server = await remote()
    const client = new HttpMcpClient(server.url, {})
    expect(await client.call('echo', { text: 'one' })).toEqual({ text: 'echo one', isError: false })
    // Every request after initialize names the version the server agreed to.
    const later = server.seen.filter((item) => item.method !== 'initialize')
    expect(later.length).toBeGreaterThan(0)
    expect(later.every((item) => item.version === '2025-03-26')).toBe(true)
    expect(server.seen[0]?.version).toBeUndefined()

    server.forget()
    expect(await client.call('echo', { text: 'two' })).toEqual({ text: 'echo two', isError: false })
    expect(server.seen.at(-1)).toMatchObject({ method: 'tools/call', session: 'session-2' })
    expect(server.seen.filter((item) => item.method === 'initialize')).toHaveLength(2)
  })

  it('tries the start again on the next call after it failed', async () => {
    const server = await remote({ failStarts: 1 })
    const client = new HttpMcpClient(server.url, {})
    await expect(client.tools()).rejects.toThrow('HTTP 503')
    expect((await client.tools()).map((tool) => tool.name)).toEqual(['echo'])
  })
})

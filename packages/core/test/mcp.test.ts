import { mkdtempSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { afterEach, describe, expect, it } from 'vitest'
import { serveMcp, socketDir } from '../src/index.js'

const servers: { close(): void }[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})

async function client(socketPath: string) {
  const socket = connect(socketPath)
  await new Promise((resolve) => socket.once('connect', resolve))
  const replies: Record<string, unknown>[] = []
  createInterface({ input: socket }).on('line', (line) => replies.push(JSON.parse(line)))
  let id = 0
  return {
    socket,
    replies,
    async request(method: string, params?: unknown) {
      const mine = ++id
      socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: mine, method, params })}\n`)
      for (;;) {
        const reply = replies.find((item) => item.id === mine)
        if (reply) return reply
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
    },
  }
}

describe('MCP over a Unix socket', () => {
  it('speaks the tool subset of the protocol', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'fm-mcp-')), 'm.sock')
    const tools = [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object' } }]
    const server = serveMcp(path, {
      tools: () => tools,
      call: async (name, args) => {
        if (name === 'boom') throw new Error('tool exploded')
        return { text: `${name}:${JSON.stringify(args)}` }
      },
    })
    servers.push(server)
    await new Promise((resolve) => server.once('listening', resolve))
    const c = await client(path)

    const init = await c.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} })
    expect(init.result).toMatchObject({
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
    })
    // A version this server does not know gets the newest one it does.
    const other = await c.request('initialize', { protocolVersion: '1999-01-01' })
    expect((other.result as { protocolVersion: string }).protocolVersion).toBe('2025-11-25')

    // A notification gets no answer.
    c.socket.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
    expect((await c.request('ping')).result).toEqual({})
    expect((await c.request('tools/list')).result).toEqual({ tools })
    expect((await c.request('tools/call', { name: 'echo', arguments: { a: 1 } })).result).toEqual({
      content: [{ type: 'text', text: 'echo:{"a":1}' }],
      isError: false,
    })
    // A failing tool is a result the agent can read, not a protocol error.
    expect((await c.request('tools/call', { name: 'boom' })).result).toEqual({
      content: [{ type: 'text', text: 'tool exploded' }],
      isError: true,
    })
    expect((await c.request('resources/list')).error).toMatchObject({ code: -32601 })
    c.socket.write('not json\n')
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(c.replies.at(-1)).toMatchObject({ error: { code: -32700 } })
    expect(c.replies.filter((reply) => reply.id === undefined)).toEqual([])
    c.socket.destroy()
  })

  it('keeps sockets in a short private directory', () => {
    const dir = socketDir()
    expect(dir.length).toBeLessThan(40)
    expect(socketDir()).toBe(dir)
  })
})

describe('MCP socket limits', () => {
  it('closes a connection that sends one endless message', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'fm-mcp-')), 'm.sock')
    const server = serveMcp(path, { tools: () => [], call: async () => ({ text: '' }) })
    servers.push(server)
    await new Promise((resolve) => server.once('listening', resolve))
    const c = await client(path)
    const closed = new Promise((resolve) => c.socket.once('close', resolve))
    const chunk = 'x'.repeat(1024 * 1024)
    for (let i = 0; i < 9 && !c.socket.destroyed; i++) c.socket.write(chunk)
    await closed
    expect(c.replies.at(-1)).toMatchObject({ error: { code: -32600 } })
  })
})

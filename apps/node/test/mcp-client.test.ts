import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { StdioMcpClient } from '../src/mcp-client.js'

/** A stdio MCP server that echoes, and exits when asked to `die`. */
const SERVER = `
const rl = require('node:readline').createInterface({ input: process.stdin })
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.id === undefined) return
  if (m.method === 'initialize') return send(m.id, { protocolVersion: '2025-06-18' })
  if (m.method === 'tools/list') return send(m.id, { tools: [] })
  if (m.params.arguments.text === 'die') process.exit(1)
  send(m.id, { content: [{ type: 'text', text: 'echo ' + m.params.arguments.text + ' ' + process.pid }] })
})
`

describe('a stdio MCP server the node starts', () => {
  it('is started again on the next call after it exits', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fm-stdio-'))
    writeFileSync(join(dir, 'server.cjs'), SERVER)
    const client = new StdioMcpClient([process.execPath, join(dir, 'server.cjs')], {
      cwd: dir,
      env: {},
    })
    try {
      const first = await client.call('echo', { text: 'one' })
      await expect(client.call('echo', { text: 'die' })).rejects.toThrow('the server exited')
      const second = await client.call('echo', { text: 'two' })
      expect(second.text).toMatch(/^echo two \d+$/)
      // A new process answered.
      expect(second.text.split(' ')[2]).not.toBe(first.text.split(' ')[2])
    } finally {
      client.close()
    }
  }, 10_000)
})

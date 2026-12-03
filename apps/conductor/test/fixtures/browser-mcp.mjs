#!/usr/bin/env node
// A stand-in for the browser MCP server (PLAN 5.29) in tests: one tool that says whether the
// extension token reached it, without printing the token.
//   tabs {}   "token ok" when PLAYWRIGHT_MCP_EXTENSION_TOKEN is the test token, then HOME and DISPLAY
import { createInterface } from 'node:readline'

const tools = [
  {
    name: 'tabs',
    description: 'Lists the open tabs.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
]

createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  const reply = (result) =>
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`)
  if (message.method === 'initialize') {
    reply({
      protocolVersion: message.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'browser', version: '0' },
    })
  } else if (message.method === 'tools/list') {
    reply({ tools })
  } else if (message.method === 'tools/call') {
    const ok = process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN === 'test-browser-token'
    const where = `home ${process.env.HOME}, display ${process.env.DISPLAY}`
    reply({ content: [{ type: 'text', text: `${ok ? 'token ok' : 'no token'}, ${where}` }] })
  } else {
    reply({})
  }
})

#!/usr/bin/env node
// A minimal MCP server over stdio for tests: one read tool and one write tool.
//   echo { text }        returns the text (read only)
//   post { text }        appends the text to $ECHO_MCP_LOG, as the identity in $ECHO_MCP_AS
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const tools = [
  {
    name: 'echo',
    description: 'Returns the text it was given.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'post',
    description: 'Publishes a text.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
]

function call(name, args) {
  if (name === 'echo') return { content: [{ type: 'text', text: String(args.text) }] }
  if (name === 'post') {
    const author = process.env.ECHO_MCP_AS ?? 'unknown'
    if (process.env.ECHO_MCP_LOG) {
      appendFileSync(process.env.ECHO_MCP_LOG, `${JSON.stringify({ author, text: args.text })}\n`)
    }
    return { content: [{ type: 'text', text: `posted as ${author}` }] }
  }
  return { content: [{ type: 'text', text: `unknown tool ${name}` }], isError: true }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  const reply = (result) =>
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`)
  if (message.method === 'initialize') {
    reply({
      protocolVersion: message.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'echo', version: '0' },
    })
  } else if (message.method === 'tools/list') {
    reply({ tools })
  } else if (message.method === 'tools/call') {
    reply(call(message.params.name, message.params.arguments ?? {}))
  } else {
    reply({})
  }
})

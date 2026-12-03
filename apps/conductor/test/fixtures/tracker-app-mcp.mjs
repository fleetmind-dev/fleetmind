#!/usr/bin/env node
// An "app connector" for the tracker of tracker-mock.ts, as an MCP server over stdio. It posts
// with the app's token ($TRACKER_APP_TOKEN) to $TRACKER_URL, so what it writes is the app's:
// a bot as author and a "via" label.
//   read_issue { number }            read only
//   add_comment { number, body }     writes
import { createInterface } from 'node:readline'

const base = process.env.TRACKER_URL
const headers = {
  authorization: `Bearer ${process.env.TRACKER_APP_TOKEN}`,
  'content-type': 'application/json',
}
const number = { type: 'integer' }
const tools = [
  {
    name: 'read_issue',
    description: 'Reads an issue and its comments.',
    inputSchema: { type: 'object', properties: { number }, required: ['number'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'add_comment',
    description: 'Comments on an issue.',
    inputSchema: {
      type: 'object',
      properties: { number, body: { type: 'string' } },
      required: ['number', 'body'],
    },
  },
]

async function call(name, args) {
  const url = `${base}/api/issues/${args.number}${name === 'add_comment' ? '/comments' : ''}`
  const response =
    name === 'add_comment'
      ? await fetch(url, { method: 'POST', headers, body: JSON.stringify({ body: args.body }) })
      : await fetch(url, { headers })
  const text = await response.text()
  return { content: [{ type: 'text', text }], isError: !response.ok }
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
      serverInfo: { name: 'tracker-app', version: '0' },
    })
  } else if (message.method === 'tools/list') {
    reply({ tools })
  } else if (message.method === 'tools/call') {
    call(message.params.name, message.params.arguments ?? {}).then(reply, (error) =>
      reply({ content: [{ type: 'text', text: String(error.message) }], isError: true }),
    )
  } else {
    reply({})
  }
})

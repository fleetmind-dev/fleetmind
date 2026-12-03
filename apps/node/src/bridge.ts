import { rmSync } from 'node:fs'
import type { Server } from 'node:net'
import { join } from 'node:path'
import { type McpResult, type McpToolSpec, randomToken, serveMcp, socketDir } from '@fleetmind/core'
import type { NodeAgent } from './agent.js'

const CALL_TIMEOUT_MS = 30_000

/** What the node serves itself for a worker, next to the conductor's tools (its connections). */
export interface LocalTools {
  tools(): Promise<McpToolSpec[]>
  /** Undefined when the tool is not a local one: the call then goes to the conductor. */
  call(name: string, args: Record<string, unknown>): Promise<McpResult> | undefined
  methods?: Record<string, (params: unknown) => Promise<unknown>>
}

interface Endpoint {
  server: Server
  socket: string
  token: string
  tools: McpToolSpec[]
}

/** How an agent CLI starts the bridge: `<command...> mcp-bridge <socket>`. */
export interface BridgeSpec {
  name: string
  command: string
  args: string[]
}

/**
 * The MCP bridge of PLAN 5.13: a Unix socket per worker, served by the node agent. The agent
 * CLI talks to it through a stdio relay it starts itself. Calls go to the conductor over the
 * node's session with the per-worker token, which never leaves the node agent: the worker
 * holds no conductor credential, only a path it can connect to.
 */
export class Bridge {
  private readonly endpoints = new Map<string, Endpoint>()
  private readonly waiting = new Map<string, (result: McpResult) => void>()

  constructor(
    private readonly agent: NodeAgent,
    /** The program that relays stdio to the socket: this bundle, run with `mcp-bridge`. */
    private readonly command: string[],
  ) {
    agent.onFrame('reply', (frame) => {
      const text = frame.ok ? String(frame.result ?? '') : (frame.error ?? 'refused')
      this.waiting.get(frame.id)?.({ text, isError: !frame.ok })
    })
  }

  socketOf(workerId: string): string | undefined {
    return this.endpoints.get(workerId)?.socket
  }

  /** The path of a worker's socket, known before it is opened (wrappers are written first). */
  socketPath(workerId: string): string {
    return join(socketDir(), `${workerId}.sock`)
  }

  open(workerId: string, token: string, tools: McpToolSpec[], local?: LocalTools): BridgeSpec {
    const socket = this.socketPath(workerId)
    const server = serveMcp(socket, {
      tools: async () => [...tools, ...((await local?.tools()) ?? [])],
      call: (name, args) => local?.call(name, args) ?? this.forward(workerId, token, name, args),
      methods: local?.methods,
    })
    this.endpoints.set(workerId, { server, socket, token, tools })
    const [command, ...args] = this.command
    return { name: 'fleetmind', command: command as string, args: [...args, 'mcp-bridge', socket] }
  }

  close(workerId: string): void {
    const endpoint = this.endpoints.get(workerId)
    if (!endpoint) return
    endpoint.server.close()
    rmSync(endpoint.socket, { force: true })
    this.endpoints.delete(workerId)
  }

  private forward(
    workerId: string,
    token: string,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<McpResult> {
    const id = randomToken(9)
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id)
        resolve({ text: 'the conductor did not answer in time', isError: true })
      }, CALL_TIMEOUT_MS)
      this.waiting.set(id, (result) => {
        clearTimeout(timer)
        this.waiting.delete(id)
        resolve(result)
      })
      if (!this.agent.send({ t: 'mcp.call', id, workerId, token, tool, args })) {
        this.waiting.get(id)?.({ text: 'the conductor is not reachable right now', isError: true })
      }
    })
  }
}

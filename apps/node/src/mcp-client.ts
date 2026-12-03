import { type Running, run, terminate } from '@fleetmind/adapter-sdk'
import {
  MCP_CLIENT as CLIENT,
  listAllTools,
  type McpResult,
  type McpToolSpec,
  MCP_PROTOCOL as PROTOCOL,
  type RpcResponse,
  type ToolClient,
  toResult,
} from '@fleetmind/core'

export { HttpMcpClient, type ToolClient } from '@fleetmind/core'

const TIMEOUT_MS = 30_000

/**
 * An MCP server the node starts for one worker (`mcp-stdio`): newline-delimited JSON-RPC over
 * its standard input and output. It runs with the environment it is given and nothing else,
 * outside the worker: its credentials never enter the worker's process.
 */
export class StdioMcpClient implements ToolClient {
  private running?: Running
  private ready?: Promise<void>
  private nextId = 1
  private pending = new Map<number, (response: RpcResponse) => void>()

  constructor(
    private readonly command: string[],
    private readonly options: { cwd: string; env: Record<string, string> },
  ) {}

  private start(): Promise<void> {
    if (this.ready) return this.ready
    const running = run(this.command, { ...this.options, keepInput: true })
    this.running = running
    // Each run of the server has its own waiting calls: a dead one never settles a new one's.
    const pending = new Map<number, (response: RpcResponse) => void>()
    this.pending = pending
    void (async () => {
      for await (const line of running.lines) {
        let message: RpcResponse
        try {
          message = JSON.parse(line) as RpcResponse
        } catch {
          continue
        }
        if (typeof message.id === 'number') pending.get(message.id)?.(message)
      }
    })()
      .catch(() => {})
      .finally(() => {
        // The server is gone: whoever still waits gets an error instead of hanging, and the
        // next call starts it again instead of writing to a dead process.
        if (this.running === running) this.reset()
        for (const settle of pending.values()) settle({ error: { message: 'the server exited' } })
      })
    const ready = (async () => {
      await this.request('initialize', {
        protocolVersion: PROTOCOL,
        capabilities: {},
        clientInfo: CLIENT,
      })
      running.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
    })().catch((error: unknown) => {
      // A server that fails to start is stopped and tried again on the next call.
      if (this.running === running) {
        void terminate(running, 'kill')
        this.reset()
      }
      throw error
    })
    this.ready = ready
    return ready
  }

  private request(method: string, params: unknown): Promise<unknown> {
    const running = this.running
    if (!running) return Promise.reject(new Error('the server is not running'))
    const id = this.nextId++
    const pending = this.pending
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`the server did not answer ${method} in time`))
      }, TIMEOUT_MS)
      timer.unref()
      pending.set(id, (response) => {
        clearTimeout(timer)
        pending.delete(id)
        if (response.error) reject(new Error(response.error.message ?? 'the server refused'))
        else resolve(response.result)
      })
      running.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  async tools(): Promise<McpToolSpec[]> {
    await this.start()
    return listAllTools((method, params) => this.request(method, params))
  }

  async call(name: string, args: Record<string, unknown>): Promise<McpResult> {
    await this.start()
    return toResult(await this.request('tools/call', { name, arguments: args }))
  }

  private reset(): void {
    this.running = undefined
    this.ready = undefined
  }

  close(): void {
    if (this.running) void terminate(this.running, 'kill')
    this.reset()
  }
}

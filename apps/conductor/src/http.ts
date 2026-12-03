import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Logger } from '@fleetmind/core'

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export type Handler = (req: IncomingMessage, res: ServerResponse, url: URL) => void | Promise<void>

/** Routes are keyed by "METHOD /path". Anything else is a 404. */
export function createHttpServer(routes: Record<string, Handler>, log: Logger): Server {
  return createServer((req, res) => {
    // URL.parse, not new URL: a target that does not parse (`//[`) must not end the server.
    const url = URL.parse(req.url ?? '/', 'http://conductor')
    if (!url) return sendJson(res, 400, { error: 'bad request target' })
    const handler = routes[`${req.method} ${url.pathname}`]
    if (!handler) return sendJson(res, 404, { error: 'not found' })
    Promise.resolve()
      .then(() => handler(req, res, url))
      .catch((error: unknown) => {
        if (error instanceof HttpError) return sendJson(res, error.status, { error: error.message })
        log.error('http handler failed', { path: url.pathname, err: error })
        sendJson(res, 500, { error: 'internal error' })
      })
  })
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

export async function readBody(req: IncomingMessage, limit = 16 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > limit) throw new HttpError(413, 'request body too large')
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks)
}

export async function readJson(req: IncomingMessage, limit?: number): Promise<unknown> {
  try {
    return JSON.parse((await readBody(req, limit)).toString('utf8'))
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw new HttpError(400, 'request body is not JSON')
  }
}

/** Splits "host:port" (IPv6 hosts in brackets). */
export function parseListen(address: string): { host: string; port: number } {
  const index = address.lastIndexOf(':')
  return {
    host: address.slice(0, index).replace(/^\[|\]$/g, ''),
    port: Number(address.slice(index + 1)),
  }
}

export function listen(server: Server, address: string): Promise<{ host: string; port: number }> {
  const { host, port } = parseListen(address)
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      const bound = server.address()
      resolve({ host, port: typeof bound === 'object' && bound ? bound.port : port })
    })
  })
}

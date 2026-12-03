import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface TrackerComment {
  issue: number
  /** Who the tracker shows as the author: decided by the token, as a real service does. */
  author: string
  /** The label a comment made through an app carries next to the author. */
  via: string | null
  body: string
}

/**
 * A fake external issue tracker for the attribution tests (PLAN 5.17, acceptance 20). Like a
 * real one, it decides who wrote a comment from the credential that posted it: the operator's
 * own token makes it the operator's comment; an app's token makes it a bot's comment with a
 * "via" label that no wording of the text can remove.
 */
export class TrackerMock {
  readonly comments: TrackerComment[] = []
  /** Every request, for assertions on what reached the service. */
  readonly requests: { method: string; path: string; authorized: boolean }[] = []
  url = ''
  private readonly server = createServer((req, res) => {
    void this.serve(req).then(({ status, body }) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    })
  })

  private constructor(
    private readonly tokens: Record<string, { author: string; via: string | null }>,
  ) {}

  static async start(tokens: { operator: string; app: string }): Promise<TrackerMock> {
    const mock = new TrackerMock({
      [tokens.operator]: { author: 'operator', via: null },
      [tokens.app]: { author: 'example-app[bot]', via: 'Example App' },
    })
    await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve))
    mock.url = `http://127.0.0.1:${(mock.server.address() as AddressInfo).port}`
    return mock
  }

  async close(): Promise<void> {
    this.server.closeAllConnections()
    await new Promise((resolve) => this.server.close(resolve))
  }

  private async serve(req: IncomingMessage): Promise<{ status: number; body: unknown }> {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? ''
    const who = this.tokens[token]
    const path = req.url ?? ''
    this.requests.push({ method: req.method ?? '', path, authorized: who !== undefined })
    if (!who) return { status: 401, body: { message: 'Bad credentials' } }
    const issue = Number(/^\/api\/issues\/(\d+)/.exec(path)?.[1])
    if (!issue) return { status: 404, body: { message: 'Not Found' } }
    if (req.method === 'GET') {
      const comments = this.comments.filter((comment) => comment.issue === issue)
      return { status: 200, body: { number: issue, title: `Issue ${issue}`, comments } }
    }
    if (req.method === 'POST' && path.endsWith('/comments')) {
      const { body } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { body: string }
      const comment = { issue, author: who.author, via: who.via, body: String(body) }
      this.comments.push(comment)
      return { status: 201, body: comment }
    }
    return { status: 405, body: { message: 'Method Not Allowed' } }
  }
}

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { fileURLToPath } from 'node:url'
import { type Handler, HttpError } from './http.js'

/**
 * Where a conductor finds what it hands to new nodes. Both paths are relative to this file, so
 * they hold for the sources (`apps/conductor/src`) and the bundle (`apps/conductor/dist`) alike:
 * a packaged conductor keeps the repository layout for these two files (see the Dockerfile).
 */
export const NODE_AGENT_BUNDLE = fileURLToPath(
  new URL('../../node/dist/fleetmind-node.mjs', import.meta.url),
)
export const INSTALL_SCRIPT = fileURLToPath(
  new URL('../../../scripts/install-node.sh', import.meta.url),
)

/** A value inside single quotes in a shell script. */
const shellQuoted = (value: string): string => value.replaceAll("'", "'\\''")

interface Files {
  bundle: Buffer
  sha256: string
  script: string
}

/**
 * `GET /install.sh` and `GET /node-agent.mjs` (PLAN 7). No authentication: the script is public
 * in the repository and the one-time enrolment code is the secret. The script is served with
 * this conductor's URL and the bundle's checksum filled in.
 */
export function installRoutes(
  url: () => string,
  paths = { bundle: NODE_AGENT_BUNDLE, script: INSTALL_SCRIPT },
): Record<string, Handler> {
  let files: Files | undefined
  // Read once: an upgrade replaces the files and restarts the conductor.
  const load = (): Files => {
    if (files) return files
    let bundle: Buffer
    let template: string
    try {
      bundle = readFileSync(paths.bundle)
      template = readFileSync(paths.script, 'utf8')
    } catch {
      throw new HttpError(503, 'the node agent is not built on this conductor (pnpm build)')
    }
    const sha256 = createHash('sha256').update(bundle).digest('hex')
    const script = template
      .replaceAll('__FLEETMIND_CONDUCTOR_URL__', () => shellQuoted(url().replace(/\/+$/, '')))
      .replaceAll('__FLEETMIND_AGENT_SHA256__', () => sha256)
    files = { bundle, sha256, script }
    return files
  }
  const send = (res: ServerResponse, type: string, body: string | Buffer) => {
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' })
    res.end(body)
  }
  return {
    'GET /install.sh': (_req, res) => send(res, 'text/plain; charset=utf-8', load().script),
    'GET /node-agent.mjs': (_req, res) => send(res, 'text/javascript', load().bundle),
  }
}

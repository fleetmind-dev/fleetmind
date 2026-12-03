import { chmodSync, rmSync } from 'node:fs'
import { connect, createServer, type Server } from 'node:net'
import { createInterface } from 'node:readline'
import { socketAnswers } from '@fleetmind/core'

/** Unix socket paths are short on every platform; fail early with a message that says so. */
const MAX_SOCKET_PATH = 100

/**
 * Refuses to start beside a conductor that already answers on this socket: two conductors on
 * one data directory would run two masters on one store.
 */
export async function refuseLiveAdmin(socketPath: string): Promise<void> {
  if (await socketAnswers(socketPath)) {
    throw new Error(`another conductor is already running on this data directory (${socketPath})`)
  }
}

/**
 * The admin socket: how the `fleetmind` CLI on the conductor host reaches the running
 * conductor. It is a Unix socket in the data directory, mode 0600, so whoever can use it
 * already owns the install. One JSON line in, one JSON line out.
 */
export function serveAdmin(socketPath: string, run: (line: string) => Promise<string>): Server {
  if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH) {
    throw new Error(`the data directory path is too long for the admin socket: ${socketPath}`)
  }
  rmSync(socketPath, { force: true })
  const server = createServer((socket) => {
    socket.on('error', () => socket.destroy())
    const lines = createInterface({ input: socket })
    lines.on('error', () => socket.destroy())
    lines.once('line', (line) => {
      let argv: unknown
      try {
        argv = (JSON.parse(line) as { argv?: unknown }).argv
      } catch {}
      // A throw in this handler would stop the conductor, so anything but a list of words is refused here.
      if (!Array.isArray(argv) || !argv.every((arg) => typeof arg === 'string')) {
        return socket.end(`${JSON.stringify({ text: 'malformed request' })}\n`)
      }
      // Each argument stays one word, whatever it contains: quoted the way `words` unquotes, so
      // a newline in a task stays a newline (JSON quoting would turn it into an `n`).
      const command = argv.map((arg) =>
        /^[\w./:@,=+-]+$/.test(arg) ? arg : `"${arg.replace(/[\\"]/g, '\\$&')}"`,
      )
      run(command.join(' '))
        .catch(
          (error: unknown) => `Error: ${error instanceof Error ? error.message : String(error)}`,
        )
        .then((text) => socket.end(`${JSON.stringify({ text })}\n`))
    })
  })
  server.listen(socketPath)
  server.on('listening', () => chmodSync(socketPath, 0o600))
  return server
}

/** Sends one command to the running conductor and returns its answer. */
export function callAdmin(socketPath: string, argv: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath)
    socket.once('error', (error: NodeJS.ErrnoException) => {
      const down = error.code === 'ENOENT' || error.code === 'ECONNREFUSED'
      reject(
        new Error(
          down ? 'the conductor is not running (start it with: fleetmind serve)' : error.message,
        ),
      )
    })
    // After an answer this is a no-op; without one (the conductor stopped) the CLI must not hang.
    socket.once('close', () =>
      reject(new Error('the conductor closed the connection without an answer')),
    )
    socket.once('connect', () => {
      socket.write(`${JSON.stringify({ argv })}\n`)
      const lines = createInterface({ input: socket })
      lines.on('error', reject)
      lines.once('line', (line) => {
        resolve((JSON.parse(line) as { text: string }).text)
        socket.destroy()
      })
    })
  })
}

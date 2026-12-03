import { type ChildProcess, execFile, spawn } from 'node:child_process'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { sha256Hex } from '@fleetmind/core'
import { type NodeAgent, Refusal } from './agent.js'

const run = promisify(execFile)

export interface MoveOptions {
  /** The conductor's program on this machine. Defaults to `fleetmind` on the PATH. */
  conductorCommand?: string[]
  /** Where the conductor's data goes. Defaults to `conductor/` in the node's directory. */
  conductorDir?: string
  /** Starts the received conductor. Defaults to a background `fleetmind serve`. */
  startConductor?: (configPath: string) => Promise<void> | void
  /** How long a started conductor has to answer on its health check. */
  startWaitMs?: number
}

/** Waits until the conductor started at `listen` answers `/healthz`; stops it and refuses if not. */
async function serving(
  child: ChildProcess,
  listen: string,
  logFile: string,
  waitMs = 30_000,
): Promise<void> {
  const at = listen.lastIndexOf(':')
  const host = listen.slice(0, at)
  // A wildcard bind is reached through the loopback.
  const reach = ['', '0.0.0.0', '::', '[::]'].includes(host) ? '127.0.0.1' : host
  const url = `http://${reach}:${listen.slice(at + 1)}/healthz`
  const deadline = Date.now() + waitMs
  while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
    try {
      if ((await fetch(url, { signal: AbortSignal.timeout(1000) })).ok) return
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  child.kill()
  const last = existsSync(logFile)
    ? readFileSync(logFile, 'utf8').trim().split('\n').at(-1)
    : undefined
  throw new Refusal(
    'start_failed',
    `the conductor did not come up at ${listen}${last ? `: ${last.slice(0, 300)}` : ''}`,
  )
}

/**
 * The receiving end of moving the master to this machine (PLAN 5.19): it checks that a
 * conductor can run here, collects the sealed snapshot, has the conductor program unpack and
 * verify it with a new key, and starts it when the old conductor says so.
 */
export function handleMoves(agent: NodeAgent, options: MoveOptions = {}): void {
  const command = options.conductorCommand ?? ['fleetmind']
  const target = options.conductorDir ?? join(agent.state.dir, 'conductor')
  const incoming = (moveId: string) => join(agent.state.dir, 'incoming', moveId)
  /** Moves rolled back while this node was still unpacking them. */
  const discarded = new Set<string>()
  const dropReceived = (moveId: string) => {
    // Only a conductor this move put here, and only before it started taking over.
    const marker = join(target, 'received.json')
    if (!existsSync(marker)) return
    if (JSON.parse(readFileSync(marker, 'utf8')).moveId === moveId) {
      rmSync(target, { recursive: true, force: true })
    }
  }
  const exec = async (args: string[]) => {
    const [file, ...rest] = command as [string, ...string[]]
    const { stdout } = await run(file, [...rest, ...args], {
      maxBuffer: 1024 * 1024,
      timeout: 120_000,
    })
    return JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') as Record<string, unknown>
  }

  agent.handle('conductor.check', async () => {
    let version: unknown
    try {
      ;({ version } = await exec(['transfer-check']))
    } catch {
      throw new Refusal('no_conductor', 'the conductor program is not installed on this machine')
    }
    if (existsSync(join(target, 'fleetmind.sqlite'))) {
      throw new Refusal('conductor_exists', 'a conductor already keeps its data on this machine')
    }
    const disk = statfsSync(agent.state.dir)
    return { version, freeMB: Math.floor((disk.bavail * disk.bsize) / 1024 / 1024) }
  })

  agent.handle('conductor.chunk', ({ moveId, index, total, data }) => {
    if (index >= total) throw new Refusal('bad_chunk', 'chunk index out of range')
    const dir = incoming(moveId)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    // Sealed to this node and bound to its place in this move: nothing else opens it.
    writeFileSync(join(dir, String(index)), agent.state.open(data, `${moveId}:${index}`), {
      mode: 0o600,
    })
  })

  agent.handle('conductor.receive', async ({ moveId, total, sha256, url, listen }) => {
    const dir = incoming(moveId)
    try {
      const parts: Buffer[] = []
      for (let index = 0; index < total; index++) {
        const path = join(dir, String(index))
        if (!existsSync(path)) throw new Refusal('missing_chunk', `chunk ${index} did not arrive`)
        parts.push(readFileSync(path))
      }
      const bundle = Buffer.concat(parts)
      if (sha256Hex(bundle) !== sha256) {
        throw new Refusal('hash_mismatch', 'the snapshot does not match its hash')
      }
      const path = join(dir, 'bundle')
      writeFileSync(path, bundle, { mode: 0o600 })
      const args = [
        'transfer-receive',
        '--bundle',
        path,
        '--dir',
        target,
        '--url',
        url,
        '--move',
        moveId,
      ]
      const answer = await exec(listen ? [...args, '--listen', listen] : args)
      // The old conductor gave up waiting and rolled back while this ran: keep nothing.
      if (discarded.has(moveId)) {
        dropReceived(moveId)
        throw new Refusal('discarded', `move ${moveId} was rolled back`)
      }
      return answer
    } catch (error) {
      if (error instanceof Refusal) throw error
      const message = (error as { stderr?: string }).stderr?.trim() || (error as Error).message
      throw new Refusal('verify_failed', message.split('\n').at(-1) ?? message)
    } finally {
      // The chunks and the bundle hold the vault key: they do not outlive this step.
      rmSync(dir, { recursive: true, force: true })
    }
  })

  agent.handle('conductor.start', async ({ moveId }) => {
    const config = join(target, 'config.yaml')
    if (!existsSync(config)) throw new Refusal('not_received', `move ${moveId} has no conductor`)
    if (options.startConductor) {
      await options.startConductor(config)
    } else {
      // shortcut: a background process, not a service unit; install the conductor's unit
      // (deploy/fleetmind-conductor.service) on this machine to have it start at boot.
      const log = openSync(join(target, 'conductor.log'), 'a', 0o600)
      const [file, ...rest] = command as [string, ...string[]]
      const child = spawn(file, [...rest, 'serve', '--config', config], {
        detached: true,
        stdio: ['ignore', log, log],
      })
      child.unref()
      closeSync(log)
      // Nodes are handed over only to a conductor that serves: one that dies at start (a port in
      // use, a missing token) is stopped here, and the old conductor rolls the move back.
      const listen = (
        JSON.parse(readFileSync(config, 'utf8')) as { conductor?: { listen?: string } }
      ).conductor?.listen
      if (listen) await serving(child, listen, join(target, 'conductor.log'), options.startWaitMs)
    }
    // It runs now: a late discard of this move (a rollback whose answer crossed) leaves it alone.
    rmSync(join(target, 'received.json'), { force: true })
    agent.state.audit('conductor.started', { moveId })
  })

  agent.handle('conductor.discard', ({ moveId }) => {
    discarded.add(moveId)
    rmSync(incoming(moveId), { recursive: true, force: true })
    dropReceived(moveId)
    agent.state.audit('conductor.discarded', { moveId })
  })

  // Pieces of a move this node never finished (a crash, a rollback) are not kept.
  const root = join(agent.state.dir, 'incoming')
  if (existsSync(root)) {
    for (const name of readdirSync(root)) rmSync(join(root, name), { recursive: true, force: true })
  }
}

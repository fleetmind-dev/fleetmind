import { type ChildProcess, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

export interface Exit {
  code: number | null
  signal: NodeJS.Signals | null
}

export interface Running {
  child: ChildProcess
  /** Standard output, one line at a time. */
  lines: AsyncIterable<string>
  exit: Promise<Exit>
  /** The tail of standard error, for error messages. */
  stderr(): string
  write(text: string): void
  endInput(): void
}

export interface RunOptions {
  cwd: string
  /** The whole environment of the process. The parent's environment is not inherited. */
  env: Record<string, string>
  /** Written to standard input, which is then closed unless `keepInput` is set. */
  input?: string
  keepInput?: boolean
}

const STDERR_TAIL = 4096
const PIPE_DRAIN_MS = 1000

/** Starts a process in its own process group, with exactly the given environment. */
export function run(argv: string[], options: RunOptions): Running {
  const [command, ...args] = argv
  if (!command) throw new Error('empty command')
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    // Own process group, so stopping the session stops everything it started.
    detached: true,
  })
  let stderr = ''
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_TAIL)
  })
  // A session that exits early must not crash the parent on a broken pipe.
  child.stdin?.on('error', () => {})
  const exit = new Promise<Exit>((resolve) => {
    child.once('error', (error) => {
      stderr += String(error.message)
      resolve({ code: 127, signal: null })
    })
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  const lines = child.stdout ? createInterface({ input: child.stdout }) : undefined
  // A descendant that left the group (setsid, a daemon) can hold the pipes open forever, and
  // 'close' waits for them. Once the process itself is gone, the pipes are cut, but only after
  // what it wrote has been read: output still buffered for a slow reader is kept.
  child.once('exit', () => {
    const timer = setInterval(() => {
      const out = child.stdout
      if (out && !out.destroyed && (out.readableFlowing === false || out.readableLength > 0)) return
      clearInterval(timer)
      out?.destroy()
      child.stderr?.destroy()
      // A destroyed stream never emits 'end', which is what ends the line reader by itself.
      lines?.close()
    }, PIPE_DRAIN_MS).unref()
    child.once('close', () => clearInterval(timer))
  })
  if (options.input !== undefined) child.stdin?.write(options.input)
  if (!options.keepInput) child.stdin?.end()
  return {
    child,
    lines: lines ?? (async function* () {})(),
    exit,
    stderr: () => stderr,
    write: (text) => void child.stdin?.write(text),
    endInput: () => void child.stdin?.end(),
  }
}

// Sent even after the leader exited: what it left running in its group (a server, a `&` job)
// would otherwise outlive the session. A group with no process left gives ESRCH.
const signalGroup = (child: ChildProcess, signal: NodeJS.Signals): void => {
  if (child.pid === undefined) return
  try {
    process.kill(-child.pid, signal)
  } catch {
    // already gone
  }
}

/** Stops a process group: an interrupt with a grace period, or an immediate kill. */
export async function terminate(
  running: Running,
  mode: 'graceful' | 'kill',
  graceMs = 5000,
): Promise<void> {
  const { child } = running
  if (mode === 'graceful' && child.exitCode === null && child.signalCode === null) {
    signalGroup(child, 'SIGINT')
    const timer = setTimeout(() => signalGroup(child, 'SIGKILL'), graceMs)
    await running.exit
    clearTimeout(timer)
  }
  signalGroup(child, 'SIGKILL')
  await running.exit
}

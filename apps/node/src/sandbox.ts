import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import { dirname, join } from 'node:path'
import { conductorDirs } from '@fleetmind/core'
import { pathWithin, type SandboxKind } from '@fleetmind/protocol'

/** `auto`: use a sandbox when the host has one. `required`: refuse to run workers without. */
export type SandboxMode = 'auto' | 'required' | 'off'

export interface SandboxPaths {
  /** What the worker must not see: the node's state, other workers, the operator's logins. */
  hidden: string[]
  /** The worker's own directories and socket: always readable and writable. */
  own: string[]
  /** Roots from the scope. Writable only above the strict tier. */
  roots: string[]
  writableRoots: boolean
}

/** Places in a home directory that hold logins and keys of the person running the node. */
const SENSITIVE = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  '.netrc',
  '.npmrc',
  '.git-credentials',
  '.config/gh',
  '.config/gcloud',
  '.claude',
  '.claude.json',
  '.codex',
  '.gemini',
  '.config/rclone',
  '.config/op',
  '.config/Bitwarden CLI',
  '.config/doctl',
  '.config/.wrangler',
  '.wrangler',
  '.terraform.d',
  '.vault-token',
  '.pgpass',
  '.my.cnf',
  '.pypirc',
  '.cargo/credentials.toml',
  '.gem/credentials',
  '.local/share/keyrings',
  '.password-store',
  // Browser profiles hold signed-in sessions; Firefox keeps its cookies unencrypted.
  '.mozilla',
  '.config/google-chrome',
  '.config/chromium',
  'Library/Application Support/Google/Chrome',
  'Library/Application Support/Firefox',
  'Library/Cookies',
  'Library/Keychains',
  '.bash_history',
  '.zsh_history',
]

/**
 * Sockets outside the home that run commands for whoever connects: the user's systemd and
 * D-Bus (`systemd-run --user`), its agents, and a container engine (root on most hosts).
 * A read-only mount does not stop a connect, so these must not be in the sandbox at all.
 */
const hostSockets = (): string[] => [
  `/run/user/${process.getuid?.() ?? 0}`,
  '/run/docker.sock',
  '/var/run/docker.sock',
  '/run/podman/podman.sock',
]

const real = (path: string): string => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/**
 * Paths hidden from every sandboxed worker: the node's state directory, the socket directory
 * the usual credential locations of the home directory, and the data directories of conductors
 * run by the same user (their vault and admin socket). A location that holds a program
 * the worker has to execute (`keep`) is left visible.
 */
export function hiddenPaths(stateDir: string, socketDir: string, keep: string[]): string[] {
  const home = homedir()
  const needed = keep.map(real)
  const paths = [
    stateDir,
    socketDir,
    ...conductorDirs(),
    ...SENSITIVE.map((name) => join(home, name)),
    ...hostSockets(),
  ]
  return [...new Set(paths.filter((path) => existsSync(path)).map(real))].filter(
    (path) => !needed.some((program) => pathWithin(program, path)),
  )
}

const isDir = (path: string): boolean => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** Every directory above `path`, without the root. */
function ancestors(path: string): string[] {
  const parent = dirname(path)
  return parent === path || parent === '/' ? [] : [parent, ...ancestors(parent)]
}

/** Seatbelt profile, in the shape build tools use: allow by default, then narrow writes and reads. */
export function seatbeltProfile(paths: SandboxPaths): string {
  const quote = (path: string) => `"${real(path).replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
  const sub = (list: string[]) => list.map((path) => `(subpath ${quote(path)})`).join(' ')
  const writable = [...paths.own, ...(paths.writableRoots ? paths.roots : [])]
  // The directories above the worker's own places may be stat-ed (not listed or read), so that
  // resolving its own path works; their names are already in that path.
  const above = [...new Set(paths.own.flatMap((path) => ancestors(real(path))))]
  return [
    '(version 1)',
    '(allow default)',
    // Later rules win: writes are denied everywhere, then allowed where the worker may write.
    '(deny file-write*)',
    `(allow file-write* (subpath "/dev") ${sub(writable)})`,
    paths.hidden.length > 0 ? `(deny file-read* file-write* ${sub(paths.hidden)})` : '',
    `(allow file-read* file-write* ${sub(paths.own)})`,
    above.length > 0
      ? `(allow file-read-metadata ${above.map((path) => `(literal ${quote(path)})`).join(' ')})`
      : '',
  ]
    .filter(Boolean)
    .join('\n')
}

/** Wraps a command so it runs inside the sandbox. With kind `none` it is returned unchanged. */
export function sandboxArgv(kind: SandboxKind, paths: SandboxPaths, argv: string[]): string[] {
  if (kind === 'sandbox-exec') return ['sandbox-exec', '-p', seatbeltProfile(paths), '--', ...argv]
  if (kind !== 'bwrap') return argv
  return [
    'bwrap',
    // The sandbox ends with the node agent, and the worker sees no other process.
    '--die-with-parent',
    '--unshare-pid',
    '--unshare-ipc',
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    // A private /tmp: the host's holds sockets that run commands (tmux, ssh-agent, X11).
    // shortcut: a program kept under /tmp is not visible either; bind it back if one ever is.
    '--tmpfs',
    '/tmp',
    // Order matters: hide first, then put the worker's own places back. The list is made when
    // the node starts; a path gone since has nothing to hide, and bwrap cannot mount over it.
    ...paths.hidden.flatMap((path) =>
      !existsSync(path) ? [] : isDir(path) ? ['--tmpfs', path] : ['--ro-bind', '/dev/null', path],
    ),
    ...paths.own.flatMap((path) => ['--bind', path, path]),
    ...paths.roots.flatMap((path) => [paths.writableRoots ? '--bind' : '--ro-bind', path, path]),
    '--',
    ...argv,
  ]
}

const probes = new Map<SandboxKind, string | null>()

/** Why a sandbox probe failed, in words an operator can act on. */
export function sandboxFailure(kind: SandboxKind, error: unknown): string {
  const { code, stderr } = error as { code?: string; stderr?: Buffer | string }
  const detail = String(stderr ?? '').trim() || (error as Error).message
  if (code === 'ENOENT') return `${kind} is not installed`
  // Ubuntu 23.10 and later: AppArmor stops unprivileged user namespaces without a profile.
  if (kind === 'bwrap' && /uid map|Operation not permitted|Permission denied/.test(detail)) {
    return `bwrap cannot create a user namespace (${detail}); on Ubuntu 23.10 and later, add the AppArmor profile in docs/INSTALL.md (Sandbox)`
  }
  return `${kind} failed: ${detail}`
}

/** Null when the sandbox works, otherwise why not. */
function probe(kind: SandboxKind): string | null {
  let failure = probes.get(kind)
  if (failure === undefined) {
    const paths = { hidden: [], own: [], roots: [], writableRoots: false }
    try {
      const [command, ...args] = sandboxArgv(kind, paths, ['/bin/sh', '-c', 'true'])
      execFileSync(command as string, args, { stdio: ['ignore', 'ignore', 'pipe'], timeout: 5000 })
      failure = null
    } catch (error) {
      failure = sandboxFailure(kind, error)
    }
    probes.set(kind, failure)
  }
  return failure
}

/** Why `detectSandbox` found none on this host, or undefined when it found one or was off. */
export function sandboxUnavailable(mode: SandboxMode): string | undefined {
  if (mode === 'off') return undefined
  return probe(platform() === 'darwin' ? 'sandbox-exec' : 'bwrap') ?? undefined
}

/**
 * Which sandbox this host can run, verified by starting a process in it: bubblewrap on Linux,
 * sandbox-exec on macOS, or none. Without one, isolation between workers is separate
 * directories, a scrubbed environment and the provider's permission settings.
 */
export function detectSandbox(mode: SandboxMode): SandboxKind {
  if (mode === 'off') return 'none'
  const candidate: SandboxKind = platform() === 'darwin' ? 'sandbox-exec' : 'bwrap'
  return probe(candidate) === null ? candidate : 'none'
}

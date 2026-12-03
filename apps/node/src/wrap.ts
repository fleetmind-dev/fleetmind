import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { connect } from 'node:net'
import { createInterface } from 'node:readline'
import { MAX_PUSH_COMMITS, MAX_PUSH_TEXT } from './gate.js'

/**
 * The command-line side of the outbound-write gate (PLAN 5.17). The node puts small wrappers
 * named `git`, `gh` and the program of each `cli` connection first on a worker's PATH; each
 * runs this with the worker's socket. A push or a pull request is shown to the node's gate
 * before the real program runs; the secrets manager is run by the node itself.
 *
 * This runs inside the worker. It is a checkpoint for an agent that uses the tools on its
 * PATH, as agents do; the decision is the node's, but an agent that goes around its own PATH
 * is stopped by its permission settings and sandbox, not by this file.
 */

interface Verdict {
  ok: boolean
  message?: string
}

/** One JSON-RPC call on the worker's socket. */
function rpc<T>(socketPath: string, method: string, params: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath)
    socket.once('error', reject)
    socket.once('connect', () => {
      socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })}\n`)
    })
    createInterface({ input: socket }).once('line', (line) => {
      socket.end()
      const message = JSON.parse(line) as { result?: T; error?: { message?: string } }
      if (message.error) reject(new Error(message.error.message ?? 'refused'))
      else resolve(message.result as T)
    })
  })
}

/** Runs the real program with this process's terminal and ends with its exit code. */
function passThrough(real: string, argv: string[], input?: string): never {
  const done = spawnSync(real, argv, {
    stdio: input === undefined ? 'inherit' : ['pipe', 'inherit', 'inherit'],
    input,
  })
  process.exit(done.status ?? 1)
}

function refuse(message: string): never {
  process.stderr.write(`${message}\n`)
  process.exit(1)
}

// --- git ------------------------------------------------------------------------------------------

/** Options of `git` itself that take a value, before the subcommand. */
const GIT_VALUE_OPTIONS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--exec-path',
])

/** Where the subcommand is in a git command line, past git's own options. */
export function gitSubcommand(argv: string[]): { index: number; name: string } | undefined {
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] as string
    if (GIT_VALUE_OPTIONS.has(arg)) index++
    else if (!arg.startsWith('-')) return { index, name: arg }
  }
  return undefined
}

/** The local refs a push would send, from `git push --dry-run --porcelain`. */
export function pushedRefs(porcelain: string): string[] {
  const refs: string[] = []
  for (const line of porcelain.split('\n')) {
    const [flag, pair] = line.split('\t')
    // `=` is up to date, `-` deletes, `!` was rejected: none of them publishes commits.
    if (pair === undefined || flag === undefined || '=-!'.includes(flag.trim() || ' ')) continue
    const source = pair.split(':')[0]
    if (source) refs.push(source)
  }
  return refs
}

/** Commands that publish commits without `git push`: the gate sees only `git push`. */
const GIT_OTHER_PUSHES = ['send-pack', 'http-push']

/**
 * The git command an alias finally runs (`p = push`, or `p = q` and `q = push`), from the
 * configuration the command would see. Undefined for no alias or a shell alias (`!...`), whose
 * own `git push` reaches this wrapper again.
 */
export function aliasTarget(name: string, lookup: (alias: string) => string): string | undefined {
  let current = name
  for (let depth = 0; depth < 10; depth++) {
    const expansion = lookup(current).trim()
    if (!expansion || expansion.startsWith('!')) return depth === 0 ? undefined : current
    current = expansion.split(/\s+/)[0] as string
  }
  return current
}

async function gitPush(socket: string, real: string, argv: string[]): Promise<never> {
  const sub = gitSubcommand(argv)
  if (!sub) return passThrough(real, argv)
  const before = argv.slice(0, sub.index)
  const after = argv.slice(sub.index + 1)
  const git = (args: string[]) =>
    spawnSync(real, [...before, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (sub.name !== 'push') {
    const target = GIT_OTHER_PUSHES.includes(sub.name)
      ? sub.name
      : aliasTarget(sub.name, (alias) => git(['config', '--get', `alias.${alias}`]).stdout ?? '')
    if (target === 'push' || GIT_OTHER_PUSHES.includes(target ?? '')) {
      refuse(
        `Not run: "git ${sub.name}" publishes commits without passing the gate. Use git push itself.`,
      )
    }
    return passThrough(real, argv)
  }
  if (argv.includes('--dry-run')) return passThrough(real, argv)
  // Asked to be quiet, git would list nothing: the dry run is ours, so it may speak.
  const loud = after.filter((arg) => arg !== '-q' && arg !== '--quiet')
  const dry = git(['push', '--dry-run', '--porcelain', ...loud])
  if (dry.status !== 0) {
    // The push would fail the same way: show git's own words.
    process.stderr.write(dry.stderr ?? '')
    process.exit(dry.status ?? 1)
  }
  const refs = pushedRefs(dry.stdout ?? '')
  if (refs.length === 0) return passThrough(real, argv)
  // What the remote does not have yet: the commits this push publishes.
  const max = `--max-count=${MAX_PUSH_COMMITS + 1}`
  const listed = git(['rev-list', max, ...refs, '--not', '--remotes'])
  const shas = (listed.stdout ?? '').split('\n').filter(Boolean)
  const tooBig = `Not sent: this push publishes more than the gate checks at once (${MAX_PUSH_COMMITS} new commits, ${MAX_PUSH_TEXT / 1024 / 1024} MB of added lines). Push it in parts: git push <remote> <commit>:<branch>, oldest first.`
  if (shas.length > MAX_PUSH_COMMITS) refuse(tooBig)
  let total = 0
  const commits = shas.map((sha) => {
    const [author = '', committer = '', message = ''] = (
      git(['show', '-s', '--format=%an <%ae>%x00%cn <%ce>%x00%B', sha]).stdout ?? ''
    ).split('\0')
    const diff = git(['show', '--format=', '--no-ext-diff', '--no-textconv', '--unified=0', sha])
    const added = (diff.stdout ?? '')
      .split('\n')
      .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
      .map((line) => line.slice(1))
      .join('\n')
    total += added.length + message.length
    // Nothing goes out unchecked: a push too big to check whole is refused, not cut.
    if (total > MAX_PUSH_TEXT || diff.error) refuse(tooBig)
    return { sha, author, committer, message, added }
  })
  const verdict = await rpc<Verdict>(socket, 'gate/check', {
    channel: 'git',
    service: 'git',
    item: 'push',
    commits,
  })
  if (!verdict.ok) refuse(verdict.message ?? 'the push was refused')
  return passThrough(real, argv)
}

// --- the source-hosting CLI -----------------------------------------------------------------------

/** Subcommands of `gh` that publish text someone will read. */
const GH_WRITES: Record<string, string[]> = {
  pr: ['create', 'edit', 'comment', 'review', 'merge', 'close', 'reopen'],
  issue: ['create', 'edit', 'comment', 'close', 'reopen'],
  release: ['create', 'edit'],
  gist: ['create', 'edit'],
  repo: ['create', 'edit'],
  label: ['create', 'edit'],
}
const GH_API_WRITES = ['-f', '-F', '--field', '--raw-field', '--input', '-X', '--method']
const GH_FILE_OPTIONS = ['--body-file', '-F', '--notes-file']

/** The option at `index` as name and value: `--name=value`, `-nvalue` or `-n value`. */
function ghOption(argv: string[], index: number): { name: string; value?: string } | undefined {
  const arg = argv[index] as string
  if (!arg.startsWith('-') || arg === '-') return undefined
  if (arg.startsWith('--')) {
    const [name = '', inline] = arg.split(/=(.*)/s, 2)
    return { name, value: inline ?? argv[index + 1] }
  }
  return { name: arg.slice(0, 2), value: arg.length > 2 ? arg.slice(2) : argv[index + 1] }
}

/**
 * The texts a `gh` command line would publish, and whether it writes at all. Every argument
 * is checked, whatever option carries it (`--body=`, `-bText`, `--subject`, `--comment`), plus
 * the files the command reads its text from.
 */
export function ghWrite(
  argv: string[],
  readFile: (path: string) => string,
): { item: string; texts: string[] } | undefined {
  const positional = argv.filter((arg) => !arg.startsWith('-'))
  const command = positional[0] ?? ''
  const api = command === 'api'
  const options = argv.map((_, index) => ghOption(argv, index)).filter((option) => !!option)
  // The subcommand may come after an option of its command: `gh pr -R owner/repo create`.
  const sub = api ? undefined : positional.slice(1).find((arg) => GH_WRITES[command]?.includes(arg))
  const writes = api ? options.some(({ name }) => GH_API_WRITES.includes(name)) : !!sub
  if (!writes) return undefined
  const texts = [...argv]
  for (const { name, value } of options) {
    if (value === undefined) continue
    if (!api && GH_FILE_OPTIONS.includes(name)) texts.push(readFile(value))
    if (api && name === '--input') texts.push(readFile(value))
    // `-F body=@notes.md` reads the field's value from a file.
    const at = value.indexOf('=@')
    if (api && (name === '-F' || name === '--field') && at >= 0) {
      texts.push(readFile(value.slice(at + 2)))
    }
  }
  return { item: `gh ${command}${sub ? ` ${sub}` : ''}`, texts }
}

async function ghCommand(socket: string, real: string, argv: string[]): Promise<never> {
  let stdin: string | undefined
  const write = ghWrite(argv, (path) => {
    if (path !== '-') return readFileSync(path, 'utf8')
    // The text comes on standard input: read it here and hand the same text on.
    stdin ??= readFileSync(0, 'utf8')
    return stdin
  })
  if (!write) return passThrough(real, argv)
  const verdict = await rpc<Verdict>(socket, 'gate/check', {
    channel: 'cli',
    service: 'source-hosting',
    item: write.item,
    payload: write.texts,
  })
  if (!verdict.ok) refuse(verdict.message ?? 'the write was refused')
  return passThrough(real, argv, stdin)
}

/** `fleetmind-node cli-wrap <socket> <name> <real> [args...]`. */
export async function runWrapper(args: string[]): Promise<void> {
  const [socket = '', name = '', real = '', ...argv] = args
  if (name === 'git') await gitPush(socket, real, argv)
  if (name === 'gh') await ghCommand(socket, real, argv)
  // A `cli` connection: the node runs the program, with a credential this process never sees.
  const done = await rpc<{ code: number; stdout: string; stderr: string }>(socket, 'cli/run', {
    name,
    argv,
  })
  process.stdout.write(done.stdout)
  process.stderr.write(done.stderr)
  process.exit(done.code)
}

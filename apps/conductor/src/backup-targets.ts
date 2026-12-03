import { execFile } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import {
  closeSync,
  cpSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import type { Config } from './config.js'

/** Where encrypted archives go (PLAN 5.21). Names are plain file names, sortable by time. */
export interface BackupTarget {
  put(name: string, data: Buffer): Promise<void>
  get(name: string): Promise<Buffer>
  /** Archive names, oldest first. */
  list(): Promise<string[]>
  remove(names: string[]): Promise<void>
}

export type TargetSpec = NonNullable<Config['backup']['target']>
export const ARCHIVE = /^fleetmind-\d{8}T\d{6}Z-[a-f0-9]{8}\.fmbak$/

/** Opens a target; `secret` reads a vault secret by name (S3 credentials). */
export function openTarget(
  spec: TargetSpec,
  secret: (name: string) => Promise<string | undefined>,
): BackupTarget {
  if (spec.kind === 'path') return new PathTarget(spec.path)
  if (spec.kind === 's3') return new S3Target(spec, secret)
  return new GitTarget(spec.remote, spec.branch)
}

/** A mounted disk or network share. */
class PathTarget implements BackupTarget {
  constructor(private readonly dir: string) {}
  async put(name: string, data: Buffer) {
    makeDir(this.dir)
    const temp = join(this.dir, `.${name}.part`)
    // On disk before the rename, and the rename too: after a power cut the newest name is a
    // whole archive, never an empty file that retention would keep in place of a good one.
    const file = openSync(temp, 'w', 0o600)
    try {
      writeFileSync(file, data)
      fsyncSync(file)
    } finally {
      closeSync(file)
    }
    renameSync(temp, join(this.dir, name))
    let dir: number | undefined
    try {
      dir = openSync(this.dir, 'r')
      fsyncSync(dir)
    } catch {
      // A system that cannot sync a directory (Windows) still has the file itself on disk.
    } finally {
      if (dir !== undefined) closeSync(dir)
    }
  }
  async get(name: string) {
    return readFileSync(join(this.dir, safe(name)))
  }
  async list() {
    if (!existsSync(this.dir)) return []
    return readdirSync(this.dir)
      .filter((name) => ARCHIVE.test(name))
      .sort()
  }
  async remove(names: string[]) {
    for (const name of names) rmSync(join(this.dir, safe(name)), { force: true })
  }
}

/**
 * `mkdir -p` one level at a time. Node's recursive mkdir never returns for a path under /proc
 * (Node 22), and it runs on the conductor's only thread: a bad target would freeze everything.
 */
function makeDir(dir: string): void {
  if (existsSync(dir)) return
  const parent = dirname(dir)
  if (parent !== dir) makeDir(parent)
  mkdirSync(dir, { mode: 0o700 })
}

const safe = (name: string): string => {
  if (!ARCHIVE.test(name)) throw new Error(`not an archive name: ${name}`)
  return name
}

const exec = promisify(execFile)
/**
 * Git with no prompt and a time limit: a remote that asks for a password, or a network that
 * stalls, fails the run instead of holding the backup lock forever.
 */
const run = (cmd: string, args: string[]) =>
  exec(cmd, args, {
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    timeout: 10 * 60_000,
    maxBuffer: 16 * 1024 * 1024,
  })

/**
 * Checks out `branch` from `origin` into `dir`. False only when the remote answers and has no
 * such branch yet; an unreachable remote throws, so it is never read as "no archives".
 */
async function checkoutBranch(dir: string, branch: string): Promise<boolean> {
  try {
    await run('git', ['-C', dir, 'fetch', '-q', '--depth', '1', 'origin', branch])
  } catch (error) {
    const missing = await run('git', [
      '-C',
      dir,
      'ls-remote',
      '--exit-code',
      '--heads',
      'origin',
      branch,
    ]).then(
      () => false,
      (e: { code?: unknown }) => e.code === 2,
    )
    if (missing) return false
    throw error
  }
  await run('git', ['-C', dir, 'checkout', '-q', '-B', branch, 'FETCH_HEAD'])
  return true
}
const GIT_ID = ['-c', 'user.name=Fleetmind backup', '-c', 'user.email=backup@fleetmind.invalid']

/**
 * A git repository the operator owns. Archives are files on one branch. A pruned archive stays
 * in the history (it is encrypted); prune the branch's history by hand if that matters.
 */
class GitTarget implements BackupTarget {
  constructor(
    private readonly remote: string,
    private readonly branch: string,
  ) {}

  private async checkout<T>(change: (dir: string) => Promise<T>): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), 'fleetmind-backup-git-'))
    try {
      await run('git', ['init', '-q', '-b', this.branch, dir])
      await run('git', ['-C', dir, 'remote', 'add', 'origin', this.remote])
      await checkoutBranch(dir, this.branch)
      return await change(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  private async commit(dir: string, message: string) {
    await run('git', ['-C', dir, ...GIT_ID, 'commit', '-q', '-m', message])
    await run('git', ['-C', dir, 'push', '-q', 'origin', `HEAD:${this.branch}`])
  }

  put(name: string, data: Buffer) {
    return this.checkout(async (dir) => {
      writeFileSync(join(dir, safe(name)), data)
      await run('git', ['-C', dir, 'add', name])
      await this.commit(dir, `Add ${name}`)
    })
  }
  get(name: string) {
    return this.checkout(async (dir) => readFileSync(join(dir, safe(name))))
  }
  list() {
    return this.checkout(async (dir) =>
      readdirSync(dir)
        .filter((name) => ARCHIVE.test(name))
        .sort(),
    )
  }
  async remove(names: string[]) {
    if (names.length === 0) return
    await this.checkout(async (dir) => {
      await run('git', ['-C', dir, 'rm', '-q', ...names.map(safe)])
      await this.commit(dir, `Remove ${names.length} old archive(s)`)
    })
  }
}

type S3Spec = Extract<TargetSpec, { kind: 's3' }>

/** Any S3-compatible store (path-style requests, signature version 4). */
export class S3Target implements BackupTarget {
  constructor(
    private readonly spec: S3Spec,
    private readonly secret: (name: string) => Promise<string | undefined>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private async request(method: string, key: string, query = '', body?: Buffer) {
    const id = await this.secret(this.spec.accessKeyIdSecret)
    const secret = await this.secret(this.spec.secretAccessKeySecret)
    if (!id || !secret) throw new Error('the S3 credentials are not in the vault')
    const url = new URL(this.spec.endpoint)
    const path = `/${this.spec.bucket}/${key}`.replace(/\/+$/, key ? '' : '/')
    const headers = signV4({
      method,
      host: url.host,
      path: `${url.pathname.replace(/\/$/, '')}${path}`,
      query,
      headers: {},
      body: body ?? Buffer.alloc(0),
      region: this.spec.region,
      accessKeyId: id,
      secretAccessKey: secret,
      date: this.now(),
    })
    const target = `${url.origin}${url.pathname.replace(/\/$/, '')}${path}${query ? `?${query}` : ''}`
    const res = await fetch(target, {
      method,
      headers,
      body: body ? new Uint8Array(body) : undefined,
      signal: AbortSignal.timeout(120_000),
    })
    if (!res.ok && !(method === 'DELETE' && res.status === 404)) {
      throw new Error(`S3 ${method} ${key || this.spec.bucket}: HTTP ${res.status}`)
    }
    return res
  }

  async put(name: string, data: Buffer) {
    await this.request('PUT', `${this.spec.prefix}${safe(name)}`, '', data)
  }
  async get(name: string) {
    const res = await this.request('GET', `${this.spec.prefix}${safe(name)}`)
    return Buffer.from(await res.arrayBuffer())
  }
  async list() {
    const names: string[] = []
    let token = ''
    do {
      const query = [
        ...(token ? [`continuation-token=${rfc3986(token)}`] : []),
        'list-type=2',
        `prefix=${rfc3986(this.spec.prefix)}`,
      ].join('&')
      const xml = await (await this.request('GET', '', query)).text()
      for (const [, key] of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) {
        const name = (key as string).slice(this.spec.prefix.length)
        if (ARCHIVE.test(name)) names.push(name)
      }
      token = /<NextContinuationToken>([^<]+)</.exec(xml)?.[1] ?? ''
    } while (token)
    return names.sort()
  }
  async remove(names: string[]) {
    for (const name of names) await this.request('DELETE', `${this.spec.prefix}${safe(name)}`)
  }
}

const rfc3986 = (text: string) =>
  encodeURIComponent(text).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  )
const hex = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest()

/** AWS signature version 4 for one S3 request. Returns the headers to send. */
export function signV4(input: {
  method: string
  host: string
  path: string
  /** Already encoded, keys in any order. */
  query: string
  headers: Record<string, string>
  body: Buffer
  region: string
  accessKeyId: string
  secretAccessKey: string
  date: Date
}): Record<string, string> {
  const stamp = input.date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
  const day = stamp.slice(0, 8)
  const headers: Record<string, string> = {
    ...input.headers,
    host: input.host,
    'x-amz-content-sha256': hex(input.body),
    'x-amz-date': stamp,
  }
  const names = Object.keys(headers)
    .map((name) => name.toLowerCase())
    .sort()
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  const canonicalQuery = input.query
    .split('&')
    .filter(Boolean)
    .map((pair) => (pair.includes('=') ? pair : `${pair}=`))
    .sort()
    .join('&')
  const canonical = [
    input.method,
    input.path
      .split('/')
      .map((part) => rfc3986(decodeURIComponent(part)))
      .join('/'),
    canonicalQuery,
    ...names.map((name) => `${name}:${String(lower[name]).trim()}`),
    '',
    names.join(';'),
    headers['x-amz-content-sha256'],
  ].join('\n')
  const scope = `${day}/${input.region}/s3/aws4_request`
  const toSign = ['AWS4-HMAC-SHA256', stamp, scope, hex(canonical)].join('\n')
  let key: Buffer = hmac(`AWS4${input.secretAccessKey}`, day)
  for (const part of [input.region, 's3', 'aws4_request']) key = hmac(key, part)
  const signature = createHmac('sha256', key).update(toSign).digest('hex')
  const { host: _host, ...rest } = headers
  return {
    ...rest,
    authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`,
  }
}

/** Mirrors a directory of notes to a git branch: one commit when something changed (PLAN 5.21). */
export async function mirrorToGit(
  source: string,
  remote: string,
  branch: string,
): Promise<boolean> {
  const dir = mkdtempSync(join(tmpdir(), 'fleetmind-mirror-'))
  try {
    await run('git', ['init', '-q', '-b', branch, dir])
    await run('git', ['-C', dir, 'remote', 'add', 'origin', remote])
    await checkoutBranch(dir, branch)
    for (const name of readdirSync(dir)) {
      if (name !== '.git') rmSync(join(dir, name), { recursive: true, force: true })
    }
    // The notes store keeps its own history in .git; only the notes go across.
    if (existsSync(source)) {
      cpSync(source, dir, {
        recursive: true,
        filter: (path) => relative(source, path).split(sep)[0] !== '.git',
      })
    }
    await run('git', ['-C', dir, 'add', '-A'])
    const { stdout } = await run('git', ['-C', dir, 'status', '--porcelain'])
    if (!stdout.trim()) return false
    await run('git', ['-C', dir, ...GIT_ID, 'commit', '-q', '-m', 'Update the shared notes'])
    await run('git', ['-C', dir, 'push', '-q', 'origin', `HEAD:${branch}`])
    return true
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

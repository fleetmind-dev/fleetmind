import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { keyPairFromSeed, sealTo } from '@fleetmind/core'
import { afterEach, describe, expect, it } from 'vitest'
import { signV4 } from '../src/backup-targets.js'
import {
  newRecoveryKey,
  openArchive,
  parseRecoveryKey,
  restoreArchive,
  toKeep,
} from '../src/backups.js'
import { Config } from '../src/config.js'
import { readBundle } from '../src/move-files.js'
import { runRestore } from '../src/restore.js'
import type { FileSecrets } from '../src/secrets.js'
import { Harness, type TestNode, waitFor } from './harness.js'

/** Acceptance 25: encrypted backups and restore (PLAN 5.21). */

const CLI = { via: 'cli' as const, actor: 'cli' }
const SECRET = 'deploy-secret-canary-7u8i'
const ACCOUNT_TOKEN = 'account-token-canary-9o0p'

let h: Harness
let node: TestNode
let s3: Server | undefined
afterEach(async () => {
  s3?.close()
  s3 = undefined
  await h?.close()
})

async function start(target: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  h = await Harness.start({
    config: {
      approvals: { mode: 'chat' },
      accounts: { allowVaultToken: true },
      backup: { target },
      ...extra,
    },
    conductor: { backupTickMs: 0 },
  })
  node = await h.addNode('alpha')
  await h.pair()
  await h.heard(/Paired/)
}

/** Some of everything a conductor holds: a thread, chat, account token, secret, setting, note. */
async function fill(): Promise<void> {
  const c = h.conductor
  await h.allow(node, 'personal-account', {
    policy: { master: { spawnWorkers: true, adapters: ['fake'], maxWorkers: 2 } },
  })
  c.accounts.add({ id: 'api-account', provider: 'fake', credentialMode: 'vault-token' }, 'test')
  c.vault.setCredential('api-account', ACCOUNT_TOKEN, 'test')
  ;(c.vault.secrets as FileSecrets).set('DEPLOY_KEY', SECRET)
  await c.commands.run('set limits.maxWorkers 3', CLI)
  c.context.provider.capture({
    folder: 'handoffs',
    title: 'Where the release stands',
    summary: 'release notes drafted',
    body: 'The release notes are drafted; the changelog still needs the date.',
    project: 'website',
    classification: 'personal',
    author: 'test',
  })
  await h.surface.say('/run !echo hello from the job')
  await h.heard(/^\[t1\] done/)
}

const counts = () => {
  const db = h.conductor.store.db
  const n = (table: string) =>
    (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n
  return Object.fromEntries(
    [
      'threads',
      'chat_messages',
      'accounts',
      'node_policies',
      'settings',
      'audit',
      'nodes',
      'operators',
    ].map((t) => [t, n(t)]),
  )
}

/** Every byte of every archive at a path target, as one string. */
const archivesAt = (dir: string) =>
  readdirSync(dir)
    .filter((name) => name.endsWith('.fmbak'))
    .map((name) => readFileSync(join(dir, name), 'utf8'))
    .join('\n')

describe('recovery key', () => {
  it('reads back what it prints, forgiving case, spaces and look-alike letters', () => {
    const { text } = newRecoveryKey()
    expect(text).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){12}[0-9A-HJKMNP-TV-Z]{4}$/)
    const bytes = parseRecoveryKey(text)
    expect(parseRecoveryKey(` ${text.toLowerCase().replace(/-/g, ' ')} `)).toEqual(bytes)
    expect(parseRecoveryKey(text.replace(/0/g, 'O'))).toEqual(bytes)
    expect(() => parseRecoveryKey('ABCD-EFGH')).toThrow(/not a recovery key/)
  })
})

describe('git target names', () => {
  it('refuses a remote or branch that git would read as an option', () => {
    const git = (remote: string, branch: string) =>
      Config.shape.backup.safeParse({ target: { kind: 'git', remote, branch } }).success
    expect(git('git@example.com:me/backups.git', 'fleetmind-backups')).toBe(true)
    expect(git('git@example.com:me/backups.git', '--upload-pack')).toBe(false)
    expect(git('--upload-pack=touch', 'main')).toBe(false)
    const mirror = Config.shape.context.safeParse({ mirror: { remote: 'x', branch: '-f' } })
    expect(mirror.success).toBe(false)
  })
})

describe('backups (acceptance 25)', () => {
  /** What `fill` stored that no archive may show: secrets, chat and note text, the vault key. */
  const canaries = () => [
    SECRET,
    ACCOUNT_TOKEN,
    'hello from the job',
    'changelog still needs',
    (h as unknown as { env: Record<string, string> }).env.FLEETMIND_VAULT_KEY as string,
  ]

  it('(a, b) backs up with no readable secret, and a wiped conductor comes back whole; the node reconnects by itself', async () => {
    const target = join(tmpdir(), `fm-backups-${process.pid}-${Date.now()}`)
    await start({ kind: 'path', path: target })
    await fill()
    expect(await h.conductor.commands.run('backup now', CLI)).toMatch(/no recovery key yet/)
    // Asking for help never runs the command, so it cannot replace the key.
    expect(await h.conductor.commands.run('backup init --help', CLI)).toMatch(
      /^backup status \| backup now/,
    )
    expect(h.conductor.store.auditRows({ limit: 50 }).map((row) => row.action)).not.toContain(
      'backup.recovery_key',
    )
    const key = (await h.conductor.commands.run('backup init', CLI)).split('\n')[1] as string
    await h.surface.say('/backup init')
    await h.heard(/Only on the conductor host/)
    const before = counts()
    expect(await h.conductor.commands.run('backup now', CLI)).toMatch(
      /^Backup fleetmind-\d{8}T\d{6}Z-[a-f0-9]{8}\.fmbak written/,
    )
    // Encrypted: no token, secret, note or chat text, and not the vault key, is readable.
    const bytes = archivesAt(target)
    for (const canary of canaries()) expect(bytes).not.toContain(canary)
    // Nothing of the recovery key is kept on the conductor.
    const dataDir = join(h.dir, 'conductor')
    const files = readdirSync(dataDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'latin1'))
      .join('\n')
    expect(files).not.toContain(key)
    expect(files).not.toContain(key.replace(/-/g, ''))

    const head = h.conductor.store.verifyAudit()
    // Every machine is lost: the data directory is wiped.
    const address = new URL(h.conductor.url).host
    await h.conductor.stop()
    rmSync(dataDir, { recursive: true, force: true })
    const restoredDir = join(h.dir, 'restored')
    expect(
      await runRestore({
        target: JSON.stringify({ kind: 'path', path: target }),
        dir: restoredDir,
        key,
      }),
    ).toMatch(/^Restored fleetmind-.*into /)
    expect(JSON.parse(readFileSync(join(restoredDir, 'config.yaml'), 'utf8'))).toMatchObject({
      conductor: { dataDir: restoredDir },
      vault: { masterKeyFile: join(restoredDir, 'vault.key') },
    })
    // Back in place, the conductor starts at the old address with its old identity.
    execFileSync('cp', ['-a', restoredDir, dataDir])
    const sessions = h.sessions(node.id)
    await h.startConductor(address)
    await h.nextSession(node, sessions)
    expect(h.conductor.hub.isOnline(node.id)).toBe(true)
    // Everything up to the snapshot is there (the backup's own audit row came after it).
    const after = counts()
    expect({ ...after, audit: 0 }).toEqual({ ...before, audit: 0 })
    expect(h.conductor.store.verifyAudit()).toMatchObject({ ok: true })
    expect(after.audit).toBeGreaterThanOrEqual(before.audit as number)
    expect(head.ok).toBe(true)
    expect(h.conductor.vault.hasCredential('api-account')).toBe(true)
    expect(await h.conductor.vault.secrets.get('DEPLOY_KEY')).toBe(SECRET)
    expect(h.conductor.settings.get('limits.maxWorkers')).toBe(3)
    expect(JSON.stringify(h.conductor.context.provider.context())).toContain(
      'Where the release stands',
    )
    // The run that made the archive was still running in it: it reads as the last success.
    expect(await h.conductor.commands.run('backup status', CLI)).toMatch(
      /Last success: \d{4}-.*Last run: ok\.$/,
    )
    // And it works: a new job runs on the node it never re-enrolled.
    await h.surface.say('/run !echo after the restore')
    await h.heard(/^\[t\d+\] done: after the restore$/)
  })

  it('(a) S3-compatible and git targets hold only ciphertext too', async () => {
    const objects = new Map<string, Buffer>()
    const auth: string[] = []
    s3 = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://s3')
      auth.push(String(req.headers.authorization))
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const key = decodeURIComponent(url.pathname)
        if (req.method === 'PUT') objects.set(key, Buffer.concat(chunks))
        if (req.method === 'DELETE') objects.delete(key)
        if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
          const prefix = `/bucket/${url.searchParams.get('prefix') ?? ''}`
          const keys = [...objects.keys()].filter((k) => k.startsWith(prefix))
          res.end(
            `<ListBucketResult>${keys.map((k) => `<Contents><Key>${k.slice('/bucket/'.length)}</Key></Contents>`).join('')}</ListBucketResult>`,
          )
          return
        }
        if (req.method === 'GET') {
          const body = objects.get(key)
          res.statusCode = body ? 200 : 404
          res.end(body)
          return
        }
        res.end()
      })
    })
    await new Promise<void>((resolve) => s3?.listen(0, '127.0.0.1', resolve))
    const port = (s3.address() as { port: number }).port
    await start({
      kind: 's3',
      endpoint: `http://127.0.0.1:${port}`,
      bucket: 'bucket',
      accessKeyIdSecret: 'S3_KEY_ID',
      secretAccessKeySecret: 'S3_SECRET',
    })
    const secrets = h.conductor.vault.secrets as FileSecrets
    expect(await h.conductor.commands.run('backup init', CLI)).toMatch(/Recovery key/)
    // Without the credentials in the vault, the backup fails and says why.
    expect(await h.conductor.commands.run('backup now', CLI)).toMatch(/S3 credentials/)
    secrets.set('S3_KEY_ID', 'example-key-id')
    secrets.set('S3_SECRET', 'example-s3-secret-canary')
    await fill()
    expect(await h.conductor.commands.run('backup now', CLI)).toMatch(/^Backup .* written/)
    expect([...objects.keys()]).toEqual([
      expect.stringMatching(/^\/bucket\/fleetmind\/fleetmind-.*\.fmbak$/),
    ])
    const stored = [...objects.values()].map(String).join('')
    for (const canary of [...canaries(), 'example-s3-secret-canary']) {
      expect(stored).not.toContain(canary)
    }
    expect(auth.at(-1)).toMatch(
      /^AWS4-HMAC-SHA256 Credential=example-key-id\/\d{8}\/auto\/s3\/aws4_request/,
    )
    await h.close()

    // A git repository the operator owns.
    const remote = join(tmpdir(), `fm-backup-remote-${process.pid}-${Date.now()}.git`)
    execFileSync('git', ['init', '-q', '--bare', remote])
    await start({ kind: 'git', remote })
    const key = (await h.conductor.commands.run('backup init', CLI)).split('\n')[1] as string
    await fill()
    expect(await h.conductor.commands.run('backup now', CLI)).toMatch(/^Backup .* written/)
    const files = execFileSync(
      'git',
      ['--git-dir', remote, 'ls-tree', '--name-only', 'fleetmind-backups'],
      {
        encoding: 'utf8',
      },
    ).trim()
    expect(files).toMatch(/^fleetmind-.*\.fmbak$/)
    const blob = execFileSync('git', ['--git-dir', remote, 'show', `fleetmind-backups:${files}`])
    for (const canary of canaries()) expect(blob.toString('latin1')).not.toContain(canary)
    expect(openArchive(blob, key).header.format).toBe('FMBAK2')
    rmSync(remote, { recursive: true, force: true })
  })

  it('(c) a wrong recovery key or a changed archive is refused and nothing is written', async () => {
    const target = join(tmpdir(), `fm-backups-c-${process.pid}-${Date.now()}`)
    await start({ kind: 'path', path: target })
    const key = (await h.conductor.commands.run('backup init', CLI)).split('\n')[1] as string
    await h.conductor.commands.run('backup now', CLI)
    const [name] = readdirSync(target)
    const archive = readFileSync(join(target, name as string))
    const dir = join(h.dir, 'restore-c')

    expect(() => restoreArchive(archive, newRecoveryKey().text, dir)).toThrow(
      /another recovery key/,
    )
    expect(existsSync(dir)).toBe(false)
    const changed = Buffer.from(archive)
    changed[changed.length - 20] = changed[changed.length - 20] === 65 ? 66 : 65
    expect(() => restoreArchive(changed, key, dir)).toThrow(/does not open/)
    expect(existsSync(dir)).toBe(false)
    // The header is bound to the sealed part too.
    const dated = Buffer.from(archive)
    dated.write('2001', archive.indexOf('"created":"') + '"created":"'.length)
    expect(() => restoreArchive(dated, key, dir)).toThrow(/does not open/)
    // A directory that already holds something is never touched.
    mkdirSync(dir)
    writeFileSync(join(dir, 'keep.txt'), 'mine')
    expect(() => restoreArchive(archive, key, dir)).toThrow(/not empty/)
    expect(readFileSync(join(dir, 'keep.txt'), 'utf8')).toBe('mine')
    rmSync(target, { recursive: true, force: true })
  })

  it('keeps the archive near the size of what it holds, and still restores a format 1 archive', async () => {
    const target = join(tmpdir(), `fm-backups-size-${process.pid}-${Date.now()}`)
    await start({ kind: 'path', path: target })
    const key = (await h.conductor.commands.run('backup init', CLI)).split('\n')[1] as string
    // Data that does not compress, so the archive shows any base64 or text overhead.
    const noise = randomBytes(8 * 1024 * 1024)
    writeFileSync(join(h.conductor.config.conductor.dataDir, 'context', 'noise.bin'), noise)
    await h.conductor.commands.run('backup now', CLI)
    const [name] = readdirSync(target)
    const archive = readFileSync(join(target, name as string))
    // Format 1 doubled base64 inside text and came out near 1.8 times the data.
    expect(archive.length).toBeLessThan(noise.length * 1.1)
    const restored = join(h.dir, 'restore-size')
    restoreArchive(archive, key, restored)
    expect(readFileSync(join(restored, 'context', 'noise.bin')).equals(noise)).toBe(true)

    // The same contents written the way format 1 wrote them still restore.
    const { header, inner } = openArchive(archive, key)
    const bundle = readBundle(inner.bundle)
    const v1Bundle = {
      v: 1,
      moveId: bundle.moveId,
      files: Object.fromEntries(bundle.files.map(([n, data]) => [n, data.toString('base64')])),
      store: bundle.store.toString('base64'),
      masterKey: bundle.masterKey,
      config: bundle.config,
    }
    const line = JSON.stringify({ ...header, format: 'FMBAK1' })
    const plain = gzipSync(
      JSON.stringify({
        digest: inner.digest,
        bundle: Buffer.from(JSON.stringify(v1Bundle)).toString('base64'),
      }),
    )
    const pub = keyPairFromSeed('x25519', parseRecoveryKey(key)).pub
    const v1 = Buffer.from(`FMBAK1\n${line}\n${sealTo(pub, plain, line)}`)
    const old = join(h.dir, 'restore-v1')
    expect(restoreArchive(v1, key, old).header.format).toBe('FMBAK1')
    expect(readFileSync(join(old, 'context', 'noise.bin')).equals(noise)).toBe(true)
    expect(readFileSync(join(old, 'fleetmind.sqlite')).equals(bundle.store)).toBe(true)
    rmSync(target, { recursive: true, force: true })
  })

  it('(d) retention keeps exactly the configured archives', async () => {
    const name = (day: string, hour = '030000') => `fleetmind-${day}T${hour}Z-0000abcd.fmbak`
    // Twenty days of archives, two on the newest day.
    const days = Array.from({ length: 40 }, (_, i) => {
      const date = new Date(Date.UTC(2026, 10, 1) + i * 86_400_000)
      return date.toISOString().slice(0, 10).replace(/-/g, '')
    })
    const all = [...days.map((d) => name(d)), name(days.at(-1) as string, '150000')]
    const kept = [...toKeep(all, { daily: 3, weekly: 2 })].sort()
    // The newest of the last three days (all in the week of Monday 7 December), then the newest
    // of each of the two weeks before that week.
    expect(kept).toEqual([
      name('20261129'),
      name('20261206'),
      name('20261208'),
      name('20261209'),
      name('20261210', '150000'),
    ])

    // And end to end on a path target: one archive a day for nine days, keep 3 daily, 1 weekly.
    const target = join(tmpdir(), `fm-backups-d-${process.pid}-${Date.now()}`)
    await start({ kind: 'path', path: target }, {})
    await h.conductor.commands.run('set backup.keep {"daily":3,"weekly":1}', CLI)
    await h.conductor.commands.run('backup init', CLI)
    for (let day = 0; day < 9; day++) {
      await h.conductor.commands.run('backup now', CLI)
      h.advance(86_400_000)
    }
    const left = readdirSync(target).sort()
    expect(left).toEqual([...toKeep(left, { daily: 3, weekly: 1 })].sort())
    expect(left.length).toBeGreaterThanOrEqual(3)
    expect(left.length).toBeLessThanOrEqual(4)
    rmSync(target, { recursive: true, force: true })
  })

  it('(e) a failing target tells the operator once per run of failures; (f) a test restore leaves nothing', async () => {
    const target = join(tmpdir(), `fm-backups-e-${process.pid}-${Date.now()}`)
    await start({ kind: 'path', path: target })
    const key = (await h.conductor.commands.run('backup init', CLI)).split('\n')[1] as string
    expect(await h.conductor.commands.run('backup now', CLI)).toMatch(/written/)
    // The target becomes a file: every write fails.
    rmSync(target, { recursive: true, force: true })
    writeFileSync(target, 'not a directory')
    h.surface.sent.length = 0
    const early = join(h.dir, 'recovery-early.txt')
    writeFileSync(early, key)
    for (let i = 0; i < 3; i++) {
      await h.conductor.commands.run('backup now', CLI)
      // Test restores in between do not restart the run of failures.
      for (let j = 0; j < 6; j++) {
        await h.conductor.commands.run(`backup test --key-file ${early}`, CLI)
      }
    }
    await h.heard(/^Backup failed: /)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(h.surface.texts().filter((text) => text.startsWith('Backup failed'))).toHaveLength(1)
    expect(await h.conductor.commands.run('backup status', CLI)).toMatch(/Last run: failed\./)
    // Fixed, then failing again: told again.
    rmSync(target, { force: true })
    expect(await h.conductor.commands.run('backup now', CLI)).toMatch(/written/)
    rmSync(target, { recursive: true, force: true })
    writeFileSync(target, 'not a directory')
    await h.conductor.commands.run('backup now', CLI)
    await waitFor(
      () => h.surface.texts().filter((text) => text.startsWith('Backup failed')).length === 2,
      'a second notice',
    )
    rmSync(target, { force: true })
    await h.conductor.commands.run('backup now', CLI)

    // (f) Test restore: opens and checks the newest archive, then removes what it unpacked.
    const keyFile = join(h.dir, 'recovery.txt')
    writeFileSync(keyFile, key)
    const leftovers = () =>
      readdirSync(h.conductor.config.conductor.dataDir).filter((n) => n.startsWith('backup-test-'))
    const before = leftovers()
    const tested = () => h.conductor.store.auditRows({ action: 'backup.tested', limit: 100 }).length
    const testedBefore = tested()
    expect(await h.conductor.commands.run(`backup test --key-file ${keyFile}`, CLI)).toMatch(
      /^Test restore of fleetmind-.*: it opens/,
    )
    writeFileSync(keyFile, newRecoveryKey().text)
    expect(await h.conductor.commands.run(`backup test --key-file ${keyFile}`, CLI)).toMatch(
      /another recovery key/,
    )
    expect(leftovers()).toEqual(before)
    expect(tested() - testedBefore).toBe(2)
    rmSync(target, { recursive: true, force: true })
  })

  it('settles a run the conductor stopped during, when it starts again', async () => {
    const target = join(tmpdir(), `fm-backups-cut-${process.pid}-${Date.now()}`)
    await start({ kind: 'path', path: target })
    await h.conductor.commands.run('backup init', CLI)
    expect(await h.conductor.commands.run('backup now', CLI)).toMatch(/written/)
    h.conductor.store.addBackupRun({ id: 'bak_cut', kind: 'backup', started_by: 'cli' })
    // A test restore the conductor was killed in: its plaintext copy goes at the next start.
    const cut = join(h.conductor.config.conductor.dataDir, 'backup-test-cut')
    mkdirSync(join(cut, 'data'), { recursive: true })
    writeFileSync(join(cut, 'data', 'vault.key'), 'plaintext')
    // A killed conductor leaves the snapshot of that run in its data directory.
    const dataDir = h.conductor.config.conductor.dataDir
    writeFileSync(join(dataDir, 'backup-bak_cut.sqlite'), 'half a snapshot')
    writeFileSync(join(dataDir, 'backup-bak_cut.sqlite-wal'), '')
    const address = new URL(h.conductor.url).host
    await h.conductor.stop()
    await h.startConductor(address)
    expect(existsSync(cut)).toBe(false)
    expect(h.conductor.store.backupRuns(1)[0]).toMatchObject({
      id: 'bak_cut',
      state: 'failed',
      error: 'stopped with the conductor',
    })
    expect(readdirSync(dataDir).filter((name) => name.startsWith('backup-'))).toEqual([])
    // That run was never told, so the next real failure still is.
    h.surface.sent.length = 0
    rmSync(target, { recursive: true, force: true })
    writeFileSync(target, 'not a directory')
    await h.conductor.commands.run('backup now', CLI)
    await h.heard(/^Backup failed: /)
    rmSync(target, { force: true })
  })

  it('fails at once on a target under /proc, without freezing the conductor', async () => {
    if (process.platform !== 'linux') return
    await start({ kind: 'path', path: '/proc/fleetmind-no-such-dir/backups' })
    await h.conductor.commands.run('backup init', CLI)
    expect(await h.conductor.commands.run('backup now', CLI)).toMatch(/ENOENT|EACCES|EPERM/)
  })

  it('mirrors the shared notes to a git repository with each backup', async () => {
    const target = join(tmpdir(), `fm-backups-m-${process.pid}-${Date.now()}`)
    const remote = join(tmpdir(), `fm-mirror-${process.pid}-${Date.now()}.git`)
    execFileSync('git', ['init', '-q', '--bare', remote])
    await start({ kind: 'path', path: target }, { context: { mirror: { remote } } })
    await h.conductor.commands.run('backup init', CLI)
    await fill()
    await h.conductor.commands.run('backup now', CLI)
    expect(
      h.conductor.store
        .auditRows({ action: 'context.mirror_failed', limit: 5 })
        .map((r) => r.detail_json),
    ).toEqual([])
    const tree = execFileSync(
      'git',
      ['--git-dir', remote, 'ls-tree', '-r', '--name-only', 'main'],
      {
        encoding: 'utf8',
      },
    )
    expect(tree).toMatch(/handoffs\/.*\.md/)
    // Unchanged notes make no new commit.
    await h.conductor.commands.run('backup now', CLI)
    expect(
      execFileSync('git', ['--git-dir', remote, 'rev-list', '--count', 'main'], {
        encoding: 'utf8',
      }).trim(),
    ).toBe('1')
    expect(
      h.conductor.store
        .auditRows({ action: 'context.mirror_failed', limit: 5 })
        .map((r) => r.detail_json),
    ).toEqual([])
    expect(h.conductor.store.auditRows({ action: 'context.mirrored', limit: 5 })).toHaveLength(1)
    rmSync(remote, { recursive: true, force: true })
    rmSync(target, { recursive: true, force: true })
  })

  it('does not mirror the notes onto the branch that holds the backups', async () => {
    const remote = join(tmpdir(), `fm-same-${process.pid}-${Date.now()}.git`)
    execFileSync('git', ['init', '-q', '--bare', remote])
    await start(
      { kind: 'git', remote, branch: 'main' },
      { context: { mirror: { remote, branch: 'main' } } },
    )
    await h.conductor.commands.run('backup init', CLI)
    await fill()
    await h.conductor.commands.run('backup now', CLI)
    const tree = execFileSync(
      'git',
      ['--git-dir', remote, 'ls-tree', '-r', '--name-only', 'main'],
      {
        encoding: 'utf8',
      },
    )
    expect(tree).toMatch(/fleetmind-.*\.fmbak/)
    expect(
      h.conductor.store
        .auditRows({ action: 'context.mirror_failed', limit: 5 })
        .map((r) => JSON.parse(r.detail_json as string).error),
    ).toEqual([expect.stringMatching(/another branch/)])
    rmSync(remote, { recursive: true, force: true })
  })

  it('runs on schedule once a day, only with a target and a recovery key', async () => {
    const target = join(tmpdir(), `fm-backups-s-${process.pid}-${Date.now()}`)
    await start({ kind: 'path', path: target })
    const { backups } = h.conductor
    await h.conductor.commands.run('set backup.schedule 00:00', CLI)
    await backups.tick()
    expect(existsSync(target)).toBe(false) // no recovery key yet
    await h.conductor.commands.run('backup init', CLI)
    // Not while the master moves: the new conductor takes over the schedule and the target.
    h.conductor.moves.frozen = true
    await backups.tick()
    expect(existsSync(target)).toBe(false)
    h.conductor.moves.frozen = false
    await backups.tick()
    await backups.tick()
    expect(readdirSync(target)).toHaveLength(1)
    h.advance(86_400_000)
    await backups.tick()
    expect(readdirSync(target)).toHaveLength(2)
    rmSync(target, { recursive: true, force: true })

    // A scheduled run that failed is tried again an hour later, not the next day.
    h.advance(86_400_000)
    writeFileSync(target, 'not a directory')
    await backups.tick()
    rmSync(target, { force: true })
    await backups.tick()
    expect(existsSync(target)).toBe(false)
    h.advance(61 * 60_000)
    await backups.tick()
    expect(readdirSync(target)).toHaveLength(1)
    rmSync(target, { recursive: true, force: true })
  })
})

describe('S3 request signing', () => {
  it('matches the published signature version 4 example', () => {
    // The GET Object example of the S3 signature version 4 documentation.
    const headers = signV4({
      method: 'GET',
      host: 'examplebucket.s3.amazonaws.com',
      path: '/test.txt',
      query: '',
      headers: { range: 'bytes=0-9' },
      body: Buffer.alloc(0),
      region: 'us-east-1',
      accessKeyId: ['AKIAIOSFODNN7', 'EXAMPLE'].join(''),
      secretAccessKey: ['wJalrXUtnFEMI/K7MDENG/bPxRfiCY', 'EXAMPLEKEY'].join(''),
      date: new Date('2013-05-24T00:00:00Z'),
    })
    expect(headers.authorization).toBe(
      `AWS4-HMAC-SHA256 Credential=${['AKIAIOSFODNN7', 'EXAMPLE'].join('')}/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41`,
    )
  })
})

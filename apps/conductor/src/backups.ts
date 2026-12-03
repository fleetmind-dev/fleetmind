import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import {
  fingerprint,
  keyPairFromSeed,
  type Logger,
  newId,
  openSealed,
  openSealedBytes,
  safeEqual,
  sealBytes,
  sha256Hex,
} from '@fleetmind/core'
import {
  ARCHIVE,
  type BackupTarget,
  mirrorToGit,
  openTarget,
  type TargetSpec,
} from './backup-targets.js'
import type { Chat } from './chat.js'
import { type Config, todayAt } from './config.js'
import { digestOf, type MoveDigest, packMove, sameDigest, unpackBundle } from './move-files.js'
import type { Settings } from './settings.js'
import { Store } from './store.js'
import type { FileVault } from './vault.js'

/** Where the conductor keeps the public half of the recovery key: never the key itself. */
const RECIPIENT = '_internal/backup-recipient'
/**
 * Format 2: this line, the header line, then the sealed bytes. Format 1 (`FMBAK1`) carried them
 * as text, with the bundle in base64 inside JSON; it is still read.
 */
const MAGIC = 'FMBAK2'
const MAGIC_V1 = 'FMBAK1'
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ' // Crockford base32: no I, L, O, U

/** A new recovery key (PLAN 5.21): 32 random bytes, shown once as groups of base32. */
export function newRecoveryKey(): { text: string; pub: string } {
  const bytes = randomBytes(32)
  let bits = ''
  for (const byte of bytes) bits += byte.toString(2).padStart(8, '0')
  bits = bits.padEnd(Math.ceil(bits.length / 5) * 5, '0')
  let text = ''
  for (let i = 0; i < bits.length; i += 5)
    text += ALPHABET[Number.parseInt(bits.slice(i, i + 5), 2)]
  return { text: text.match(/.{1,4}/g)?.join('-') ?? text, pub: recoveryPair(bytes).pub }
}

/** Reads a recovery key as typed: case, spaces and dashes do not matter. */
export function parseRecoveryKey(text: string): Buffer {
  const clean = text.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1')
  if (clean.length !== 52 || [...clean].some((c) => !ALPHABET.includes(c))) {
    throw new Error('that is not a recovery key: 52 letters and digits in groups of four')
  }
  let bits = ''
  for (const c of clean) bits += ALPHABET.indexOf(c).toString(2).padStart(5, '0')
  const bytes = Buffer.alloc(32)
  for (let i = 0; i < 32; i++) bytes[i] = Number.parseInt(bits.slice(i * 8, i * 8 + 8), 2)
  return bytes
}

const recoveryPair = (bytes: Uint8Array) => keyPairFromSeed('x25519', bytes)

interface Header {
  format: typeof MAGIC | typeof MAGIC_V1
  created: string
  /** The conductor's identity, so the operator can tell installs apart. */
  conductor: string
  /** Fingerprint of the recovery key this archive is sealed to. */
  recipient: string
}

interface Inner {
  digest: MoveDigest
  /** The packed data directory, as moving the master packs it. */
  bundle: Buffer
}

/**
 * Seals a packed data directory to the recovery key's public half. Inside the seal: the digest
 * as one JSON line, then the bundle, gzipped. Nothing passes through a string, so the size of
 * the store is bounded by memory, not by the longest string the runtime allows.
 */
export function sealArchive(
  bundle: Buffer,
  digest: MoveDigest,
  meta: { recipientPub: string; conductorPub: string; created: Date },
): Buffer {
  const header: Header = {
    format: MAGIC,
    created: meta.created.toISOString(),
    conductor: fingerprint(meta.conductorPub).slice(0, 16),
    recipient: fingerprint(meta.recipientPub).slice(0, 16),
  }
  const line = JSON.stringify(header)
  const plain = gzipSync(Buffer.concat([Buffer.from(`${JSON.stringify(digest)}\n`), bundle]))
  return Buffer.concat([
    Buffer.from(`${MAGIC}\n${line}\n`),
    sealBytes(meta.recipientPub, plain, line),
  ])
}

/** Opens an archive with the recovery key. Throws on a wrong key or any change to it. */
export function openArchive(
  archive: Buffer,
  recoveryKey: string,
): { header: Header; inner: Inner } {
  const first = archive.indexOf(10)
  const second = first < 0 ? -1 : archive.indexOf(10, first + 1)
  const magic = archive.subarray(0, Math.max(first, 0)).toString('utf8')
  if ((magic !== MAGIC && magic !== MAGIC_V1) || second < 0) {
    throw new Error('not a Fleetmind backup archive')
  }
  const line = archive.subarray(first + 1, second).toString('utf8')
  const header = JSON.parse(line) as Header
  const pair = recoveryPair(parseRecoveryKey(recoveryKey))
  if (!safeEqual(header.recipient, fingerprint(pair.pub).slice(0, 16))) {
    throw new Error('this archive was sealed to another recovery key')
  }
  const sealed = archive.subarray(second + 1)
  let plain: Buffer
  try {
    plain =
      magic === MAGIC
        ? openSealedBytes(pair, sealed, line)
        : openSealed(pair, sealed.toString('utf8'), line)
  } catch {
    throw new Error('the archive does not open: it was changed or is damaged')
  }
  const inflated = gunzipSync(plain)
  if (magic === MAGIC_V1) {
    const v1 = JSON.parse(inflated.toString('utf8')) as { digest: MoveDigest; bundle: string }
    return { header, inner: { digest: v1.digest, bundle: Buffer.from(v1.bundle, 'base64') } }
  }
  const end = inflated.indexOf(10)
  const digest = JSON.parse(inflated.subarray(0, end).toString('utf8')) as MoveDigest
  return { header, inner: { digest, bundle: inflated.subarray(end + 1) } }
}

/**
 * Restores an archive into an empty data directory (PLAN 5.21): checks the digest of the store
 * that comes out against the one sealed in, and that the audit chain holds. Nothing is left in
 * `dir` when a check fails.
 */
export function restoreArchive(archive: Buffer, recoveryKey: string, dir: string) {
  const { header, inner } = openArchive(archive, recoveryKey)
  // Only an empty or new directory: on a failed check it is removed, so it must hold nothing else.
  if (existsSync(dir) && readdirSync(dir).length > 0) throw new Error(`${dir} is not empty`)
  let config: Config
  try {
    let dbPath: string
    ;({ dbPath, config } = unpackBundle(inner.bundle, dir))
    if (!sameDigest(digestOf(dbPath), inner.digest)) throw new Error('the restored store differs')
    const store = new Store(dbPath)
    try {
      const chain = store.verifyAudit()
      if (!chain.ok) throw new Error(`the audit chain breaks at row ${chain.brokenAt}`)
    } finally {
      store.close()
    }
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
  return { header, digest: inner.digest, config }
}

/**
 * Which archives retention keeps: the newest of each of the `daily` most recent days, then the
 * newest of each of the `weekly` most recent weeks before those days.
 */
export function toKeep(names: string[], keep: { daily: number; weekly: number }): Set<string> {
  const newest = [...names].sort().reverse()
  const kept = new Set<string>()
  const days = new Set<string>()
  const weeks = new Set<number>()
  const dailyWeeks = new Set<number>()
  for (const name of newest) {
    const day = /fleetmind-(\d{8})T/.exec(name)?.[1] as string
    if (days.has(day)) continue
    const date = Date.UTC(+day.slice(0, 4), +day.slice(4, 6) - 1, +day.slice(6, 8))
    // Weeks counted from a Monday, so every archive of one week gets the same number.
    const week = Math.floor((date - Date.UTC(1970, 0, 5)) / (7 * 86_400_000))
    if (days.size < keep.daily) {
      days.add(day)
      dailyWeeks.add(week)
      kept.add(name)
      continue
    }
    days.add(day)
    if (!dailyWeeks.has(week) && !weeks.has(week) && weeks.size < keep.weekly) {
      weeks.add(week)
      kept.add(name)
    }
  }
  return kept
}

export interface BackupDeps {
  store: Store
  files: FileVault
  config: Config
  settings: Settings
  chat: Chat
  log: Logger
  masterKey: Buffer
  conductorPub: string
  secret: (name: string) => Promise<string | undefined>
  /** Checked once a minute; tests drive `tick` themselves. */
  tickMs?: number
  /**
   * True while the master moves (5.19): the store is already copied, and the new conductor
   * backs up to the same target, so a run here would leave a stale archive that sorts newest.
   */
  frozen: () => boolean
}

const RETRY_FAILED_MS = 60 * 60_000
/** A test restore's directory in the data directory; moves and backups leave `backup-*` out. */
const RESTORE_TEST = 'backup-test-'

/** Encrypted backups of the conductor: on schedule, on demand, and test restores (PLAN 5.21). */
export class Backups {
  private timer?: NodeJS.Timeout
  private running?: Promise<unknown>

  constructor(private readonly deps: BackupDeps) {}

  start(): void {
    this.deps.store.settleBackupRuns()
    // A conductor killed during a test restore or a backup leaves its files behind.
    const data = this.deps.config.conductor.dataDir
    for (const name of existsSync(data) ? readdirSync(data) : []) {
      if (name.startsWith(RESTORE_TEST) || /^backup-bak_\w+\.sqlite(-wal|-shm)?$/.test(name))
        rmSync(join(data, name), { recursive: true, force: true })
    }
    const ms = this.deps.tickMs ?? 60_000
    if (ms > 0) this.timer = setInterval(() => void this.tick(), ms)
  }

  stop(): void {
    clearInterval(this.timer)
  }

  get target(): TargetSpec | undefined {
    return this.deps.settings.get<TargetSpec | undefined>('backup.target') ?? undefined
  }

  private open(): BackupTarget {
    const spec = this.target
    if (!spec) throw new Error('no backup target: set backup.target first')
    return openTarget(spec, this.deps.secret)
  }

  /** Makes a recovery key, keeps only its public half, and returns the key to show once. */
  initRecoveryKey(actor: string): string {
    const { text, pub } = newRecoveryKey()
    const replaced = this.deps.files.get(RECIPIENT) !== undefined
    this.deps.files.set(RECIPIENT, pub)
    this.deps.store.audit(actor, 'backup.recovery_key', null, {
      fingerprint: fingerprint(pub).slice(0, 16),
      replaced,
    })
    return text
  }

  get hasRecoveryKey(): boolean {
    return this.deps.files.get(RECIPIENT) !== undefined
  }

  /** One backup now. Runs one at a time; a second call waits for the first. */
  async run(actor: string): Promise<{ archive: string; bytes: number }> {
    while (this.running) await this.running.catch(() => {})
    const job = this.backup(actor)
    this.running = job
    try {
      return await job
    } finally {
      this.running = undefined
    }
  }

  private async backup(actor: string): Promise<{ archive: string; bytes: number }> {
    const { store, config } = this.deps
    const id = newId('bak')
    store.addBackupRun({ id, kind: 'backup', started_by: actor })
    const snapshot = join(config.conductor.dataDir, `backup-${id}.sqlite`)
    try {
      const recipient = this.deps.files.get(RECIPIENT)
      if (!recipient)
        throw new Error('no recovery key yet: run `fleetmind backup init` on the host')
      const target = this.open()
      await store.backup(snapshot)
      const digest = digestOf(snapshot)
      const bundle = packMove({
        moveId: id,
        dataDir: config.conductor.dataDir,
        snapshot,
        masterKey: this.deps.masterKey,
        config,
      })
      const now = new Date(store.now())
      const archive = sealArchive(bundle, digest, {
        recipientPub: recipient,
        conductorPub: this.deps.conductorPub,
        created: now,
      })
      const stamp = now
        .toISOString()
        .replace(/[-:]/g, '')
        .replace(/\.\d{3}/, '')
      const name = `fleetmind-${stamp}-${randomBytes(4).toString('hex')}.fmbak`
      await target.put(name, archive)
      const all = await target.list()
      const keep = toKeep(all, this.deps.settings.get('backup.keep'))
      const pruned = all.filter((n) => !keep.has(n) && n !== name)
      await target.remove(pruned)
      store.finishBackupRun(id, { state: 'ok', archive: name, bytes: archive.length })
      store.audit(actor, 'backup.done', name, {
        bytes: archive.length,
        sha256: sha256Hex(archive),
        pruned: pruned.length,
      })
      await this.mirror(actor)
      return { archive: name, bytes: archive.length }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      store.finishBackupRun(id, { state: 'failed', error: message })
      store.audit(actor, 'backup.failed', null, { error: message })
      this.deps.log.warn('backup failed', { err: error })
      // Once per run of failures: the first failure after a success, or ever, is told.
      const previous = store.lastFinishedBackup(id)
      if (!previous || previous.state === 'ok') {
        this.deps.chat.notify(`Backup failed: ${message}`, `backup-failed:${id}`)
      }
      throw error
    } finally {
      rmSync(snapshot, { force: true })
    }
  }

  /** The shared notes to the operator's git repository, when `context.mirror` is set. */
  private async mirror(actor: string): Promise<void> {
    const mirror = this.deps.config.context.mirror
    if (!mirror) return
    const target = this.target
    // The mirror replaces every file on its branch: on the backup branch it would delete the
    // archives it sits beside.
    if (
      target?.kind === 'git' &&
      target.remote === mirror.remote &&
      target.branch === mirror.branch
    ) {
      this.deps.store.audit(actor, 'context.mirror_failed', null, {
        error: 'context.mirror uses the backup branch; give it another branch',
      })
      return
    }
    try {
      const changed = await mirrorToGit(
        join(this.deps.config.conductor.dataDir, 'context'),
        mirror.remote,
        mirror.branch,
      )
      if (changed) this.deps.store.audit(actor, 'context.mirrored', null, { branch: mirror.branch })
    } catch (error) {
      // The backup itself is done; the mirror is a convenience and says so in the log and audit.
      this.deps.log.warn('context mirror failed', { err: error })
      this.deps.store.audit(actor, 'context.mirror_failed', null, {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  /**
   * Test restore: opens the newest archive with the recovery key into a temporary directory,
   * checks it, and deletes it. The key is used for this call only and kept nowhere.
   */
  async test(actor: string, recoveryKey: string): Promise<{ archive: string; tables: number }> {
    const { store } = this.deps
    const id = newId('bak')
    store.addBackupRun({ id, kind: 'test', started_by: actor })
    // Beside the data it copies, not in a shared temporary directory: what a crash leaves is
    // swept at the next start.
    const dir = mkdtempSync(join(this.deps.config.conductor.dataDir, RESTORE_TEST))
    try {
      const target = this.open()
      const name = (await target.list()).at(-1)
      if (!name) throw new Error('there is no archive at the target yet')
      const restored = restoreArchive(await target.get(name), recoveryKey, join(dir, 'data'))
      store.finishBackupRun(id, { state: 'ok', archive: name })
      store.audit(actor, 'backup.tested', name, { ok: true })
      return { archive: name, tables: Object.keys(restored.digest.tables).length }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      store.finishBackupRun(id, { state: 'failed', error: message })
      store.audit(actor, 'backup.tested', null, { ok: false, error: message })
      throw error
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  status() {
    const runs = this.deps.store.backupRuns(50)
    const backups = runs.filter((row) => row.kind === 'backup')
    return {
      target: this.target?.kind ?? null,
      recoveryKey: this.hasRecoveryKey,
      schedule: this.deps.settings.get<string>('backup.schedule'),
      lastSuccess: backups.find((row) => row.state === 'ok') ?? null,
      lastRun: backups[0] ?? null,
      lastTest: runs.find((row) => row.kind === 'test') ?? null,
    }
  }

  /** The scheduled run: once a day after `backup.schedule`, when a target and key are set. */
  async tick(): Promise<void> {
    if (!this.target || !this.hasRecoveryKey || this.running || this.deps.frozen()) return
    const now = this.deps.store.now()
    const due = todayAt(now, this.deps.settings.get<string>('backup.schedule'))
    if (now < due) return
    const today = this.deps.store
      .backupRuns(10)
      .filter((row) => row.kind === 'backup' && row.started_at >= due)
    // A failed one is tried again an hour later, not tomorrow.
    if (today.some((row) => row.state !== 'failed' || row.started_at > now - RETRY_FAILED_MS)) {
      return
    }
    await this.run('schedule').catch(() => {})
  }
}

/** Every archive at a target, oldest first. For `fleetmind restore`. */
export const listArchives = async (spec: TargetSpec, secret: BackupDeps['secret']) =>
  (await openTarget(spec, secret).list()).filter((name) => ARCHIVE.test(name))

export const fetchArchive = (spec: TargetSpec, secret: BackupDeps['secret'], name: string) =>
  openTarget(spec, secret).get(name)

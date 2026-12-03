import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { generateKeyPair, type KeyPair, signDetached, verifyDetached } from '@fleetmind/core'
import Database from 'better-sqlite3'
import type { Config } from './config.js'
import { policyMessage } from './policies.js'
import { Store } from './store.js'
import { FileVault } from './vault.js'

export const CONDUCTOR_VERSION = '0.1.0'

/** What both ends of a move compare (PLAN 5.19, step 4): rows per table and the audit head. */
export interface MoveDigest {
  tables: Record<string, number>
  auditHead: string
}

/** Files of the data directory that are not part of a move: the live store, sockets, the key. */
const SKIP =
  /^(fleetmind\.sqlite(-wal|-shm|-journal)?|admin\.sock|vault\.key|move-.*|backup-.*|config\.yaml|received\.json)$/

export function digestOf(dbPath: string): MoveDigest {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true })
  try {
    const names = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' ORDER BY name",
      )
      .all() as { name: string }[]
    const tables: Record<string, number> = {}
    for (const { name } of names) {
      tables[name] = (db.prepare(`SELECT count(*) AS n FROM "${name}"`).get() as { n: number }).n
    }
    const head = db.prepare('SELECT hash FROM audit ORDER BY id DESC LIMIT 1').get() as
      | { hash: string }
      | undefined
    return { tables, auditHead: head?.hash ?? '' }
  } finally {
    db.close()
  }
}

export const sameDigest = (a: MoveDigest, b: MoveDigest): boolean =>
  a.auditHead === b.auditHead && JSON.stringify(a.tables) === JSON.stringify(b.tables)

/** What a bundle carries besides the files. */
interface BundleMeta {
  moveId: string
  masterKey: string
  config: unknown
  /** A move: the old conductor's public key, which stays behind with its private half. */
  oldSignPub?: string
}

/** A bundle read back: the files by path relative to the data directory (always `/`). */
export interface Bundle extends BundleMeta {
  files: [string, Buffer][]
  store: Buffer
}

/**
 * Format 2: this line, one JSON line with the metadata and each file's size, then the files and
 * the store as raw bytes. Format 1 was one JSON object with every file in base64; its strings
 * capped the store at about 300 MB, and it is still read for older backups.
 */
const BUNDLE_MAGIC = 'FMBUNDLE2\n'

function walk(root: string, dir = root, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    const stat = statSync(path, { throwIfNoEntry: false })
    if (!stat) continue
    if (dir === root && SKIP.test(name)) continue
    if (stat.isDirectory()) walk(root, path, out)
    else if (stat.isFile()) out.push(path)
  }
  return out
}

/** Everything a conductor needs to run elsewhere, as one buffer. Sealed by the caller. */
export function packMove(options: {
  moveId: string
  dataDir: string
  snapshot: string
  masterKey: Buffer
  config: Config
  /** Moving the master: leave the signing key out of the vault copy and send only its public half. */
  oldSignPub?: string
}): Buffer {
  const names: [string, number][] = []
  const parts: Buffer[] = []
  for (const path of walk(options.dataDir)) {
    const name = relative(options.dataDir, path).split(sep).join('/')
    let data = readFileSync(path)
    if (options.oldSignPub && name === 'vault.json') {
      const vault = JSON.parse(data.toString('utf8')) as { entries?: Record<string, string> }
      delete vault.entries?.['_internal/identity']
      data = Buffer.from(JSON.stringify(vault))
    }
    names.push([name, data.length])
    parts.push(data)
  }
  const store = readFileSync(options.snapshot)
  const head = {
    moveId: options.moveId,
    masterKey: options.masterKey.toString('base64'),
    config: options.config,
    ...(options.oldSignPub ? { oldSignPub: options.oldSignPub } : {}),
    files: names,
    store: store.length,
  }
  return Buffer.concat([Buffer.from(`${BUNDLE_MAGIC}${JSON.stringify(head)}\n`), ...parts, store])
}

/** Reads a bundle of either format. Throws on anything that does not add up. */
export function readBundle(packed: Buffer): Bundle {
  if (packed.subarray(0, BUNDLE_MAGIC.length).toString('utf8') !== BUNDLE_MAGIC) {
    const v1 = JSON.parse(packed.toString('utf8')) as BundleMeta & {
      v: number
      files: Record<string, string>
      store: string
    }
    if (v1.v !== 1) throw new Error('unknown bundle format')
    const { v: _, files, store, ...meta } = v1
    return {
      ...meta,
      files: Object.entries(files).map(([name, data]) => [name, Buffer.from(data, 'base64')]),
      store: Buffer.from(store, 'base64'),
    }
  }
  const end = packed.indexOf(10, BUNDLE_MAGIC.length)
  if (end < 0) throw new Error('unknown bundle format')
  const {
    files: sizes,
    store: storeSize,
    ...meta
  } = JSON.parse(packed.subarray(BUNDLE_MAGIC.length, end).toString('utf8')) as BundleMeta & {
    files: [string, number][]
    store: number
  }
  let at = end + 1
  const take = (size: number) => {
    if (!Number.isSafeInteger(size) || size < 0 || at + size > packed.length) {
      throw new Error('the bundle is cut short')
    }
    at += size
    return packed.subarray(at - size, at)
  }
  const files = sizes.map(([name, size]): [string, Buffer] => [name, take(size)])
  const store = take(storeSize)
  if (at !== packed.length) throw new Error('the bundle has trailing bytes')
  return { ...meta, files, store }
}

/**
 * Writes a packed bundle into an empty data directory: its files, the store and the vault key.
 * Shared by moving the master (5.19) and restoring a backup (5.21).
 */
export function unpackBundle(
  packed: Buffer | Bundle,
  dir: string,
): { dbPath: string; masterKey: Buffer; config: Config } {
  const bundle = Buffer.isBuffer(packed) ? readBundle(packed) : packed
  if (existsSync(join(dir, 'fleetmind.sqlite'))) {
    throw new Error(`${dir} already holds a conductor`)
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const [name, data] of bundle.files) {
    if (name.split('/').includes('..') || name.startsWith('/')) throw new Error('bad path')
    const path = join(dir, ...name.split('/'))
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, data, { mode: 0o600 })
  }
  const dbPath = join(dir, 'fleetmind.sqlite')
  writeFileSync(dbPath, bundle.store, { mode: 0o600 })
  writeFileSync(join(dir, 'vault.key'), `${bundle.masterKey}\n`, { mode: 0o600 })
  return {
    dbPath,
    masterKey: Buffer.from(bundle.masterKey, 'base64'),
    config: bundle.config as Config,
  }
}

/** The message the new conductor signs over its digest, so the old one knows who answered. */
export const digestMessage = (moveId: string, digest: MoveDigest, signPub: string): string =>
  JSON.stringify(['fleetmind-move-v1', moveId, digest, signPub])

export interface Received {
  digest: MoveDigest
  signPub: string
  sig: string
}

/**
 * `fleetmind transfer-receive`, run on the target machine: unpacks the bundle into a new data
 * directory, checks it (audit chain, vault), makes a new conductor key, re-signs the node
 * policies with it and writes the configuration for the new URL. The digest it returns is of
 * the store as it arrived, before the new key touched it.
 */
export function receiveMove(options: {
  bundle: string
  dir: string
  url: string
  listen?: string
  moveId: string
}): Received {
  const bundle = readBundle(readFileSync(options.bundle))
  if (bundle.moveId !== options.moveId) throw new Error('not this move')
  const dir = options.dir
  // Only an empty or new directory: on a failed check it is removed, so it must hold nothing else.
  if (existsSync(dir) && readdirSync(dir).length > 0) throw new Error(`${dir} is not empty`)
  try {
    return received(bundle, dir, options)
  } catch (error) {
    // The copy holds the vault key: it does not stay, and the machine can take a later move.
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
}

function received(
  bundle: Bundle,
  dir: string,
  options: { url: string; listen?: string; moveId: string },
): Received {
  // Written before any file of the copy: a receive killed half way (a timeout) leaves a store
  // and a vault key that are still the move's to discard.
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, 'received.json'), JSON.stringify({ moveId: options.moveId }), {
    mode: 0o600,
  })
  const { dbPath, masterKey } = unpackBundle(bundle, dir)

  const digest = digestOf(dbPath)
  // Every vault entry opens with the key that came along, or the move stops here.
  const vault = new FileVault(join(dir, 'vault.json'), masterKey)
  for (const name of vault.list()) vault.get(name)
  const oldPub =
    bundle.oldSignPub ??
    (JSON.parse(vault.get('_internal/identity') ?? 'null') as KeyPair | null)?.pub
  if (!oldPub) throw new Error('the snapshot has no conductor identity')

  const store = new Store(dbPath)
  try {
    const chain = store.verifyAudit()
    if (!chain.ok) throw new Error(`the audit chain breaks at row ${chain.brokenAt}`)
    // The copy was taken mid-move: here that move is over, or no later move could start.
    store.setMove(options.moveId, {
      state: 'done',
      finished_at: store.now(),
      note: 'received here',
    })
    // A new key for the new conductor; the old one never leaves the old machine's vault.
    const identity = generateKeyPair('ed25519')
    const db = new Database(dbPath)
    try {
      const rows = db
        .prepare('SELECT id, node_id, version, body_json, signature FROM node_policies')
        .all() as {
        id: string
        node_id: string
        version: number
        body_json: string
        signature: string
      }[]
      const update = db.prepare('UPDATE node_policies SET signature = ? WHERE id = ?')
      for (const row of rows) {
        const message = policyMessage(row.node_id, row.version, row.body_json)
        // A policy the old key did not sign stays unsigned here too: it will not verify.
        if (!verifyDetached(oldPub, message, row.signature)) continue
        update.run(signDetached(identity.priv, message), row.id)
      }
    } finally {
      db.close()
    }
    vault.set('_internal/identity', JSON.stringify(identity))
    const config = bundle.config as Config
    const next = {
      ...config,
      conductor: {
        ...config.conductor,
        publicUrl: options.url,
        dataDir: dir,
        ...(options.listen ? { listen: options.listen } : {}),
      },
      vault: { ...config.vault, masterKeyFile: join(dir, 'vault.key'), masterKeyCommand: '' },
    }
    // JSON is YAML: the configuration loader reads it as it is.
    writeFileSync(join(dir, 'config.yaml'), JSON.stringify(next, null, 2), { mode: 0o600 })
    // Nodes prove their move against this key, never against a key they name themselves.
    store.kvSet('move.oldSignPub', oldPub)
    store.audit('conductor', 'conductor.received', null, {
      move: options.moveId,
      url: options.url,
      signPub: identity.pub,
      oldSignPub: oldPub,
    })
    return {
      digest,
      signPub: identity.pub,
      sig: signDetached(identity.priv, digestMessage(options.moveId, digest, identity.pub)),
    }
  } finally {
    store.close()
  }
}

/** The data a retired conductor must not keep (PLAN 5.19, step 6). */
export const RETIRED = ['fleetmind.sqlite', 'fleetmind.sqlite-wal', 'fleetmind.sqlite-shm']

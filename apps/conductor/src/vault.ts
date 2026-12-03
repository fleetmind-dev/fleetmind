import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { decrypt, encrypt, type Logger } from '@fleetmind/core'
import type { Config } from './config.js'

function parseKey(text: string, source: string): Buffer {
  const key = Buffer.from(text.trim(), 'base64')
  if (key.length !== 32) throw new Error(`vault master key from ${source} must be 32 bytes, base64`)
  return key
}

/**
 * The vault master key comes from an env var, a key file or a command (OS keyring, secrets
 * manager). With none configured, a key file is created in the data directory on first start.
 */
export function resolveMasterKey(
  config: Config,
  env: Record<string, string | undefined>,
  log?: Logger,
): Buffer {
  const fromEnv = env[config.vault.masterKeyEnv]
  if (fromEnv) return parseKey(fromEnv, `$${config.vault.masterKeyEnv}`)
  if (config.vault.masterKeyCommand) {
    const out = execFileSync('/bin/sh', ['-c', config.vault.masterKeyCommand], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    return parseKey(out, 'vault.masterKeyCommand')
  }
  const file = config.vault.masterKeyFile || join(config.conductor.dataDir, 'vault.key')
  if (!existsSync(file)) {
    if (config.vault.masterKeyFile) throw new Error(`vault key file ${file} does not exist`)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${randomBytes(32).toString('base64')}\n`, { mode: 0o600 })
    log?.warn('created a vault key file; keep it out of backups of the data directory', { file })
  }
  return parseKey(readFileSync(file, 'utf8'), file)
}

/** Encrypted name/value file: AES-256-GCM per entry, the name bound as associated data. */
export class FileVault {
  private entries: Record<string, string> = {}

  constructor(
    private readonly path: string,
    private readonly key: Buffer,
  ) {
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      this.entries = parsed.entries ?? {}
    }
  }

  get(name: string): string | undefined {
    const blob = this.entries[name]
    if (blob === undefined) return undefined
    try {
      return decrypt(this.key, Buffer.from(blob, 'base64'), name).toString('utf8')
    } catch {
      throw new Error(`vault entry ${name} cannot be decrypted: wrong master key or damaged file`)
    }
  }

  list(): string[] {
    return Object.keys(this.entries).sort()
  }

  set(name: string, value: string): void {
    this.entries[name] = encrypt(this.key, Buffer.from(value, 'utf8'), name).toString('base64')
    this.save()
  }

  delete(name: string): boolean {
    if (!(name in this.entries)) return false
    delete this.entries[name]
    this.save()
    return true
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true })
    const temp = `${this.path}.tmp`
    // Synced before the rename: after a power cut the vault (secrets and the conductor's
    // identity key) is the old or the new file, never an empty one.
    const fd = openSync(temp, 'w', 0o600)
    try {
      writeFileSync(fd, JSON.stringify({ v: 1, entries: this.entries }))
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    chmodSync(temp, 0o600)
    renameSync(temp, this.path)
  }
}

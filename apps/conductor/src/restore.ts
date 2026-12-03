import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { fetchArchive, listArchives, restoreArchive } from './backups.js'
import { Config } from './config.js'
import { Store } from './store.js'

/**
 * `fleetmind restore` on a fresh machine (PLAN 5.21): fetches an archive from the target, opens
 * it with the recovery key, rebuilds the data directory and writes a config.yaml for it. The
 * conductor keeps its old identity key, so nodes reconnect by themselves once it runs at the
 * old URL. S3 credentials are read from FLEETMIND_SECRET_<NAME> while restoring.
 */
export async function runRestore(options: {
  target: string
  dir: string
  archive?: string
  keyFile?: string
  /** For tests: the key without a file or a prompt. */
  key?: string
  env?: Record<string, string | undefined>
}): Promise<string> {
  if (!options.target || !options.dir) {
    throw new Error(
      'restore needs --target \'{"kind":"path","path":"/mnt/backups"}\' and --dir <data dir>',
    )
  }
  const env = options.env ?? process.env
  const spec = Config.shape.backup.parse({ target: JSON.parse(options.target) }).target
  if (!spec) throw new Error('no target')
  const secret = async (name: string) => env[`FLEETMIND_SECRET_${name}`]
  const names = await listArchives(spec, secret)
  const name = options.archive ?? names.at(-1)
  if (!name || !names.includes(name))
    throw new Error(`no such archive at the target: ${name ?? '(none)'}`)
  const key = options.key ?? (options.keyFile ? readFileSync(options.keyFile, 'utf8') : await ask())
  const dir = resolve(options.dir)
  const archive = await fetchArchive(spec, secret, name)
  const { header, config } = restoreArchive(archive, key, dir)
  // The run that made this archive was still running in its snapshot.
  const store = new Store(join(dir, 'fleetmind.sqlite'))
  try {
    store.settleBackupRuns({ archive: name, bytes: archive.length })
  } finally {
    store.close()
  }
  writeRestoredConfig(dir, config)
  return `Restored ${name} (made ${header.created}) into ${dir}. Start it with: fleetmind serve --config ${join(dir, 'config.yaml')}`
}

/** Reads the recovery key without echoing it, so it stays out of the screen and scrollback. */
async function ask(): Promise<string> {
  process.stderr.write('Recovery key: ')
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() })
  const rl = createInterface({ input: process.stdin, output: silent, terminal: true })
  try {
    return await rl.question('')
  } finally {
    rl.close()
    process.stderr.write('\n')
  }
}

/** The configuration a restored data directory runs with: the old one, pointed at `dir`. */
export function writeRestoredConfig(dir: string, config: Config): void {
  const next = {
    ...config,
    conductor: { ...config.conductor, dataDir: dir },
    vault: { ...config.vault, masterKeyFile: join(dir, 'vault.key'), masterKeyCommand: '' },
  }
  // JSON is YAML: the configuration loader reads it as it is.
  writeFileSync(join(dir, 'config.yaml'), JSON.stringify(next, null, 2), { mode: 0o600 })
}

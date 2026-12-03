import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { Config } from '../src/config.js'
import { packMove, receiveMove } from '../src/move-files.js'

/** Each file the receive writes into the target, and whether the move's marker was there. */
const writes = vi.hoisted(() => ({ dir: '', seen: [] as [string, boolean][] }))

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  const writeFileSync: typeof fs.writeFileSync = (path, ...rest) => {
    const file = String(path)
    if (writes.dir && file.startsWith(writes.dir) && basename(file) !== 'received.json') {
      writes.seen.push([basename(file), fs.existsSync(join(dirname(file), 'received.json'))])
    }
    return fs.writeFileSync(path, ...rest)
  }
  return { ...fs, writeFileSync, default: { ...fs, writeFileSync } }
})

const tmp = mkdtempSync(join(tmpdir(), 'fm-receive-'))
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

it('the move marker is on the target before any file of the copy (acceptance 23)', () => {
  // A receive killed half way (the node's timeout) must leave a copy the rollback can find.
  const data = join(tmp, 'data')
  mkdirSync(data)
  writeFileSync(join(data, 'vault.json'), '{}')
  writeFileSync(join(tmp, 'snapshot'), 'not a store')
  const bundle = join(tmp, 'bundle')
  writeFileSync(
    bundle,
    packMove({
      moveId: 'mov_test',
      dataDir: data,
      snapshot: join(tmp, 'snapshot'),
      masterKey: Buffer.alloc(32),
      config: {} as Config,
    }),
  )
  writes.dir = join(tmp, 'received')
  expect(() =>
    receiveMove({ bundle, dir: writes.dir, url: 'http://127.0.0.1:1', moveId: 'mov_test' }),
  ).toThrow()
  expect(writes.seen.map(([name]) => name)).toEqual(['vault.json', 'fleetmind.sqlite', 'vault.key'])
  expect(writes.seen.every(([, marked]) => marked)).toBe(true)
})

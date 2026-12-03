import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, expect, it } from 'vitest'
import { Store } from '../src/store.js'

let dir: string | undefined
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

it('refuses a store a newer release migrated, and leaves it as it was', () => {
  dir = mkdtempSync(join(tmpdir(), 'fm-store-'))
  const path = join(dir, 'fleetmind.sqlite')
  const first = new Store(path)
  first.audit('test', 'kept', null)
  first.db
    .prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)')
    .run('999_from_the_future.sql', 1)
  first.close()

  expect(() => new Store(path)).toThrow(/newer Fleetmind \(migration 999_from_the_future\.sql\)/)

  // Not touched: once the newer marker is gone the same file opens with its rows.
  const raw = new Database(path)
  raw.prepare("DELETE FROM schema_migrations WHERE name = '999_from_the_future.sql'").run()
  raw.close()
  const again = new Store(path)
  expect(again.db.prepare("SELECT count(*) AS n FROM audit WHERE action = 'kept'").get()).toEqual({
    n: 1,
  })
  again.close()
})

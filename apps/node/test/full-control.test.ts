import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { disableFullControl, enableFullControl } from '../src/full-control.js'

let dir = ''
afterEach(() => {
  if (!dir) return
  chmodSync(join(dir, 'locked'), 0o700)
  rmSync(dir, { recursive: true, force: true })
})

describe('turning full control off on the node', () => {
  it.skipIf(process.getuid?.() === 0)(
    'never asks root to remove a file outside /etc/sudoers.d, whatever the marker says',
    () => {
      dir = mkdtempSync(join(tmpdir(), 'fleetmind-full-control-'))
      // A file the node's user cannot remove; only root could.
      const locked = join(dir, 'locked')
      mkdirSync(locked)
      const target = join(locked, 'important')
      writeFileSync(target, 'keep me')
      chmodSync(locked, 0o500)
      enableFullControl(dir, target)

      expect(() => disableFullControl(dir)).toThrow()
      expect(existsSync(target)).toBe(true)
    },
  )
})

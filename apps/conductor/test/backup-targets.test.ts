import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openTarget } from '../src/backup-targets.js'

/** The git backup target (PLAN 5.21) against a local bare repository. */

const NAME = 'fleetmind-20260101T000000Z-0123abcd.fmbak'
const noSecret = async () => undefined
let dir: string
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('git backup target', () => {
  it('reads a remote with no branch yet as empty, then holds what it is given', async () => {
    dir = mkdtempSync(join(tmpdir(), 'fm-git-target-'))
    const remote = join(dir, 'remote.git')
    execFileSync('git', ['init', '-q', '--bare', remote])
    const target = openTarget({ kind: 'git', remote, branch: 'backups' }, noSecret)
    expect(await target.list()).toEqual([])
    await target.put(NAME, Buffer.from('ciphertext'))
    expect(await target.list()).toEqual([NAME])
    expect(String(await target.get(NAME))).toBe('ciphertext')
    await target.remove([NAME])
    expect(await target.list()).toEqual([])
  })

  it('fails on a remote it cannot reach instead of reporting no archives', async () => {
    dir = mkdtempSync(join(tmpdir(), 'fm-git-target-'))
    const remote = join(dir, 'missing.git')
    const target = openTarget({ kind: 'git', remote, branch: 'backups' }, noSecret)
    await expect(target.list()).rejects.toThrow()
    await expect(target.get(NAME)).rejects.toThrow()
  })
})

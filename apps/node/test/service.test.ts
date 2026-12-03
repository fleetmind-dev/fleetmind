import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { enableFullControl } from '../src/full-control.js'
import { uninstall } from '../src/service.js'

let dir = ''
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('fleetmind-node uninstall', () => {
  it('removes the full-control sudoers drop-in before it deletes the marker that names it', () => {
    dir = mkdtempSync(join(tmpdir(), 'fleetmind-uninstall-'))
    const state = join(dir, 'install', 'node')
    mkdirSync(state, { recursive: true })
    writeFileSync(join(state, 'node.json'), '{}')
    // Stands in for /etc/sudoers.d/fleetmind-node, which grants passwordless root.
    const sudoers = join(dir, 'fleetmind-node')
    writeFileSync(sudoers, 'operator ALL=(ALL) NOPASSWD: ALL\n')
    enableFullControl(state, sudoers)

    const done = uninstall(state)

    expect(existsSync(sudoers)).toBe(false)
    expect(existsSync(state)).toBe(false)
    expect(done).toContain(`removed the full-control sudoers drop-in ${sudoers}`)
  })
})

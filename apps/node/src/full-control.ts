import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Full control (PLAN 5.26): the installer was run with `--full-control` on this machine. The
 * marker tells the conductor, which asks the operator to approve the `full-control` policy;
 * nothing widens here by itself. `sudoers` is the drop-in the installer wrote, removed again
 * when full control is turned off.
 */
export interface FullControl {
  enabled: boolean
  sudoers?: string
  at: number
}

const file = (dir: string) => join(dir, 'full-control.json')

export function readFullControl(dir: string): FullControl | undefined {
  if (!existsSync(file(dir))) return undefined
  try {
    return JSON.parse(readFileSync(file(dir), 'utf8')) as FullControl
  } catch {
    return undefined
  }
}

export function enableFullControl(dir: string, sudoers?: string): FullControl {
  const marker = { enabled: true, ...(sudoers ? { sudoers } : {}), at: Date.now() }
  writeFileSync(file(dir), JSON.stringify(marker), { mode: 0o600 })
  return marker
}

/**
 * Back to a normal machine: the drop-in goes (with the passwordless elevation it granted, so
 * `sudo -n` works for this one removal) and the marker with it. Returns what was removed.
 */
export function disableFullControl(dir: string): { sudoers?: string } {
  const marker = readFullControl(dir)
  const sudoers = marker?.sudoers
  if (sudoers && existsSync(sudoers)) {
    try {
      rmSync(sudoers, { force: true })
    } catch (error) {
      // Root only ever removes the installer's drop-in, whatever the marker file says.
      if (!/^\/etc\/sudoers\.d\/[\w.-]+$/.test(sudoers)) throw error
      execFileSync('sudo', ['-n', 'rm', '-f', '--', sudoers], { stdio: 'ignore' })
    }
  }
  rmSync(file(dir), { force: true })
  return sudoers ? { sudoers } : {}
}

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProviderAdapter } from '@fleetmind/adapter-sdk'
import { afterEach, expect, it } from 'vitest'
import { runLogin } from '../src/login.js'

let dir = ''
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

it('ends a sign-in whose helper holds its output open, and stops the helper', async () => {
  dir = mkdtempSync(join(tmpdir(), 'fleetmind-login-'))
  const pidFile = join(dir, 'helper.pid')
  // The provider's sign-in prints a link, leaves a helper on its output and waits.
  const script = `sleep 60 & echo $! > ${pidFile}; echo "Open https://example.com/device"; sleep 60`
  const adapter = {
    loginCommand: () => ({ argv: ['/bin/sh', '-c', script], env: {} }),
    checkProfile: async () => ({ loggedIn: false }),
  } as unknown as ProviderAdapter
  const reports: Array<{ state: string; link?: string; detail?: string }> = []
  const started = Date.now()
  await runLogin({
    adapter,
    profileDir: join(dir, 'profile'),
    path: process.env.PATH ?? '/usr/bin:/bin',
    report: (status) => reports.push(status),
    timeoutMs: 500,
  })
  expect(Date.now() - started).toBeLessThan(10_000)
  expect(reports[0]).toMatchObject({ state: 'pending', link: 'https://example.com/device' })
  expect(reports.at(-1)).toMatchObject({
    state: 'failed',
    detail: expect.stringContaining('in time'),
  })
  expect(existsSync(pidFile)).toBe(true)
  const helper = Number(readFileSync(pidFile, 'utf8'))
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(alive(helper)).toBe(false)
})

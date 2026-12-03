import { mkdirSync } from 'node:fs'
import { type ProviderAdapter, run, terminate } from '@fleetmind/adapter-sdk'
import type { NodeFrameOf } from '@fleetmind/protocol'

/** A sign-in nobody finishes is ended after this long. */
export const LOGIN_TIMEOUT_MS = 15 * 60_000
const OUTPUT_LIMIT = 64 * 1024

type Status = Omit<NodeFrameOf<'login.status'>, 't' | 'accountId'>

/** The first sign-in link and device code in what the provider's login printed. */
export function deviceHint(output: string): { link?: string; code?: string } {
  const link = /https:\/\/[^\s"'<>]{1,2040}/.exec(output)?.[0]?.replace(/[.,;:)]+$/, '')
  const code =
    /\bcode\b[^A-Za-z0-9]{1,20}([A-Za-z0-9]{4}-?[A-Za-z0-9]{4})\b/i.exec(output)?.[1] ??
    /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/.exec(output)?.[1]
  return { ...(link ? { link } : {}), ...(code ? { code } : {}) }
}

/**
 * Runs the provider's own sign-in (`loginCommand`) in the account's profile directory on this
 * node, with no terminal and a minimal environment, and reports how it goes: the device link
 * and code it prints, then whether the profile is signed in. The credential it creates stays
 * in the profile directory; nothing of it is sent.
 */
export async function runLogin(options: {
  adapter: ProviderAdapter
  profileDir: string
  path: string
  report: (status: Status) => void
  timeoutMs?: number
  /** Gets the function that types a code into the running sign-in (PLAN 5.24). */
  onInput?: (submit: (code: string) => boolean) => void
}): Promise<void> {
  const { adapter, profileDir, report } = options
  mkdirSync(profileDir, { recursive: true, mode: 0o700 })
  const { argv, env } = adapter.loginCommand(profileDir)
  // Own process group: a helper the sign-in left running (a browser opener, a callback server)
  // is stopped with it and cannot hold the pipes, and so the sign-in, open forever.
  const running = run(argv, {
    cwd: profileDir,
    env: { PATH: options.path, HOME: profileDir, LANG: 'C.UTF-8', ...env },
    keepInput: true,
  })
  const { child } = running
  // One code per sign-in: the operator pastes what the provider showed after authorizing.
  let typed = false
  options.onInput?.((code) => {
    if (typed || child.exitCode !== null || !child.stdin?.writable) return false
    typed = true
    running.write(`${code}\n`)
    return true
  })
  let output = ''
  let shown = ''
  const read = (chunk: Buffer) => {
    if (output.length < OUTPUT_LIMIT) output += chunk.toString('utf8')
    const hint = deviceHint(output)
    const key = `${hint.link ?? ''} ${hint.code ?? ''}`
    if (hint.link && key !== shown) {
      shown = key
      report({ state: 'pending', ...hint })
    }
  }
  child.stdout?.on('data', read)
  child.stderr?.on('data', read)
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    void terminate(running, 'kill')
  }, options.timeoutMs ?? LOGIN_TIMEOUT_MS)
  const exit = await running.exit
  clearTimeout(timer)
  // What the sign-in left in its group goes with it, signed in or not.
  await terminate(running, 'kill')
  const health = await adapter.checkProfile(profileDir).catch(() => ({ loggedIn: false }))
  if (health.loggedIn) return report({ state: 'signed_in' })
  report({
    state: 'failed',
    detail:
      timedOut || child.pid === undefined || exit.code === null
        ? 'the sign-in did not finish in time, or its command could not start'
        : `the sign-in ended (exit ${exit.code}) without signing in; if it needs a terminal, run fleetmind-node login on the node`,
  })
}

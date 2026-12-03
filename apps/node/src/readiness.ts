import { spawn } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, platform, userInfo } from 'node:os'
import { join } from 'node:path'
import type { ReadinessItem } from '@fleetmind/protocol'

/**
 * Machine readiness (PLAN 5.29): a machine is set up once. Three items, each checked from the
 * machine's own state and fixed by the same commands the installer runs.
 */

export type System = 'linux' | 'darwin' | 'wsl' | 'other'

/** What the checks read from the machine; a fake one in the tests. */
export interface Probe {
  system: System
  root: boolean
  user: string
  home: string
  /** The node's state directory. */
  dir: string
  /** WSL's distribution name, for the logon task. */
  distro?: string
  /** Async: a check must not stop the node's event loop (WSL's `.exe` calls take seconds). */
  run(argv: string[]): Promise<{ status: number | null; stdout: string }>
  exists(path: string): boolean
}

export function hostProbe(dir: string): Probe {
  const os = platform()
  let system: System = os === 'darwin' ? 'darwin' : os === 'linux' ? 'linux' : 'other'
  if (system === 'linux') {
    try {
      if (/microsoft/i.test(readFileSync('/proc/sys/kernel/osrelease', 'utf8'))) system = 'wsl'
    } catch {
      // No /proc: plain Linux as far as we can tell.
    }
  }
  const forced = process.env.FLEETMIND_OS
  if (forced === 'Linux') system = 'linux'
  else if (forced === 'Darwin') system = 'darwin'
  else if (forced === 'WSL') system = 'wsl'
  return {
    system,
    root: process.getuid?.() === 0,
    user: userInfo().username,
    home: homedir(),
    dir,
    distro: process.env.WSL_DISTRO_NAME,
    run(argv) {
      return new Promise((resolve) => {
        const child = spawn(argv[0] as string, argv.slice(1), {
          timeout: 10_000,
          stdio: ['ignore', 'pipe', 'ignore'],
        })
        let stdout = ''
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
          stdout += chunk
        })
        child.on('error', () => resolve({ status: null, stdout }))
        child.on('close', (status) => resolve({ status, stdout }))
      })
    },
    exists: existsSync,
  }
}

const SLEEP_TARGETS = ['sleep.target', 'suspend.target', 'hibernate.target', 'hybrid-sleep.target']
export const LOGIND_DROPIN = '/etc/systemd/logind.conf.d/fleetmind-awake.conf'
const LOGIND_TEXT =
  '[Login]\\nHandleLidSwitch=ignore\\nHandleLidSwitchExternalPower=ignore\\nHandleLidSwitchDocked=ignore\\n'
export const WSL_TASK = 'FleetmindNode'

/** A command, and whether it needs root. */
export interface FixStep {
  item: ReadinessItem['id']
  argv: string[]
  root: boolean
}

const browserFile = (dir: string) => join(dir, 'browser.json')

/** The Playwright MCP Bridge token, given once with `fleetmind-node browser <token>`. */
export function browserToken(dir: string): string | undefined {
  try {
    const token = JSON.parse(readFileSync(browserFile(dir), 'utf8')).token
    return typeof token === 'string' && token ? token : undefined
  } catch {
    return undefined
  }
}

export function setBrowserToken(dir: string, token: string | undefined): void {
  if (!token) {
    rmSync(browserFile(dir), { force: true })
    return
  }
  if (!/^[A-Za-z0-9_-]{8,256}$/.test(token)) throw new Error('that does not look like a token')
  writeFileSync(browserFile(dir), JSON.stringify({ token }), { mode: 0o600 })
}

const unitFile = (p: Probe) =>
  p.root
    ? '/etc/systemd/system/fleetmind-node.service'
    : join(
        process.env.XDG_CONFIG_HOME || join(p.home, '.config'),
        'systemd',
        'user',
        'fleetmind-node.service',
      )
const plistFile = (p: Probe) =>
  p.root
    ? '/Library/LaunchDaemons/com.fleetmind.node.plist'
    : join(p.home, 'Library', 'LaunchAgents', 'com.fleetmind.node.plist')

/** The node's own unit, for `systemctl [--user] <verb>`. */
const unitCtl = (p: Probe, verb: string) => [
  'systemctl',
  ...(p.root ? [] : ['--user']),
  verb,
  'fleetmind-node.service',
]

/** An installed unit that was turned off (`systemctl disable`) does not start at boot. */
const unitEnabled = async (p: Probe) => (await p.run(unitCtl(p, 'is-enabled'))).status === 0

const lingering = async (p: Probe) =>
  p.root ||
  (await p.run(['loginctl', 'show-user', p.user, '-p', 'Linger', '--value'])).stdout.trim() ===
    'yes'

/** `Current AC Power Setting Index: 0x00000000` and the DC one, from `powercfg /query`. */
async function powerIndexes(p: Probe, sub: string, setting: string): Promise<number[] | undefined> {
  const out = await p.run(['powercfg.exe', '/query', 'SCHEME_CURRENT', sub, setting])
  if (out.status !== 0) return undefined
  const values = [...out.stdout.matchAll(/:\s*0x([0-9a-f]{8})\s*$/gim)].map((m) =>
    Number.parseInt(m[1] as string, 16),
  )
  // A Windows in another language words it differently; the hex values are still there.
  return values.length >= 2 ? values.slice(-2) : undefined
}

async function check(p: Probe, allowSleep: boolean): Promise<ReadinessItem[]> {
  const items: ReadinessItem[] = []
  const add = (id: ReadinessItem['id'], ok: boolean | undefined, detail: string, human: boolean) =>
    items.push({ id, state: ok === undefined ? 'unknown' : ok ? 'ok' : 'missing', detail, human })

  // boot
  if (p.system === 'linux' || p.system === 'wsl') {
    const unit = p.exists(unitFile(p))
    const enabled = unit && (await unitEnabled(p))
    const linger = await lingering(p)
    let task = true
    if (p.system === 'wsl')
      task = (await p.run(['schtasks.exe', '/Query', '/TN', WSL_TASK])).status === 0
    add(
      'boot',
      unit && enabled && linger && task,
      !unit
        ? 'the service is not installed; run the installer again'
        : !enabled
          ? 'the service is turned off at boot'
          : !linger
            ? 'the service stops when you log out (lingering is off)'
            : !task
              ? 'Windows does not start WSL at logon'
              : 'starts at boot and reconnects by itself',
      !unit,
    )
  } else if (p.system === 'darwin') {
    const plist = p.exists(plistFile(p))
    add(
      'boot',
      plist,
      plist
        ? p.root
          ? 'starts at boot and reconnects by itself'
          : 'starts at login and reconnects by itself; turn on automatic login to start at boot'
        : 'the launchd agent is not installed; run the installer again',
      !plist,
    )
  } else add('boot', undefined, 'no service support on this system', true)

  // awake
  if (allowSleep) add('awake', true, 'sleep is left to the system (--allow-sleep)', false)
  else if (p.system === 'linux') {
    const out = await p.run(['systemctl', 'is-enabled', ...SLEEP_TARGETS])
    const states = out.stdout.split('\n').filter(Boolean)
    const known = states.length === SLEEP_TARGETS.length
    const masked = known && states.every((s) => s.trim() === 'masked')
    add(
      'awake',
      known ? masked : undefined,
      masked
        ? 'never sleeps, also with the lid closed'
        : 'the machine may sleep, or suspend when the lid closes',
      false,
    )
  } else if (p.system === 'darwin') {
    const out = await p.run(['pmset', '-g'])
    const off = /^\s*SleepDisabled\s+1\s*$/m.test(out.stdout)
    add(
      'awake',
      out.status === 0 ? off : undefined,
      off
        ? 'never sleeps, also with the lid closed'
        : 'the Mac may sleep, or sleep when the lid closes',
      false,
    )
  } else if (p.system === 'wsl') {
    const standby = await powerIndexes(p, 'SUB_SLEEP', 'STANDBYIDLE')
    const lid = await powerIndexes(p, 'SUB_BUTTONS', 'LIDACTION')
    const known = standby !== undefined && lid !== undefined
    const off = known && [...standby, ...lid].every((v) => v === 0)
    add(
      'awake',
      known ? off : undefined,
      off
        ? 'Windows never sleeps, also with the lid closed'
        : 'Windows may sleep, or sleep when the lid closes',
      false,
    )
  } else add('awake', undefined, 'not checked on this system', true)

  // browser
  const token = browserToken(p.dir) !== undefined
  add(
    'browser',
    token,
    token
      ? "agents can use this machine's logged-in browser"
      : 'install the Playwright MCP Bridge extension in Chrome or Edge here, then run: fleetmind-node browser <token>',
    !token,
  )
  return items
}

/** The commands that fix the missing items, in order; the same ones the installer runs. */
export async function fixPlan(p: Probe, items: ReadinessItem[]): Promise<FixStep[]> {
  const missing = new Set(items.filter((i) => i.state !== 'ok').map((i) => i.id))
  const steps: FixStep[] = []
  if (missing.has('boot') && (p.system === 'linux' || p.system === 'wsl')) {
    // The node's own unit: a system unit when it runs as root, so neither needs sudo.
    if (p.exists(unitFile(p)) && !(await unitEnabled(p)))
      steps.push({ item: 'boot', argv: unitCtl(p, 'enable'), root: false })
    if (!(await lingering(p)))
      steps.push({ item: 'boot', argv: ['loginctl', 'enable-linger', p.user], root: true })
    if (p.system === 'wsl') {
      const distro = p.distro ? ['-d', p.distro] : []
      steps.push({
        item: 'boot',
        argv: [
          'schtasks.exe',
          '/Create',
          '/F',
          '/SC',
          'ONLOGON',
          '/TN',
          WSL_TASK,
          '/TR',
          ['wsl.exe', ...distro, '--exec', 'sleep', 'infinity'].join(' '),
        ],
        root: false,
      })
    }
  }
  if (missing.has('awake')) {
    if (p.system === 'linux') {
      steps.push({ item: 'awake', argv: ['systemctl', 'mask', ...SLEEP_TARGETS], root: true })
      steps.push({
        item: 'awake',
        argv: [
          'sh',
          '-c',
          `mkdir -p /etc/systemd/logind.conf.d && printf '${LOGIND_TEXT}' > ${LOGIND_DROPIN}`,
        ],
        root: true,
      })
    } else if (p.system === 'darwin') {
      steps.push({
        item: 'awake',
        argv: ['pmset', '-a', 'sleep', '0', 'disablesleep', '1'],
        root: true,
      })
    } else if (p.system === 'wsl') {
      for (const argv of [
        ['/change', 'standby-timeout-ac', '0'],
        ['/change', 'standby-timeout-dc', '0'],
        ['/setacvalueindex', 'SCHEME_CURRENT', 'SUB_BUTTONS', 'LIDACTION', '0'],
        ['/setdcvalueindex', 'SCHEME_CURRENT', 'SUB_BUTTONS', 'LIDACTION', '0'],
        ['/setactive', 'SCHEME_CURRENT'],
      ]) {
        steps.push({ item: 'awake', argv: ['powercfg.exe', ...argv], root: false })
      }
    }
  }
  return steps
}

/** A step as one shell line, quoted so it can be pasted into a terminal as it is. */
export function stepLine(step: FixStep, p: Probe): string {
  const argv = step.root && !p.root ? ['sudo', ...step.argv] : step.argv
  return argv
    .map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replaceAll("'", `'\\''`)}'`))
    .join(' ')
}

export interface Readiness {
  items: ReadinessItem[]
  /** Set after a fix: what ran, and what failed. */
  ran?: { step: string; ok: boolean }[]
}

export const readinessOptionsFile = (dir: string) => join(dir, 'readiness.json')

/** `--allow-sleep` at install time is remembered, so the check does not nag about it. */
export function allowSleep(dir: string): boolean {
  try {
    return JSON.parse(readFileSync(readinessOptionsFile(dir), 'utf8')).allowSleep === true
  } catch {
    return false
  }
}

export function setAllowSleep(dir: string, allow: boolean): void {
  writeFileSync(readinessOptionsFile(dir), JSON.stringify({ allowSleep: allow }), { mode: 0o600 })
}

export async function checkReadiness(p: Probe): Promise<ReadinessItem[]> {
  const items = await check(p, allowSleep(p.dir))
  // A missing item whose fix needs root waits on a person unless sudo works without a password.
  const rootFor = new Set((await fixPlan(p, items)).filter((s) => s.root).map((s) => s.item))
  if (rootFor.size > 0 && !p.root && (await p.run(['sudo', '-n', 'true'])).status !== 0) {
    for (const item of items) if (rootFor.has(item.id)) item.human = true
  }
  return items
}

/**
 * Runs the fix. `sudo` is how a root step runs: `interactive` asks once on the terminal (the
 * installer), `never` uses `sudo -n` so a remote fix never waits on a prompt. A step that
 * fails leaves its item missing; the check after says so.
 */
export async function fixReadiness(p: Probe, sudo: 'interactive' | 'never'): Promise<Readiness> {
  const ran: { step: string; ok: boolean }[] = []
  for (const step of await fixPlan(p, await checkReadiness(p))) {
    const argv =
      step.root && !p.root ? ['sudo', ...(sudo === 'never' ? ['-n'] : []), ...step.argv] : step.argv
    ran.push({ step: step.argv.join(' '), ok: (await p.run(argv)).status === 0 })
  }
  return { items: await checkReadiness(p), ran }
}

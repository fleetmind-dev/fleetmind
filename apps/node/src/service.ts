import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmdirSync, rmSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import { dirname, join } from 'node:path'
import { disableFullControl, readFullControl } from './full-control.js'
import { writeAtomic } from './state.js'

export interface AgentStatus {
  connected: boolean
  /** When the agent last connected or disconnected. */
  since: number | null
  /** The agent process, when it still runs. */
  pid: number | null
}

/** Written by the running agent, so `status` and the install script can tell it is connected. */
export function writeStatus(stateDir: string, connected: boolean): void {
  try {
    const status = { connected, since: Date.now(), pid: process.pid }
    writeAtomic(join(stateDir, 'status.json'), JSON.stringify(status))
  } catch {
    // The directory is gone (uninstall while running); nothing to report into.
  }
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** What the agent last wrote, corrected for an agent that died without saying so. */
export function readStatus(stateDir: string): AgentStatus {
  try {
    const raw = JSON.parse(readFileSync(join(stateDir, 'status.json'), 'utf8')) as AgentStatus
    const running = typeof raw.pid === 'number' && alive(raw.pid)
    return {
      connected: raw.connected === true && running,
      since: raw.since,
      pid: running ? raw.pid : null,
    }
  } catch {
    return { connected: false, since: null, pid: null }
  }
}

interface ServiceUnit {
  file: string
  stop: string[][]
  after: string[][]
}

/** The unit or agent files the install script writes, for this user and platform. */
function serviceUnits(): ServiceUnit[] {
  const root = process.getuid?.() === 0
  if (platform() === 'darwin') {
    const uid = String(process.getuid?.() ?? '')
    const file = root
      ? '/Library/LaunchDaemons/com.fleetmind.node.plist'
      : join(homedir(), 'Library', 'LaunchAgents', 'com.fleetmind.node.plist')
    const domains = root ? ['system'] : [`gui/${uid}`, `user/${uid}`]
    return [{ file, stop: domains.map((d) => ['launchctl', 'bootout', d, file]), after: [] }]
  }
  const ctl = root ? ['systemctl'] : ['systemctl', '--user']
  const dir = root
    ? '/etc/systemd/system'
    : join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd', 'user')
  return [
    {
      file: join(dir, 'fleetmind-node.service'),
      stop: [[...ctl, 'disable', '--now', 'fleetmind-node.service']],
      after: [[...ctl, 'daemon-reload']],
    },
  ]
}

/** Files the install script puts next to the state directory. */
const INSTALLED = ['fleetmind-node.mjs', join('bin', 'fleetmind-node'), 'node.log']

/**
 * `fleetmind-node uninstall` (PLAN 7): stops and removes the service, then deletes the keys,
 * state, worker and profile directories and what the install script added. Returns what it did.
 */
export function uninstall(stateDir: string): string[] {
  const done: string[] = []
  // A shell from su or sudo -u has no address for the user's systemd; it is under /run/user.
  const env = { ...process.env }
  const userBus = `/run/user/${process.getuid?.()}`
  if (!env.XDG_RUNTIME_DIR && existsSync(userBus)) env.XDG_RUNTIME_DIR = userBus
  const run = (argv: string[]) =>
    spawnSync(argv[0] as string, argv.slice(1), { stdio: 'ignore', env })
  for (const unit of serviceUnits()) {
    // Only the unit that runs this state directory: another install on the machine stays.
    if (!existsSync(unit.file)) continue
    const text = readFileSync(unit.file, 'utf8')
    if (!text.includes(`=${stateDir}\n`) && !text.includes(`<string>${stateDir}</string>`)) continue
    for (const argv of unit.stop) run(argv)
    rmSync(unit.file, { force: true })
    for (const argv of unit.after) run(argv)
    done.push(`removed the service ${unit.file}`)
  }
  const { pid } = readStatus(stateDir)
  if (pid !== null && pid !== process.pid) {
    done.push(`an agent process (pid ${pid}) still runs from ${stateDir}; stop it`)
  }
  // Only a directory that holds a node's enrolment is deleted: a mistyped --dir removes nothing.
  if (existsSync(join(stateDir, 'node.json'))) {
    // The marker is the only record of full control's sudoers drop-in: remove it first.
    const sudoers = readFullControl(stateDir)?.sudoers
    if (sudoers) {
      try {
        disableFullControl(stateDir)
        done.push(`removed the full-control sudoers drop-in ${sudoers}`)
      } catch {
        done.push(`could not remove the full-control sudoers drop-in; run: sudo rm -f ${sudoers}`)
      }
    }
    rmSync(stateDir, { recursive: true, force: true })
    done.push(`removed keys, state and profiles in ${stateDir}`)
  } else if (existsSync(stateDir)) {
    done.push(`${stateDir} holds no node enrolment; nothing in it was deleted`)
  }
  // Named files only: the install directory may be one the operator chose and also uses.
  const installDir = dirname(stateDir)
  for (const name of INSTALLED) {
    const file = join(installDir, name)
    if (existsSync(file)) {
      rmSync(file, { force: true })
      done.push(`removed ${file}`)
    }
  }
  for (const dir of [join(installDir, 'bin'), installDir]) {
    if (existsSync(dir) && readdirSync(dir).length === 0) rmdirSync(dir)
  }
  return done
}

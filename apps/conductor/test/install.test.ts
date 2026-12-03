import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import { platform } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadConductorConfig } from '../src/config.js'
import { policyTemplate } from '../src/policies.js'
import { runSetup } from '../src/setup.js'
import { FileVault } from '../src/vault.js'
import { Harness, NODE_BUNDLE, waitFor } from './harness.js'

const SCRIPT = fileURLToPath(new URL('../../../scripts/install-node.sh', import.meta.url))
const has = (tool: string) => spawnSync('sh', ['-c', `command -v ${tool}`]).status === 0

let h: Harness
const children: ChildProcess[] = []
beforeEach(async () => {
  h = await Harness.start()
})
afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGKILL')
  await h.close()
})

interface Done {
  code: number | null
  stdout: string
  stderr: string
}

/** Runs a program without blocking this process, which also hosts the conductor. */
function run(argv: string[], env: Record<string, string> = {}): Promise<Done> {
  return new Promise((resolve) => {
    const child = spawn(argv[0] as string, argv.slice(1), { env: { ...process.env, ...env } })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

/** `node add` as the operator types it on the conductor host; returns the printed command. */
async function nodeAdd(label: string): Promise<{ line: string; code: string }> {
  const answer = await h.conductor.commands.run(`node add ${label}`, { via: 'cli', actor: 'cli' })
  const line = answer.split('\n').find((text) => text.includes('install.sh')) ?? ''
  const code = /--code (\S+)/.exec(line)?.[1]
  if (!code) throw new Error(`node add printed no install command: ${answer}`)
  return { line: line.trim(), code }
}

async function fetchScript(): Promise<string> {
  const file = join(h.dir, `install-${randomBytes(4).toString('hex')}.sh`)
  writeFileSync(file, await (await fetch(`${h.conductor.url}/install.sh`)).text())
  return file
}

/**
 * TCP sockets the process listens on, from the OS. Linux: the process's socket inodes matched
 * against the kernel's LISTEN table. Elsewhere: lsof. Undefined when neither is available.
 */
function listeningSockets(pid: number): string[] | undefined {
  if (platform() === 'linux' && existsSync(`/proc/${pid}/fd`)) {
    const inodes = new Set<string>()
    for (const fd of readdirSync(`/proc/${pid}/fd`)) {
      try {
        const target = readlinkSync(`/proc/${pid}/fd/${fd}`)
        const inode = /^socket:\[(\d+)\]$/.exec(target)?.[1]
        if (inode) inodes.add(inode)
      } catch {
        // closed while we looked
      }
    }
    return ['tcp', 'tcp6'].flatMap((table) => {
      const path = `/proc/${pid}/net/${table}`
      if (!existsSync(path)) return []
      return readFileSync(path, 'utf8')
        .split('\n')
        .slice(1)
        .map((line) => line.trim().split(/\s+/))
        .filter((cols) => cols[3] === '0A' && inodes.has(cols[9] ?? ''))
        .map((cols) => `${table} ${cols[1]}`)
    })
  }
  if (!has('lsof')) return undefined
  const lsof = spawnSync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-a', '-p', String(pid)], {
    encoding: 'utf8',
  })
  return lsof.stdout.split('\n').slice(1).filter(Boolean)
}

describe('install story (PLAN 7)', () => {
  it('brings a node online from node add and the one-line install (acceptance 1)', async () => {
    const started = Date.now()
    const { line } = await nodeAdd('alpha')
    expect(line).toBe(
      `curl -fsSL ${h.conductor.url}/install.sh | sh -s -- --code ${line.split(' ').at(-1)}`,
    )

    // The served script carries this conductor's URL and the checksum of the bundle it serves.
    const bundle = readFileSync(NODE_BUNDLE)
    const served = Buffer.from(
      await (await fetch(`${h.conductor.url}/node-agent.mjs`)).arrayBuffer(),
    )
    expect(served.equals(bundle)).toBe(true)
    const script = await (await fetch(`${h.conductor.url}/install.sh`)).text()
    expect(script).toContain(`CONDUCTOR_URL='${h.conductor.url}'`)
    expect(script).toContain(`AGENT_SHA256='${createHash('sha256').update(bundle).digest('hex')}'`)

    // The exact line `node add` printed, run by the shell, with the flags for a test.
    const dir = join(h.dir, 'install')
    const done = await run(['sh', '-c', `${line} --dir '${dir}' --no-service`])
    expect(done.stderr).toBe('')
    expect(done.code).toBe(0)

    const agent = spawn(join(dir, 'bin', 'fleetmind-node'), ['run'], { stdio: 'ignore' })
    children.push(agent)
    const node = h.conductor.store.nodeByLabel('alpha')
    expect(node).toBeDefined()
    const nodeId = node?.id as string
    await waitFor(() => h.conductor.hub.isOnline(nodeId), 'the installed node to connect', 60_000)
    expect(Date.now() - started).toBeLessThan(120_000)

    // What the install script waits for before it prints "node online".
    const launcher = join(dir, 'bin', 'fleetmind-node')
    let status: Record<string, unknown> = {}
    for (let i = 0; i < 50 && status.connected !== true; i++) {
      status = JSON.parse((await run([launcher, 'status'])).stdout)
      if (status.connected !== true) await new Promise((r) => setTimeout(r, 100))
    }
    expect(status).toMatchObject({ connected: true, label: 'alpha', pid: agent.pid })

    const sockets = listeningSockets(agent.pid as number)
    if (sockets === undefined) {
      console.warn('skipped the listening-socket check: neither /proc nor lsof is available')
    } else {
      expect(sockets).toEqual([])
      // The same check does see a listener: this process hosts the conductor.
      expect(listeningSockets(process.pid)?.length).toBeGreaterThan(0)
    }

    expect(h.conductor.policies.active(nodeId)?.policy).toEqual(policyTemplate('deny-all', 'alpha'))
  }, 150_000)

  it('refuses a bundle whose checksum does not match', async () => {
    const { code } = await nodeAdd('beta')
    const tampered = Buffer.concat([readFileSync(NODE_BUNDLE), Buffer.from('\n// changed\n')])
    const fake: Server = createServer((_req, res) => res.end(tampered))
    await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve))
    const address = fake.address()
    const port = typeof address === 'object' && address ? address.port : 0
    try {
      const dir = join(h.dir, 'tampered')
      const script = await fetchScript()
      const done = await run([
        'sh',
        script,
        '--code',
        code,
        '--dir',
        dir,
        '--no-service',
        '--url',
        `http://127.0.0.1:${port}`,
      ])
      expect(done.code).not.toBe(0)
      expect(done.stderr).toContain('checksum mismatch')
      expect(existsSync(join(dir, 'fleetmind-node.mjs'))).toBe(false)
      expect(existsSync(join(dir, 'node'))).toBe(false)
      // The code was not spent: nothing reached the conductor.
      expect(h.conductor.store.nodeByLabel('beta')).toBeUndefined()
    } finally {
      fake.close()
    }
  })

  it.skipIf(process.getuid?.() === 0)(
    'installs the service, survives a second run, and uninstalls',
    async () => {
      // Fake service managers: they log their calls and start or stop the installed agent.
      const fakes = join(h.dir, 'fakes')
      const home = join(h.dir, 'home')
      mkdirSync(fakes)
      mkdirSync(home)
      const fake = `#!/bin/sh
echo "$(basename "$0") $*" >> "$FAKE_LOG"
stop() {
  [ -f "$FAKE_PID" ] || return 0
  pid=$(cat "$FAKE_PID"); rm -f "$FAKE_PID"
  kill "$pid" 2>/dev/null || return 0
  while kill -0 "$pid" 2>/dev/null; do sleep 0.1; done
}
case "$*" in
  *show-environment*) [ -z "$FAKE_NO_BUS" ] || { echo 'Failed to connect to bus' >&2; exit 1; } ;;
  *restart*|*bootstrap*) stop; "$FAKE_START" run >/dev/null 2>&1 & echo $! > "$FAKE_PID" ;;
  *disable*|*bootout*) stop ;;
esac
exit 0
`
      for (const name of ['systemctl', 'launchctl']) {
        writeFileSync(join(fakes, name), fake)
        chmodSync(join(fakes, name), 0o755)
      }
      // The readiness step (PLAN 5.29) asks sudo to change the machine: a test must not.
      writeFileSync(join(fakes, 'sudo'), '#!/bin/sh\necho "sudo $*" >> "$FAKE_LOG"\nexit 0\n')
      chmodSync(join(fakes, 'sudo'), 0o755)
      const dir = join(h.dir, 'svc')
      const launcher = join(dir, 'bin', 'fleetmind-node')
      const env = {
        PATH: `${fakes}:${dirname(process.execPath)}:${process.env.PATH}`,
        HOME: home,
        XDG_CONFIG_HOME: join(home, '.config'),
        FAKE_LOG: join(h.dir, 'fake.log'),
        FAKE_PID: join(h.dir, 'fake.pid'),
        FAKE_START: launcher,
      }
      const unit =
        platform() === 'darwin'
          ? join(home, 'Library', 'LaunchAgents', 'com.fleetmind.node.plist')
          : join(home, '.config', 'systemd', 'user', 'fleetmind-node.service')
      try {
        const { code } = await nodeAdd('gamma')
        const script = await fetchScript()
        if (platform() !== 'darwin') {
          // A shell from su or sudo -u reaches no user systemd: say what to do, not the bus error.
          const noBus = await run(['sh', script, '--code', code, '--dir', dir], {
            ...env,
            FAKE_NO_BUS: '1',
          })
          expect(noBus.code).not.toBe(0)
          expect(noBus.stderr).toContain('loginctl enable-linger')
        }
        const first = await run(['sh', script, '--code', code, '--dir', dir], env)
        expect(first.stderr).toBe('')
        expect(first.code).toBe(0)
        expect(first.stdout.trim().split('\n').at(-1)).toBe('node online')
        // The machine is set up in the same pass (PLAN 5.29); root steps only through sudo.
        expect(first.stdout).toMatch(/^boot: /m)
        expect(first.stdout).toMatch(/^awake: /m)
        expect(first.stdout).toMatch(/^browser: missing/m)
        const text = readFileSync(unit, 'utf8')
        expect(text).toContain(join(dir, 'fleetmind-node.mjs'))
        expect(text).toContain(join(dir, 'node'))
        const calls = readFileSync(env.FAKE_LOG, 'utf8')
        if (platform() === 'darwin') expect(calls).toContain('launchctl bootstrap gui/')
        else {
          expect(calls).toContain('systemctl --user daemon-reload')
          expect(calls).toContain('systemctl --user enable fleetmind-node.service')
          expect(calls).toContain('systemctl --user restart fleetmind-node.service')
        }
        const nodeId = JSON.parse(readFileSync(join(dir, 'node', 'node.json'), 'utf8')).nodeId

        // Running the same line again keeps the enrolment and restarts the service.
        const second = await run(['sh', script, '--code', code, '--dir', dir], env)
        expect(second.code).toBe(0)
        expect(second.stdout).toContain('already enrolled')
        expect(second.stdout.trim().split('\n').at(-1)).toBe('node online')
        expect(JSON.parse(readFileSync(join(dir, 'node', 'node.json'), 'utf8')).nodeId).toBe(nodeId)
        expect(h.conductor.store.nodes().map((node) => node.label)).toEqual(['gamma'])
        await waitFor(() => h.conductor.hub.isOnline(nodeId), 'the restarted node', 30_000)

        // Without a terminal and without --yes, nothing is removed.
        const refused = await run([launcher, 'uninstall'], env)
        expect(refused.code).not.toBe(0)
        expect(existsSync(join(dir, 'node', 'keys.json'))).toBe(true)

        // A directory that holds no enrolment is left alone, whatever the flags say.
        const other = join(h.dir, 'not-a-node')
        mkdirSync(other)
        writeFileSync(join(other, 'notes.txt'), 'keep me')
        const spared = await run([launcher, 'uninstall', '--yes', '--dir', other], env)
        expect(spared.stdout).toContain('holds no node enrolment; nothing in it was deleted')
        expect(readFileSync(join(other, 'notes.txt'), 'utf8')).toBe('keep me')
        expect(existsSync(join(dir, 'node', 'keys.json'))).toBe(true)

        const removed = await run([launcher, 'uninstall', '--yes'], env)
        expect(removed.code).toBe(0)
        expect(readFileSync(env.FAKE_LOG, 'utf8')).toMatch(/disable --now|bootout/)
        expect(existsSync(unit)).toBe(false)
        expect(existsSync(dir)).toBe(false)
        await waitFor(() => !h.conductor.hub.isOnline(nodeId), 'the agent to stop', 10_000)
      } finally {
        if (existsSync(env.FAKE_PID)) {
          const pid = Number(readFileSync(env.FAKE_PID, 'utf8'))
          // An empty file reads as 0, and kill(0) would hit this test's own process group.
          try {
            if (Number.isInteger(pid) && pid > 1) process.kill(pid, 'SIGKILL')
          } catch {
            // already gone
          }
        }
      }
    },
    120_000,
  )

  it('passes a shell syntax check', () => {
    const shells = ['sh', 'dash', 'bash'].filter(has)
    for (const shell of shells) {
      expect(spawnSync(shell, ['-n', SCRIPT], { encoding: 'utf8' }).stderr).toBe('')
    }
    if (has('shellcheck')) {
      const check = spawnSync('shellcheck', ['-s', 'sh', SCRIPT], { encoding: 'utf8' })
      expect(check.stdout).toBe('')
    }
  })
})

describe('fleetmind setup', () => {
  const token = '123456:canary-bot-token'

  it('writes a configuration with no secret and puts the bot token in the vault', async () => {
    const file = join(h.dir, 'setup', 'config.yaml')
    const dataDir = join(h.dir, 'setup', 'data')
    mkdirSync(dirname(file))
    const vaultKey = randomBytes(32).toString('base64')
    const env = { FLEETMIND_TELEGRAM_BOT_TOKEN: token, FLEETMIND_VAULT_KEY: vaultKey }
    const printed: string[] = []
    const argv = [
      'setup',
      '--yes',
      '--config',
      file,
      '--data-dir',
      dataDir,
      '--public-url',
      'https://conductor.example.com',
      '--listen',
      '0.0.0.0:8787',
      '--telegram',
      '--approvals',
      'chat',
      '--no-web',
    ]
    await runSetup(argv, env, (line) => printed.push(line))

    expect(readFileSync(file, 'utf8')).not.toContain('canary')
    const config = loadConductorConfig(file, {})
    expect(config).toMatchObject({
      conductor: { publicUrl: 'https://conductor.example.com', listen: '0.0.0.0:8787', dataDir },
      chat: { telegram: { enabled: true } },
      approvals: { mode: 'chat' },
      web: { statusPage: false },
    })
    // The key the conductor reads the token from.
    const vault = new FileVault(join(dataDir, 'vault.json'), Buffer.from(vaultKey, 'base64'))
    expect(vault.get('_internal/telegram-token')).toBe(token)
    expect(printed.join('\n')).not.toContain('canary')
    expect(printed.join('\n')).toMatch(/fleetmind pair[\s\S]*fleetmind node add <label>/)

    // A second run does not overwrite without --force; a bad answer writes nothing.
    await expect(runSetup(argv, env, () => {})).rejects.toThrow(/already exists/)
    const other = join(h.dir, 'setup', 'other.yaml')
    await expect(
      runSetup(['setup', '--yes', '--config', other, '--approvals', 'sometimes'], env, () => {}),
    ).rejects.toThrow(/approvals.mode/)
    expect(existsSync(other)).toBe(false)
  })

  it('refuses Telegram without a token when it cannot ask', async () => {
    const file = join(h.dir, 'no-token.yaml')
    const env = { FLEETMIND_VAULT_KEY: randomBytes(32).toString('base64') }
    const argv = ['setup', '--yes', '--config', file, '--data-dir', join(h.dir, 'd'), '--telegram']
    await expect(runSetup(argv, env, () => {})).rejects.toThrow(/no Telegram bot token/)
    expect(existsSync(file)).toBe(false)
  })
})

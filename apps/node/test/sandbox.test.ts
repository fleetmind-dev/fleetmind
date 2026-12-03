import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { conductorDirs, recordConductorDir } from '@fleetmind/core'
import { describe, expect, it } from 'vitest'
import {
  detectSandbox,
  hiddenPaths,
  sandboxArgv,
  sandboxFailure,
  sandboxUnavailable,
  seatbeltProfile,
} from '../src/sandbox.js'

const paths = {
  hidden: ['/state', '/home/user/.ssh'],
  own: ['/state/workers/w1', '/sockets/w1.sock'],
  roots: ['/srv/project'],
  writableRoots: false,
}

describe('sandbox command lines', () => {
  it('leaves the command alone when there is no sandbox', () => {
    expect(sandboxArgv('none', paths, ['agent', '--flag'])).toEqual(['agent', '--flag'])
  })

  it("bubblewrap: read-only root, hidden state, the worker's own places put back", () => {
    const state = mkdtempSync(join(tmpdir(), 'fleetmind-sandbox-'))
    const file = join(state, 'secret-file')
    writeFileSync(file, 'x')
    // Gone since the node started: nothing to hide, and bwrap could not mount over it.
    const gone = join(state, 'gone')
    const argv = sandboxArgv('bwrap', { ...paths, hidden: [state, file, gone] }, ['agent'])
    const text = argv.join(' ')
    expect(text).not.toContain(gone)
    expect(argv[0]).toBe('bwrap')
    expect(text).toContain('--die-with-parent --unshare-pid')
    expect(text).toContain('--ro-bind / /')
    // The host's /tmp (tmux, ssh-agent and X11 sockets) is replaced before anything is put back.
    expect(text).toContain('--tmpfs /tmp ')
    expect(text.indexOf('--tmpfs /tmp ')).toBeLessThan(text.indexOf('--bind /state/workers/w1'))
    // A directory is covered by an empty one, a file by an empty file.
    expect(text).toContain(`--tmpfs ${state}`)
    expect(text).toContain(`--ro-bind /dev/null ${file}`)
    expect(text).toContain('--bind /state/workers/w1 /state/workers/w1')
    // Strict tier: the scope's roots are visible but not writable.
    expect(text).toContain('--ro-bind /srv/project /srv/project')
    expect(argv.slice(-2)).toEqual(['--', 'agent'])
    // What is hidden comes before what is put back, or the worker would lose its own files.
    expect(text.indexOf('--tmpfs')).toBeLessThan(text.indexOf('--bind /state/workers/w1'))
    const writable = sandboxArgv('bwrap', { ...paths, writableRoots: true }, ['agent']).join(' ')
    expect(writable).toContain('--bind /srv/project /srv/project')
  })

  it("seatbelt: writes denied everywhere but the worker's places, hidden paths unreadable", () => {
    const profile = seatbeltProfile(paths)
    const lines = profile.split('\n')
    expect(lines.slice(0, 3)).toEqual(['(version 1)', '(allow default)', '(deny file-write*)'])
    expect(lines[3]).toContain('(allow file-write* (subpath "/dev") (subpath "/state/workers/w1")')
    expect(lines[3]).not.toContain('/srv/project')
    expect(lines[4]).toBe(
      '(deny file-read* file-write* (subpath "/state") (subpath "/home/user/.ssh"))',
    )
    // Later rules win, so the worker's own directory inside the hidden state stays usable.
    expect(lines[5]).toContain('(allow file-read* file-write* (subpath "/state/workers/w1")')
    // Only the metadata of the directories above them, so the worker can resolve its own path.
    expect(lines[6]).toBe(
      '(allow file-read-metadata (literal "/state/workers") (literal "/state") (literal "/sockets"))',
    )
    expect(seatbeltProfile({ ...paths, writableRoots: true }).split('\n')[3]).toContain(
      '/srv/project',
    )
    expect(seatbeltProfile({ ...paths, own: ['/a"b'] })).toContain('(subpath "/a\\"b")')
    expect(sandboxArgv('sandbox-exec', paths, ['agent']).slice(0, 2)).toEqual([
      'sandbox-exec',
      '-p',
    ])
  })

  it('hides the node state and credential places of the home, but not what workers must run', () => {
    // Real paths: on macOS the temporary directory sits behind a symbolic link.
    const state = realpathSync(mkdtempSync(join(tmpdir(), 'fleetmind-state-')))
    const sockets = realpathSync(mkdtempSync(join(tmpdir(), 'fleetmind-sock-')))
    mkdirSync(join(state, 'bin'))
    const hidden = hiddenPaths(state, sockets, [])
    // Paths come back resolved (on macOS the temp directory sits behind a symlink).
    expect(hidden).toEqual(expect.arrayContaining([realpathSync(state), realpathSync(sockets)]))
    // The rest is in the home or a host socket, apart from conductors other tests run.
    const conductors = conductorDirs(process.env)
    const runtime = `/run/user/${process.getuid?.()}`
    const hostSockets = ['/run/docker.sock', '/run/podman/podman.sock', runtime]
    for (const path of hidden.slice(2).filter((item) => !conductors.includes(item))) {
      expect(path.startsWith(homedir()) || hostSockets.includes(path)).toBe(true)
    }
    // The user's systemd and D-Bus would run any command outside the sandbox.
    if (existsSync(runtime)) expect(hidden).toContain(realpathSync(runtime))
    // A program inside a hidden directory keeps that directory visible.
    expect(hiddenPaths(state, sockets, [join(state, 'bin')])).not.toContain(realpathSync(state))
  })

  it('hides the data directory of a conductor run by the same user', () => {
    const conductor = mkdtempSync(join(tmpdir(), 'fleetmind-conductor-'))
    const env = { FLEETMIND_CONDUCTOR_DIRS_FILE: join(conductor, 'marker', 'conductor-dirs') }
    expect(conductorDirs(env)).toEqual([])
    recordConductorDir(conductor, env)
    recordConductorDir(conductor, env)
    expect(conductorDirs(env)).toEqual([conductor])
    const previous = process.env.FLEETMIND_CONDUCTOR_DIRS_FILE
    process.env.FLEETMIND_CONDUCTOR_DIRS_FILE = env.FLEETMIND_CONDUCTOR_DIRS_FILE
    try {
      const state = mkdtempSync(join(tmpdir(), 'fleetmind-state-'))
      expect(hiddenPaths(state, state, [])).toContain(realpathSync(conductor))
    } finally {
      process.env.FLEETMIND_CONDUCTOR_DIRS_FILE = previous
    }
  })

  it.skipIf(detectSandbox('auto') === 'none')(
    'a sandboxed worker resolves its own path but reads nothing else of the hidden state',
    () => {
      const state = realpathSync(mkdtempSync(join(tmpdir(), 'fleetmind-state-')))
      const own = join(state, 'workers', 'w1')
      mkdirSync(own, { recursive: true })
      writeFileSync(join(state, 'secret'), 'x')
      const script = `const fs = require('node:fs')
        console.log(fs.realpathSync(${JSON.stringify(own)}))
        try { fs.readFileSync(${JSON.stringify(join(state, 'secret'))}); console.log('read') }
        catch { console.log('denied') }`
      const kind = detectSandbox('auto')
      const sandboxed = { hidden: [state], own: [own], roots: [], writableRoots: false }
      const [command, ...args] = sandboxArgv(kind, sandboxed, [process.execPath, '-e', script])
      const out = execFileSync(command as string, args, { encoding: 'utf8' })
      expect(out.trim().split('\n')).toEqual([own, 'denied'])
    },
  )

  it('reports a sandbox only when a process really starts in it', () => {
    expect(detectSandbox('off')).toBe('none')
    expect(['none', 'bwrap', 'sandbox-exec']).toContain(detectSandbox('auto'))
  })
})

describe('a sandbox that is missing or refused', () => {
  it('names what to do: install it, or add the AppArmor profile on Ubuntu', () => {
    const missing = Object.assign(new Error('spawn bwrap ENOENT'), { code: 'ENOENT' })
    expect(sandboxFailure('bwrap', missing)).toBe('bwrap is not installed')
    // What bubblewrap prints on Ubuntu 23.10 and later without a profile.
    const apparmor = Object.assign(new Error('Command failed'), {
      status: 1,
      stderr: Buffer.from('bwrap: setting up uid map: Permission denied\n'),
    })
    expect(sandboxFailure('bwrap', apparmor)).toContain('AppArmor profile in docs/INSTALL.md')
    const other = Object.assign(new Error('Command failed'), { stderr: 'bad option' })
    expect(sandboxFailure('sandbox-exec', other)).toBe('sandbox-exec failed: bad option')
  })

  it('gives a reason exactly when detection found none', () => {
    expect(sandboxUnavailable('off')).toBeUndefined()
    expect(sandboxUnavailable('auto') === undefined).toBe(detectSandbox('auto') !== 'none')
  })
})

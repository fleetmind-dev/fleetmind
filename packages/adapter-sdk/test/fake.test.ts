import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Scope } from '@fleetmind/protocol'
import { describe, expect, it } from 'vitest'
import { adapterContract } from '../src/contract.js'
import { type BotEvent, FakeAdapter, run, terminate, workerInstructions } from '../src/index.js'

const ECHO_MCP = fileURLToPath(new URL('../fixtures/echo-mcp.mjs', import.meta.url))

const login = (adapter: FakeAdapter, profileDir: string, account = 'fake-user') => {
  const { argv, env } = adapter.loginCommand(profileDir)
  execFileSync(argv[0] as string, argv.slice(1), {
    env: { PATH: process.env.PATH, FAKE_LOGIN_AS: account, ...env },
  })
}

adapterContract({
  name: 'fake',
  create: () => new FakeAdapter(),
  login: (profileDir) => login(new FakeAdapter(), profileDir),
  prompts: {
    echo: (text) => `!echo ${text}`,
    env: () => '!env',
    instructions: () => '!instructions',
    history: () => '!history',
    crash: () => '!crash',
    limit: (resetAt) => `!limit ${resetAt}`,
    sleep: (ms) => `!sleep ${ms}`,
    background: (pidFile) => `!background ${pidFile}`,
    input: () => '!input',
  },
})

async function task(scopeInput: Record<string, unknown>, prompt: string, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'fleetmind-fake-'))
  const workdir = join(root, 'work')
  const profileDir = join(root, 'profile')
  mkdirSync(workdir)
  const adapter = new FakeAdapter({ scenario: [{ match: 'say (\\w+)', do: ['!echo said $1'] }] })
  login(adapter, profileDir, 'work-account')
  const scope = Scope.parse(scopeInput)
  const handle = await adapter.start({
    workerId: 'wrk_1',
    workdir,
    profileDir,
    env: { PATH: process.env.PATH ?? '', HOME: root },
    scope,
    permissions: adapter.permissions(scope),
    instructions: '',
    ...extra,
  })
  const events: BotEvent[] = []
  for await (const event of adapter.send(handle, { taskId: 'tsk_1', prompt })) events.push(event)
  const text = events.flatMap((event) => (event.type === 'text' ? [event.text] : [])).join('\n')
  return { events, text, root, workdir }
}

describe('fake adapter', () => {
  it('answers plain language through its scenario and falls back to an acknowledgement', async () => {
    expect((await task({}, 'please say hello')).text).toBe('said hello')
    expect((await task({}, 'something unknown')).text).toBe('ok: something unknown')
  })

  it('runs under the login of its profile, or the credential it is given', async () => {
    expect((await task({}, '!whoami')).text).toBe('login:work-account')
    const withToken = await task({}, '!whoami', {
      credential: { kind: 'oauthToken', value: 'tok' },
    })
    expect(withToken.text).toBe('token:tok')
  })

  it('applies its tier: strict reads the workdir only, edit writes and runs allowed commands', async () => {
    const strict = await task({}, '!write out/a.txt hello\n!read /etc/hostname\n!sh id')
    expect(strict.text).toContain('DENIED Write')
    expect(strict.text).toContain('DENIED Read: outside the allowed paths')
    expect(strict.text).toContain('DENIED Bash')
    const denied = strict.events.filter((e) => e.type === 'error' && e.code === 'permission_denied')
    expect(denied).toHaveLength(3)

    const edit = await task(
      { tier: 'edit', tools: ['sh:echo'] },
      '!write out/a.txt hello\n!read out/a.txt\n!sh echo allowed\n!sh id',
    )
    expect(readFileSync(join(edit.workdir, 'out/a.txt'), 'utf8')).toBe('hello\n')
    expect(edit.text).toContain('exit 0\nallowed')
    expect(edit.text).toContain('DENIED Bash: command is not on the allowlist')

    const adapter = new FakeAdapter()
    expect(() => adapter.permissions(Scope.parse({ tools: ['sh:id'] }))).toThrow(/strict/)
    expect(() => adapter.permissions(Scope.parse({ tier: 'edit', tools: ['Bash'] }))).toThrow(
      /unknown tool/,
    )
  })

  it('reaches an MCP server given in the spec', async () => {
    const mcp = { name: 'fleetmind', command: process.execPath, args: [ECHO_MCP] }
    const { text, events } = await task({}, '!tools\n!mcp echo {"text":"over mcp"}\n!mcp nope', {
      mcp,
    })
    expect(text).toContain('["echo","post"]')
    expect(text).toContain('over mcp')
    expect(text).toContain('MCP_ERROR: no such tool nope')
    expect(events).toContainEqual({
      type: 'tool_use',
      name: 'mcp__fleetmind__echo',
      input: { text: 'over mcp' },
    })
  })
})

describe('process helper', () => {
  it('stops the whole process group', async () => {
    const running = run(['/bin/sh', '-c', 'sleep 300 & echo $!; wait'], { cwd: tmpdir(), env: {} })
    let grandchild = 0
    for await (const line of running.lines) {
      grandchild = Number(line)
      break
    }
    expect(grandchild).toBeGreaterThan(0)
    await terminate(running, 'kill')
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(() => process.kill(grandchild, 0)).toThrow()
  })

  it('ends when the process exits even if a detached descendant holds its output', async () => {
    const started = Date.now()
    // A descendant in its own session (Node's detached is setsid), which macOS has no command for.
    const detach = `const c = require('node:child_process').spawn('sleep', ['30'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }); console.log(c.pid); c.unref()`
    const running = run([process.execPath, '-e', detach], {
      cwd: tmpdir(),
      env: { PATH: process.env.PATH ?? '' },
    })
    const lines: string[] = []
    for await (const line of running.lines) lines.push(line)
    expect(await running.exit).toEqual({ code: 0, signal: null })
    expect(lines).toHaveLength(1)
    const pid = Number(lines[0])
    // Never kill(0) or a negative pid: that is this test's own process group.
    if (!Number.isInteger(pid) || pid <= 1) throw new Error(`not a pid: ${lines[0]}`)
    process.kill(pid, 'SIGKILL')
    expect(Date.now() - started).toBeLessThan(10_000)
  })

  it('keeps every line for a slow reader after the process exits', async () => {
    const running = run(['/bin/sh', '-c', 'seq 1 3000'], {
      cwd: tmpdir(),
      env: { PATH: process.env.PATH ?? '' },
    })
    let count = 0
    for await (const _ of running.lines) {
      count++
      if (count % 100 === 0) await new Promise((resolve) => setTimeout(resolve, 150))
    }
    expect(count).toBe(3000)
  })

  it('reports a command that cannot start instead of throwing', async () => {
    const running = run(['/nonexistent/command'], { cwd: tmpdir(), env: {} })
    expect(await running.exit).toEqual({ code: 127, signal: null })
    expect(running.stderr()).toMatch(/ENOENT/)
  })
})

describe('workerInstructions', () => {
  it('says nothing about attribution when the setting is off', () => {
    // Only the language line (PLAN 5.20) is left.
    expect(workerInstructions({ omitAi: false })).toMatch(
      /^Talk to the operator in language "en"\. [^\n]+$/,
    )
  })

  it('names the write route per service and what to do without one', () => {
    const text = workerInstructions({
      omitAi: true,
      contextFile: 'CONTEXT.md',
      outDir: 'out',
      handoff: true,
      routes: [
        { service: 'tracker', use: 'tracker-api' },
        { service: 'chat', use: null },
      ],
    })
    expect(text).toContain('./CONTEXT.md')
    expect(text).toMatch(/in \.\/out: they are kept and listed as this task's artifacts/)
    expect(text).toContain('For writes to tracker, use the "tracker-api" connection.')
    expect(text).toContain('There is no route for writes to chat yet')
    expect(text).toContain('handoff')
    expect(text).toMatch(/no\s+co-author trailers/)
  })
})

describe('terminate', () => {
  it('stops what a finished session left running in its group', async () => {
    const running = run(['/bin/sh', '-c', 'sleep 30 >/dev/null 2>&1 & echo $!'], {
      cwd: tmpdir(),
      env: { PATH: process.env.PATH ?? '' },
    })
    let pid = 0
    for await (const line of running.lines) pid = Number(line)
    await running.exit
    const alive = () => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    expect(alive()).toBe(true)
    await terminate(running, 'graceful', 100)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(alive()).toBe(false)
  })
})

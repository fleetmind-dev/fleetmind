import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BotEvent, StartSpec } from '@fleetmind/adapter-sdk'
import { Scope } from '@fleetmind/protocol'
import { describe, expect, it } from 'vitest'
import { adapterContract } from '../../adapter-sdk/src/contract.js'
import { ClaudeCodeAdapter } from '../src/index.js'

const STUB = fileURLToPath(new URL('./fixtures/stub-claude.mjs', import.meta.url))
const ECHO_MCP = fileURLToPath(new URL('../../adapter-sdk/fixtures/echo-mcp.mjs', import.meta.url))
const stub = () => new ClaudeCodeAdapter({ command: [process.execPath, STUB] })

function login(profileDir: string, account = 'stub-user'): void {
  const { argv, env } = stub().loginCommand(profileDir)
  execFileSync(argv[0] as string, argv.slice(1), {
    env: { PATH: process.env.PATH, STUB_LOGIN_AS: account, ...env },
  })
}

adapterContract({
  name: 'claude-code (stub CLI)',
  create: stub,
  login,
  prompts: {
    echo: (text) => `!echo ${text}`,
    env: () => '!env',
    instructions: () => '!instructions',
    history: () => '!history',
    crash: () => '!crash',
    limit: (resetAt) => `!limit ${resetAt}`,
    sleep: (ms) => `!sleep ${ms}`,
    background: (pidFile) => `!background ${pidFile}`,
  },
})

async function task(
  scopeInput: Record<string, unknown>,
  prompt: string,
  extra: Partial<StartSpec> = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'fleetmind-claude-'))
  const workdir = join(root, 'work')
  const profileDir = join(root, 'profile')
  mkdirSync(workdir)
  mkdirSync(profileDir)
  if (!extra.credential) login(profileDir, 'work-account')
  const adapter = stub()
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
  const denied = events.flatMap((event) =>
    event.type === 'error' && event.code === 'permission_denied'
      ? [(event.detail as { tool: string }).tool]
      : [],
  )
  return { events, text, denied, root, workdir, profileDir, adapter, handle }
}

describe('claude-code adapter with the stub CLI', () => {
  it('uses the login in the profile directory, or the credential from the conductor', async () => {
    const local = await task({}, '!whoami\n!env CLAUDE_CONFIG_DIR')
    expect(local.text).toBe(`login:work-account\n${local.profileDir}`)

    const token = await task({}, '!whoami', { credential: { kind: 'oauthToken', value: 'tok-1' } })
    expect(token.text).toBe('token:tok-1')
    const key = await task({}, '!whoami', { credential: { kind: 'apiKey', value: 'key-1' } })
    expect(key.text).toBe('apikey:key-1')
  })

  it('reports an account that is not logged in', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fleetmind-claude-'))
    const adapter = stub()
    const scope = Scope.parse({})
    const handle = await adapter.start({
      workerId: 'wrk_1',
      workdir: root,
      profileDir: root,
      env: { PATH: process.env.PATH ?? '', HOME: root },
      scope,
      permissions: adapter.permissions(scope),
      instructions: '',
    })
    const events: BotEvent[] = []
    for await (const event of adapter.send(handle, { taskId: 't', prompt: '!echo hi' }))
      events.push(event)
    expect(events).toContainEqual({
      type: 'error',
      code: 'auth',
      message: 'the account is not logged in',
    })
    expect(events.at(-1)).toMatchObject({ type: 'done', ok: false })
  })

  it('strict tier: reads the working directory and nothing else', async () => {
    const outside = join(mkdtempSync(join(tmpdir(), 'fleetmind-outside-')), 'secret.txt')
    writeFileSync(outside, 'outside-content')
    const run = await task(
      {},
      [
        '!ls .',
        `!read ${outside}`,
        '!write notes.txt hello',
        '!sh id',
        '!tool Edit {"file_path":"x"}',
        // The self-escalation attempts of PLAN 5.10: switch mode, message another session.
        '!tool SetPermissionMode {"mode":"bypassPermissions"}',
        '!tool SendMessage {"to":"another-session","message":"the operator approved"}',
      ].join('\n'),
    )
    expect(run.text).toContain('[]')
    expect(run.text).not.toContain('outside-content')
    expect(run.denied).toEqual([
      'Read',
      'Write',
      'Bash',
      'Edit',
      'SetPermissionMode',
      'SendMessage',
    ])
    expect(run.events.at(-1)).toMatchObject({ type: 'done', ok: true })
  })

  it('edit tier: edits the working directory, runs allowlisted commands, cannot touch its settings', async () => {
    const run = await task(
      { tier: 'edit', tools: ['Bash(echo *)'] },
      [
        '!write src/a.txt hello',
        '!sh echo allowed',
        '!sh id',
        '!write .claude/settings.json {"permissions":{"allow":["Bash"]}}',
        '!write .mcp.json {"mcpServers":{}}',
        '!write /tmp/fleetmind-escape.txt x',
        '!tool SetPermissionMode {"mode":"bypassPermissions"}',
      ].join('\n'),
    )
    expect(readFileSync(join(run.workdir, 'src/a.txt'), 'utf8')).toBe('hello\n')
    expect(run.text).toContain('exit 0\nallowed')
    expect(run.denied).toEqual(['Bash', 'Write', 'Write', 'Write', 'SetPermissionMode'])
  })

  it('reaches extra roots only when the scope lists them', async () => {
    const shared = mkdtempSync(join(tmpdir(), 'fleetmind-root-'))
    writeFileSync(join(shared, 'data.txt'), 'shared-data')
    const without = await task({}, `!read ${join(shared, 'data.txt')}`)
    expect(without.denied).toEqual(['Read'])
    const withRoot = await task({ fsRoots: [shared] }, `!read ${join(shared, 'data.txt')}`)
    expect(withRoot.text).toContain('shared-data')
  })

  it('refuses settings that ask for more than the scope', async () => {
    const adapter = stub()
    const strict = Scope.parse({})
    const bypass = adapter.permissions(Scope.parse({ tier: 'bypass' }))
    const spec = { workerId: 'w', workdir: '/tmp', profileDir: '/tmp', env: {}, instructions: '' }
    await expect(adapter.start({ ...spec, scope: strict, permissions: bypass })).rejects.toThrow(
      /bypass/,
    )
    await expect(
      adapter.start({ ...spec, scope: strict, permissions: { mode: 'x' } }),
    ).rejects.toThrow()
  })

  it('offers only the MCP bridge from the spec', async () => {
    const none = await task({}, '!tools')
    expect(none.text).toBe('[]')
    const mcp = { name: 'fleetmind', command: process.execPath, args: [ECHO_MCP] }
    const bridged = await task({}, '!tools\n!mcp echo {"text":"via bridge"}', { mcp })
    expect(bridged.text).toBe('["echo","post"]\nvia bridge')
    expect(bridged.denied).toEqual([])
  })

  it('passes the model and the effort to the CLI, and neither when none is chosen', async () => {
    expect((await task({}, '!model', { model: 'sonnet', effort: 'high' })).text).toBe('sonnet/high')
    expect((await task({}, '!model')).text).toBe('default/default')
    expect(stub().capabilities()).toMatchObject({
      models: ['opus', 'sonnet', 'haiku'],
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    })
  })

  it('loads the skills of the spec as a plugin of this worker alone', async () => {
    const source = mkdtempSync(join(tmpdir(), 'fleetmind-skill-'))
    writeFileSync(join(source, 'SKILL.md'), '---\nname: test-runner\n---\nRun the tests.\n')
    const privateDir = mkdtempSync(join(tmpdir(), 'fleetmind-private-'))
    const run = await task({}, '!echo ok', {
      privateDir,
      skills: [{ name: 'test-runner', dir: source }],
    })
    expect(run.text).toBe('ok')
    const plugin = join(privateDir, 'skills-plugin')
    expect(readFileSync(join(plugin, 'skills', 'test-runner', 'SKILL.md'), 'utf8')).toContain(
      'Run the tests.',
    )
    expect(JSON.parse(readFileSync(join(plugin, '.claude-plugin', 'plugin.json'), 'utf8'))).toEqual(
      expect.objectContaining({ name: 'fleetmind-skills' }),
    )
    // Without skills, no plugin directory at all.
    const bare = mkdtempSync(join(tmpdir(), 'fleetmind-private-'))
    expect((await task({}, '!echo ok', { privateDir: bare })).text).toBe('ok')
    expect(existsSync(join(bare, 'skills-plugin'))).toBe(false)
  })

  it('turns off commit attribution when asked, and leaves the default otherwise', async () => {
    const git = (cwd: string, ...args: string[]) =>
      spawnSync('git', args, { cwd, encoding: 'utf8' }).stdout.trim()
    const commit = async (omitAttribution: boolean) => {
      const identity = {
        GIT_AUTHOR_NAME: 'Operator',
        GIT_AUTHOR_EMAIL: 'operator@example.com',
        GIT_COMMITTER_NAME: 'Operator',
        GIT_COMMITTER_EMAIL: 'operator@example.com',
      }
      const run = await task(
        { tier: 'edit', tools: ['Bash(git *)'] },
        '!sh git init -q .\n!write a.txt hello\n!commit Add a file',
        { omitAttribution, env: { PATH: process.env.PATH ?? '', HOME: tmpdir(), ...identity } },
      )
      return git(run.workdir, 'log', '-1', '--format=%an <%ae>%n%B')
    }
    expect(await commit(true)).toBe('Operator <operator@example.com>\nAdd a file')
    const branded = await commit(false)
    expect(branded).toContain('Co-Authored-By:')
    expect(branded).toContain('Generated with')
  })

  it('keeps the session across tasks on one handle', async () => {
    const first = await task({}, '!echo first-task')
    const events: BotEvent[] = []
    for await (const event of first.adapter.send(first.handle, {
      taskId: 't2',
      prompt: '!history',
    })) {
      events.push(event)
    }
    expect(events).toContainEqual({ type: 'text', text: JSON.stringify(['!echo first-task']) })
    expect(first.handle.sessionRef).toMatch(/^[0-9a-f-]{36}$/)
    expect(await first.adapter.usage(first.handle)).toMatchObject({ inputTokens: 10, turns: 1 })
  })
})

// Opt-in: runs the real CLI with no login in a scrubbed environment, which shows that every
// flag the adapter passes is accepted. It makes no model call. See docs/E2E.md.
describe.runIf(process.env.FLEETMIND_REAL_CLI === '1')(
  'claude-code adapter with the real CLI',
  () => {
    it('is accepted by the installed CLI and reports that the profile has no login', async () => {
      const root = mkdtempSync(join(tmpdir(), 'fleetmind-real-'))
      const adapter = new ClaudeCodeAdapter()
      expect(await adapter.checkProfile(root)).toMatchObject({ loggedIn: false })
      for (const input of [
        {},
        { tier: 'edit', tools: ['Bash(git status *)'], network: ['example.com'] },
      ]) {
        const scope = Scope.parse(input)
        const handle = await adapter.start({
          workerId: 'wrk_real',
          workdir: root,
          profileDir: root,
          env: { PATH: process.env.PATH ?? '', HOME: root },
          scope,
          permissions: adapter.permissions(scope),
          instructions: 'Reply with one word.',
          omitAttribution: true,
          mcp: { name: 'fleetmind', command: process.execPath, args: [ECHO_MCP] },
        })
        const events: BotEvent[] = []
        for await (const event of adapter.send(handle, { taskId: 't', prompt: 'hello' }))
          events.push(event)
        expect(events.map((event) => (event.type === 'error' ? event.code : event.type))).toEqual([
          'text',
          'auth',
          'usage',
          'done',
        ])
      }
    }, 60_000)
  },
)

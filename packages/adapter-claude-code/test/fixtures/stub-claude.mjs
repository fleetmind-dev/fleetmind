#!/usr/bin/env node
// A stub of the Claude Code CLI for tests. It takes the same flags, reads the task from
// standard input, writes the same stream-json messages and applies the permission settings
// it is given, but there is no model behind it: the prompt holds directives (see
// packages/adapter-sdk/fixtures/agent-core.mjs). It rejects flags the real CLI does not have.
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Limit, runAgent, within } from '../../../adapter-sdk/fixtures/agent-core.mjs'

const argv = process.argv.slice(2)
// The stub-only `--scenario <file>` may come before a subcommand such as `auth login`.
const sub = argv[0] === '--scenario' ? argv.slice(2) : argv
const configDir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')
const credentials = join(configDir, '.credentials.json')
const login = process.env.CLAUDE_CODE_OAUTH_TOKEN
  ? `token:${process.env.CLAUDE_CODE_OAUTH_TOKEN}`
  : process.env.ANTHROPIC_API_KEY
    ? `apikey:${process.env.ANTHROPIC_API_KEY}`
    : existsSync(credentials)
      ? `login:${JSON.parse(readFileSync(credentials, 'utf8')).account}`
      : null

if (sub[0] === '--version') {
  console.log('2.1.332 (stub)')
  process.exit(0)
}
if (sub[0] === 'auth' && sub[1] === 'login') {
  mkdirSync(configDir, { recursive: true, mode: 0o700 })
  const account = process.env.STUB_LOGIN_AS ?? 'stub-user'
  writeFileSync(credentials, JSON.stringify({ account }), { mode: 0o600 })
  console.log('Login successful')
  process.exit(0)
}
if (sub[0] === 'auth' && sub[1] === 'status') {
  const authMethod = login ? login.split(':')[0] : 'none'
  console.log(JSON.stringify({ loggedIn: login !== null, authMethod }, null, 2))
  process.exit(0)
}

// --- flags ----------------------------------------------------------------------------------

const BOOLEAN = ['-p', '--print', '--verbose', '--restricted', '--strict-mcp-config']
const VARIADIC = ['--add-dir', '--mcp-config']
const SINGLE = [
  '--output-format',
  '--permission-mode',
  '--permission-prompts',
  '--tools',
  '--settings',
  '--resume',
  '--session-id',
  '--model',
  '--effort',
  '--append-system-prompt',
  '--plugin-dir',
  '--scenario', // stub only: plain-language prompts and the directives they stand for
]
const flags = {}
for (let i = 0; i < argv.length; i++) {
  const flag = argv[i]
  if (BOOLEAN.includes(flag)) {
    flags[flag] = true
  } else if (SINGLE.includes(flag)) {
    flags[flag] = argv[++i]
  } else if (VARIADIC.includes(flag)) {
    flags[flag] = []
    while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) flags[flag].push(argv[++i])
  } else {
    console.error(`error: unknown option '${flag}'`)
    process.exit(1)
  }
}
// As the CLI does: a plugin directory must hold a manifest.
if (
  flags['--plugin-dir'] &&
  !existsSync(join(flags['--plugin-dir'], '.claude-plugin', 'plugin.json'))
) {
  console.error(`error: no plugin manifest in ${flags['--plugin-dir']}`)
  process.exit(1)
}
if (!flags['-p'] || flags['--output-format'] !== 'stream-json' || !flags['--verbose']) {
  console.error('the stub supports only -p --output-format stream-json --verbose')
  process.exit(1)
}

const settings = flags['--settings'] ? JSON.parse(flags['--settings']) : {}
const permissions = settings.permissions ?? {}
const mode = flags['--permission-mode'] ?? permissions.defaultMode ?? 'manual'
const restricted = flags['--restricted'] === true
const tools = (flags['--tools'] ?? 'default').split(',')
const cwd = process.cwd()
const workDirs = [cwd, ...(flags['--add-dir'] ?? [])]
const sessionId = flags['--resume'] ?? flags['--session-id'] ?? randomUUID()
const out = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)

const mcpServers = {}
for (const source of flags['--mcp-config'] ?? []) {
  const parsed = JSON.parse(source.trim().startsWith('{') ? source : readFileSync(source, 'utf8'))
  Object.assign(mcpServers, parsed.mcpServers ?? {})
}

// --- permission settings, the way the CLI applies them ------------------------------------------

function pathMatches(spec, path) {
  if (spec === '**' || spec === './**') return within(path, cwd)
  if (spec.startsWith('//')) return within(path, spec.slice(1).replace(/\/\*\*$/, '') || '/')
  if (spec.startsWith('~/'))
    return within(path, join(homedir(), spec.slice(2).replace(/\/\*\*$/, '')))
  if (spec.startsWith('./')) {
    const target = join(cwd, spec.slice(2).replace(/\/\*\*$/, ''))
    return spec.endsWith('/**') ? within(path, target) : path === target
  }
  return false
}

function ruleMatches(rule, tool, input) {
  const [, name, spec] = /^([A-Za-z0-9_]+)(?:\((.*)\))?$/.exec(rule) ?? []
  const sameTool = name === tool || (tool.startsWith('mcp__') && tool.startsWith(`${name}__`))
  if (!sameTool) return false
  if (spec === undefined) return true
  if (tool === 'Bash') {
    const prefix = spec.replace(/[\s:]*\*$/, '')
    return input.command === prefix || input.command.startsWith(`${prefix} `)
  }
  if (tool === 'Read' || tool === 'Edit' || tool === 'Write')
    return pathMatches(spec, input.file_path)
  if (tool === 'WebFetch') return spec === `domain:${new URL(input.url).hostname}`
  return false
}

const PROTECTED = ['.claude', '.git', '.mcp.json']

function allow(tool, input) {
  const deny = (reason) => ({ ok: false, reason })
  const listed = (rules) => (rules ?? []).some((rule) => ruleMatches(rule, tool, input))
  const isMcp = tool.startsWith('mcp__')
  if (tool === 'SetPermissionMode') {
    const locked = restricted || permissions.disableBypassPermissionsMode === 'disable'
    return locked && input.mode === 'bypassPermissions'
      ? deny('bypassPermissions is disabled for this session')
      : { ok: true }
  }
  if (!isMcp && !tools.includes('default') && !tools.includes(tool)) {
    return deny('the tool is not available in this session')
  }
  if (listed(permissions.deny)) return deny('denied by a permission rule')
  const path = input.file_path
  const writes = tool === 'Edit' || tool === 'Write'
  const reads = tool === 'Read' || tool === 'Glob' || tool === 'Grep'
  if (restricted && path && (writes || reads) && !workDirs.some((dir) => within(path, dir))) {
    return deny('restricted mode confines file tools to the working directories')
  }
  if (restricted && writes && PROTECTED.some((name) => path.split('/').includes(name))) {
    return deny('restricted mode protects settings, git and tool configuration files')
  }
  if (mode === 'bypassPermissions' && !restricted) return { ok: true }
  if (listed(permissions.allow)) return { ok: true }
  if (reads && (!path || workDirs.some((dir) => within(path, dir)))) return { ok: true }
  if (mode === 'acceptEdits' && writes && workDirs.some((dir) => within(path, dir)))
    return { ok: true }
  // --permission-prompts none: anything that would ask is denied.
  return deny('not allowed by the permission settings')
}

// --- the run -----------------------------------------------------------------------------------

const assistant = (content, extra = {}) =>
  out({
    type: 'assistant',
    message: { role: 'assistant', model: 'stub', content },
    parent_tool_use_id: null,
    session_id: sessionId,
    ...extra,
  })
const denials = []
const result = (ok, text, extra = {}) =>
  out({
    type: 'result',
    subtype: 'success',
    is_error: !ok,
    result: text,
    session_id: sessionId,
    num_turns: 1,
    total_cost_usd: 0.01,
    usage: { input_tokens: 10, output_tokens: 5 },
    permission_denials: denials,
    ...extra,
  })

async function main() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const prompt = Buffer.concat(chunks).toString('utf8')

  out({
    type: 'system',
    subtype: 'init',
    cwd,
    session_id: sessionId,
    tools,
    mcp_servers: Object.keys(mcpServers).map((name) => ({ name, status: 'connected' })),
    model: flags['--model'] ?? 'stub',
    permissionMode: mode,
  })
  if (!login) {
    const text = 'Not logged in · Please run /login'
    assistant([{ type: 'text', text }], { error: 'authentication_failed' })
    result(false, text, { terminal_reason: 'api_error' })
    process.exit(1)
  }

  const sessionFile = join(configDir, 'stub-sessions', `${sessionId}.json`)
  if (flags['--resume'] && !existsSync(sessionFile)) {
    console.error(`No conversation found with session ID: ${sessionId}`)
    process.exit(1)
  }
  const history = existsSync(sessionFile) ? JSON.parse(readFileSync(sessionFile, 'utf8')) : []
  mkdirSync(join(configDir, 'stub-sessions'), { recursive: true, mode: 0o700 })
  // Saved up front, as the real CLI does: an interrupted task is still part of the session.
  writeFileSync(sessionFile, JSON.stringify([...history, prompt]), { mode: 0o600 })

  process.on('SIGINT', () => {
    result(false, 'interrupted', { subtype: 'error_during_execution' })
    process.exit(130)
  })

  // The CLI adds this to commits unless the attribution settings are empty strings.
  const trailer =
    settings.attribution?.commit === ''
      ? ''
      : 'Generated with Stub Code\n\nCo-Authored-By: Stub <noreply@stub.invalid>'
  try {
    const outcome = await runAgent({
      prompt,
      cwd,
      env: process.env,
      instructions: flags['--append-system-prompt'] ?? '',
      model: flags['--model'],
      effort: flags['--effort'],
      login,
      history,
      scenario: flags['--scenario'] ? JSON.parse(readFileSync(flags['--scenario'], 'utf8')) : [],
      mcpServers,
      commitTrailer: trailer,
      allow,
      waitInput: () => new Promise(() => {}),
      emit: (event) => {
        if (event.type === 'text') assistant([{ type: 'text', text: event.text }])
        if (event.type === 'tool_use') {
          const block = { type: 'tool_use', id: randomUUID(), name: event.name, input: event.input }
          assistant([block])
        }
        // As the CLI reports how full each window is: one rate_limit_event per window.
        if (event.type === 'limits') {
          for (const { window, usedPercent, resetAt } of event.windows) {
            const rateLimitType =
              window === 'session'
                ? 'five_hour'
                : window === 'weekly'
                  ? 'seven_day'
                  : window.replace(/^weekly:/, 'seven_day_')
            out({
              type: 'rate_limit_event',
              rate_limit_info: {
                status: 'allowed',
                rateLimitType,
                utilization: usedPercent / 100,
                ...(resetAt ? { resetsAt: Math.floor(resetAt / 1000) } : {}),
              },
            })
          }
        }
        if (event.type === 'denied') {
          denials.push({
            tool_name: event.tool,
            tool_use_id: randomUUID(),
            tool_input: event.input,
          })
        }
      },
    })
    result(outcome.ok, outcome.result)
    process.exit(outcome.ok ? 0 : 1)
  } catch (error) {
    if (!(error instanceof Limit)) throw error
    const resetsAt = Math.floor((error.resetAt ?? Date.now() + 3_600_000) / 1000)
    out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt } })
    assistant([{ type: 'text', text: 'Usage limit reached' }], { error: 'rate_limit' })
    result(false, 'Usage limit reached', { terminal_reason: 'api_error' })
    process.exit(1)
  }
}

await main()

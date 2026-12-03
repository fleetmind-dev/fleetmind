import { randomUUID } from 'node:crypto'
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type AdapterCapabilities,
  type BotEvent,
  type BotHandle,
  type ProfileHealth,
  type ProviderAdapter,
  type Running,
  run,
  type StartSpec,
  type TaskInput,
  terminate,
  type UsageSnapshot,
} from '@fleetmind/adapter-sdk'
import type { Scope } from '@fleetmind/protocol'
import { ClaudePermissions, claudePermissions, MCP_SERVER } from './permissions.js'
import { interpret, type StreamState } from './stream.js'

export * from './permissions.js'
export * from './stream.js'

export interface ClaudeCodeOptions {
  /** The CLI to run. Tests point this at a stub. */
  command?: string[]
}

interface Session {
  spec: StartSpec
  permissions: ClaudePermissions
  /** Known once the CLI reported it, or given by `resume`. */
  sessionRef?: string
  running?: Running
  stopping?: boolean
  usage: UsageSnapshot | null
  /** A plugin of this worker alone that carries its skills, when it has any. */
  pluginDir?: string
}

/**
 * Runs the unmodified Claude Code CLI, one `claude -p` process per task (PLAN 5.8, 5.10).
 * There is no interactive session and no peer messaging: the task goes in on standard input
 * and stream-json comes out. Permissions come from the scope, never from the worker.
 */
export class ClaudeCodeAdapter implements ProviderAdapter {
  readonly id = 'claude-code'
  /** A CLI session with tools; PLAN 5.4 gives 1024 MB as the example. */
  readonly minFreeMemMB = 1024
  readonly attributionControls = ['attribution.commit', 'attribution.pr']
  private readonly command: string[]
  private readonly sessions = new Map<string, Session>()

  constructor(options: ClaudeCodeOptions = {}) {
    this.command = options.command ?? ['claude']
  }

  capabilities(): AdapterCapabilities {
    return {
      streaming: true,
      resume: true,
      usageReport: true,
      auth: ['subscription', 'apiKey'],
      // The CLI's own aliases, which follow the latest model of each family.
      models: ['opus', 'sonnet', 'haiku'],
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    }
  }

  permissions(scope: Scope): Record<string, unknown> {
    return claudePermissions(scope)
  }

  loginCommand(profileDir: string): { argv: string[]; env: Record<string, string> } {
    return { argv: [...this.command, 'auth', 'login'], env: { CLAUDE_CONFIG_DIR: profileDir } }
  }

  async checkProfile(profileDir: string): Promise<ProfileHealth> {
    const running = run([...this.command, 'auth', 'status', '--json'], {
      cwd: profileDir,
      env: { PATH: process.env.PATH ?? '', HOME: profileDir, CLAUDE_CONFIG_DIR: profileDir },
    })
    let output = ''
    for await (const line of running.lines) output += line
    await running.exit
    try {
      const status = JSON.parse(output) as { loggedIn?: boolean; authMethod?: string }
      return { loggedIn: status.loggedIn === true, detail: status.authMethod }
    } catch {
      return { loggedIn: false, detail: running.stderr().trim() || 'the CLI gave no status' }
    }
  }

  async start(spec: StartSpec): Promise<BotHandle> {
    const permissions = ClaudePermissions.parse(spec.permissions)
    if (permissions.mode === 'bypassPermissions' && spec.scope.tier !== 'bypass') {
      throw new Error('permission settings ask for bypass but the scope tier does not')
    }
    const handle: BotHandle = { id: randomUUID(), adapter: this.id, sessionRef: spec.resume }
    this.sessions.set(handle.id, {
      spec,
      permissions,
      sessionRef: spec.resume,
      usage: null,
      pluginDir: this.skillsPlugin(spec),
    })
    return handle
  }

  private argv(session: Session): string[] {
    const { spec, permissions } = session
    const settings = {
      ...permissions.settings,
      // Empty strings switch off the CLI's commit and pull request attribution (PLAN 5.17).
      ...(spec.omitAttribution ? { attribution: { commit: '', pr: '' } } : {}),
    }
    const mcp = spec.mcp && {
      mcpServers: { [MCP_SERVER]: { command: spec.mcp.command, args: spec.mcp.args } },
    }
    return [
      ...this.command,
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      permissions.mode,
      // Nothing is ever asked: what the rules do not allow is denied.
      '--permission-prompts',
      'none',
      ...(permissions.restricted ? ['--restricted'] : []),
      '--tools',
      permissions.tools.join(','),
      '--settings',
      JSON.stringify(settings),
      // Only the node's bridge: MCP files in a repository or a profile are ignored.
      '--strict-mcp-config',
      ...(mcp ? ['--mcp-config', this.mcpConfig(spec, mcp)] : []),
      ...(spec.scope.fsRoots.length > 0 ? ['--add-dir', ...spec.scope.fsRoots] : []),
      ...(session.pluginDir ? ['--plugin-dir', session.pluginDir] : []),
      ...(session.sessionRef ? ['--resume', session.sessionRef] : ['--session-id', randomUUID()]),
      ...(spec.model ? ['--model', spec.model] : []),
      ...(spec.effort ? ['--effort', spec.effort] : []),
      ...(spec.instructions ? ['--append-system-prompt', spec.instructions] : []),
    ]
  }

  /**
   * The worker's skills as a plugin the CLI loads with `--plugin-dir`: a copy in the worker's
   * private directory, so it sees these and no other, and nothing it does there outlives it.
   */
  private skillsPlugin(spec: StartSpec): string | undefined {
    if (!spec.skills?.length || !spec.privateDir) return undefined
    const root = join(spec.privateDir, 'skills-plugin')
    rmSync(root, { recursive: true, force: true })
    mkdirSync(join(root, '.claude-plugin'), { recursive: true, mode: 0o700 })
    writeFileSync(
      join(root, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'fleetmind-skills', description: 'Skills this worker may use' }),
    )
    for (const skill of spec.skills) {
      cpSync(skill.dir, join(root, 'skills', skill.name), { recursive: true, dereference: false })
    }
    return root
  }

  /**
   * The MCP configuration as the CLI takes it: a file of this worker alone where the node gave
   * a place for one (so it is in no argument list), otherwise the JSON itself.
   */
  private mcpConfig(spec: StartSpec, mcp: object): string {
    if (!spec.privateDir) return JSON.stringify(mcp)
    const file = join(spec.privateDir, 'mcp.json')
    writeFileSync(file, JSON.stringify(mcp), { mode: 0o600 })
    return file
  }

  private env(spec: StartSpec): Record<string, string> {
    const credential = spec.credential
    return {
      ...spec.env,
      CLAUDE_CONFIG_DIR: spec.profileDir,
      DISABLE_AUTOUPDATER: '1',
      ...(credential?.kind === 'oauthToken' ? { CLAUDE_CODE_OAUTH_TOKEN: credential.value } : {}),
      ...(credential?.kind === 'apiKey' ? { ANTHROPIC_API_KEY: credential.value } : {}),
    }
  }

  async *send(handle: BotHandle, task: TaskInput): AsyncGenerator<BotEvent> {
    const session = this.sessions.get(handle.id)
    if (!session) throw new Error('unknown or stopped session')
    const { spec } = session
    const argv = this.argv(session)
    // The prompt goes in on standard input: never argv, where other processes could read it.
    const running = run(spec.wrap ? spec.wrap(argv) : argv, {
      cwd: spec.workdir,
      env: this.env(spec),
      input: task.prompt,
    })
    session.running = running
    const state: StreamState = { finished: false, limitReported: false }
    try {
      for await (const line of running.lines) {
        let message: unknown
        try {
          message = JSON.parse(line)
        } catch {
          continue
        }
        for (const event of interpret(message, state)) yield event
        if (state.sessionRef) {
          session.sessionRef = state.sessionRef
          handle.sessionRef = state.sessionRef
        }
        if (state.usage) session.usage = state.usage
      }
      const exit = await running.exit
      if (!state.finished) {
        if (!session.stopping) {
          const how = exit.signal ?? `code ${exit.code}`
          const stderr = running.stderr().trim()
          const message = `the CLI exited with ${how}${stderr ? `: ${stderr}` : ''}`
          yield { type: 'error', code: 'crashed', message }
        }
        yield {
          type: 'done',
          ok: false,
          result: session.stopping ? 'stopped' : undefined,
          sessionRef: session.sessionRef,
        }
      }
    } finally {
      // The consumer may stop reading early; never leave the process behind.
      await terminate(running, 'kill')
      session.running = undefined
    }
  }

  async stop(handle: BotHandle, mode: 'graceful' | 'kill'): Promise<void> {
    const session = this.sessions.get(handle.id)
    if (!session) return
    session.stopping = true
    if (session.running) await terminate(session.running, mode)
    this.sessions.delete(handle.id)
  }

  async usage(handle: BotHandle): Promise<UsageSnapshot | null> {
    return this.sessions.get(handle.id)?.usage ?? null
  }
}

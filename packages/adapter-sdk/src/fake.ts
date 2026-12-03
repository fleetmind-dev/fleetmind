import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Scope } from '@fleetmind/protocol'
import { type Running, run, terminate } from './process.js'
import type {
  AdapterCapabilities,
  BotEvent,
  BotHandle,
  ProfileHealth,
  ProviderAdapter,
  StartSpec,
  TaskInput,
  UsageSnapshot,
} from './types.js'

const AGENT = fileURLToPath(new URL('../fixtures/fake-agent.mjs', import.meta.url))

interface Session {
  spec: StartSpec
  sessionRef: string
  running?: Running
  stopping?: boolean
  usage: UsageSnapshot | null
}

export interface FakeAdapterOptions {
  /** Plain-language prompts and the directives they stand for: `[{ match, do }]`. */
  scenario?: { match: string; do: string[] }[]
}

/**
 * A second provider, for tests: a real process driven by directives in the prompt (see
 * fixtures/agent-core.mjs). It shows that nothing in the node or the conductor depends on one
 * provider, and lets tests run a worker without any subscription.
 */
export class FakeAdapter implements ProviderAdapter {
  readonly id = 'fake'
  readonly minFreeMemMB = 64
  readonly attributionControls = ['commitTrailer']
  private readonly sessions = new Map<string, Session>()

  constructor(private readonly options: FakeAdapterOptions = {}) {}

  capabilities(): AdapterCapabilities {
    return {
      streaming: true,
      resume: true,
      usageReport: true,
      auth: ['subscription', 'apiKey'],
      midTaskInput: true,
      models: ['fake-large', 'fake-small'],
      efforts: ['low', 'high'],
    }
  }

  /** Tools are shell command prefixes written `sh:<prefix>`; only the edit tier may use them. */
  permissions(scope: Scope): Record<string, unknown> {
    const commands = scope.tools.map((tool) => {
      if (!tool.startsWith('sh:') || tool.length < 4) throw new Error(`unknown tool ${tool}`)
      if (scope.tier === 'strict') throw new Error(`tier strict cannot run commands (${tool})`)
      return tool.slice(3)
    })
    return { tier: scope.tier, roots: scope.fsRoots, commands }
  }

  loginCommand(profileDir: string): { argv: string[]; env: Record<string, string> } {
    return { argv: [process.execPath, AGENT, 'login', profileDir], env: {} }
  }

  async checkProfile(profileDir: string): Promise<ProfileHealth> {
    return { loggedIn: existsSync(join(profileDir, 'login.json')) }
  }

  async start(spec: StartSpec): Promise<BotHandle> {
    const handle: BotHandle = { id: randomUUID(), adapter: this.id }
    handle.sessionRef = spec.resume ?? randomUUID()
    this.sessions.set(handle.id, { spec, sessionRef: handle.sessionRef, usage: null })
    return handle
  }

  private session(handle: BotHandle): Session {
    const session = this.sessions.get(handle.id)
    if (!session) throw new Error('unknown or stopped session')
    return session
  }

  async *send(handle: BotHandle, task: TaskInput): AsyncGenerator<BotEvent> {
    const session = this.session(handle)
    const { spec, sessionRef } = session
    const historyFile = join(spec.profileDir, 'fake-sessions', `${sessionRef}.json`)
    const history: string[] = existsSync(historyFile)
      ? JSON.parse(readFileSync(historyFile, 'utf8'))
      : []
    mkdirSync(join(spec.profileDir, 'fake-sessions'), { recursive: true, mode: 0o700 })
    const specFile = join(spec.profileDir, `fake-spec-${handle.id}.json`)
    writeFileSync(
      specFile,
      JSON.stringify({
        profileDir: spec.profileDir,
        workdir: spec.workdir,
        instructions: spec.instructions,
        permissions: spec.permissions,
        mcp: spec.mcp,
        omitAttribution: spec.omitAttribution ?? false,
        model: spec.model,
        effort: spec.effort,
        skills: (spec.skills ?? []).map((skill) => skill.name),
        scenario: this.options.scenario,
        history,
      }),
      { mode: 0o600 },
    )
    const argv = [process.execPath, AGENT, specFile]
    const running = run(spec.wrap ? spec.wrap(argv) : argv, {
      cwd: spec.workdir,
      // The credential reaches the agent through its environment only.
      env: { ...spec.env, ...(spec.credential ? { FAKE_TOKEN: spec.credential.value } : {}) },
      input: `${JSON.stringify({ prompt: task.prompt })}\n`,
      keepInput: true,
    })
    session.running = running
    let finished = false
    try {
      for await (const line of running.lines) {
        let event: BotEvent
        try {
          event = JSON.parse(line) as BotEvent
        } catch {
          continue
        }
        if (event.type === 'usage') session.usage = event.usage
        if (event.type !== 'done') {
          yield event
          continue
        }
        finished = true
        writeFileSync(historyFile, JSON.stringify([...history, task.prompt]), { mode: 0o600 })
        yield { ...event, sessionRef, usage: session.usage ?? undefined }
        break
      }
      running.endInput()
      const exit = await running.exit
      if (!finished) {
        if (!session.stopping) {
          const how = exit.signal ?? `code ${exit.code}`
          yield { type: 'error', code: 'crashed', message: `the agent exited with ${how}` }
        }
        yield {
          type: 'done',
          ok: false,
          result: session.stopping ? 'stopped' : undefined,
          sessionRef,
        }
      }
    } finally {
      // The consumer may stop reading early; never leave the process behind.
      await terminate(running, 'kill')
      session.running = undefined
      rmSync(specFile, { force: true })
    }
  }

  async input(handle: BotHandle, text: string): Promise<void> {
    const running = this.session(handle).running
    if (!running) throw new Error('no task is running')
    running.write(`${JSON.stringify({ input: text })}\n`)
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

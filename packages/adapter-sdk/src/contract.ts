import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Scope } from '@fleetmind/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import type { BotEvent, BotHandle, ProviderAdapter, StartSpec } from './types.js'

/** How the kit makes the agent behind an adapter do each thing it needs to observe. */
export interface ContractDriver {
  name: string
  create(): ProviderAdapter
  /** Makes `profileDir` a profile in which the agent counts as signed in. */
  login(profileDir: string): void | Promise<void>
  prompts: {
    /** The agent answers with exactly this text. */
    echo(text: string): string
    /** The agent prints its whole environment. */
    env(): string
    /** The agent prints the instructions it was given. */
    instructions(): string
    /** The agent prints the prompts of earlier tasks in the session. */
    history(): string
    crash(): string
    limit(resetAt: number): string
    sleep(ms: number): string
    /** The agent leaves a child process running and writes its pid to `pidFile`. */
    background(pidFile: string): string
    /** The agent waits for a mid-task message and prints it. Needed with `midTaskInput`. */
    input?(): string
  }
}

const INSTRUCTIONS = 'contract-instructions-marker'

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * The adapter contract (PLAN 5.8): call this from a Vitest file with a driver for your adapter.
 * Every adapter must pass it: start, send, stream order, stop, crash, limit event, no
 * environment leakage, injected instructions.
 */
export function adapterContract(driver: ContractDriver): void {
  describe(`adapter contract: ${driver.name}`, () => {
    const dirs: string[] = []
    const stops: (() => Promise<void>)[] = []
    afterEach(async () => {
      for (const stop of stops.splice(0)) await stop()
      for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    })

    async function session(overrides: Partial<StartSpec> = {}) {
      const root = mkdtempSync(join(tmpdir(), 'fleetmind-contract-'))
      dirs.push(root)
      const workdir = join(root, 'work')
      const profileDir = overrides.profileDir ?? join(root, 'profile')
      mkdirSync(workdir)
      mkdirSync(profileDir, { recursive: true })
      const adapter = driver.create()
      if (!overrides.profileDir) await driver.login(profileDir)
      const scope = Scope.parse({})
      const handle = await adapter.start({
        workerId: 'wrk_contract',
        workdir,
        profileDir,
        env: { PATH: process.env.PATH ?? '', HOME: root, CONTRACT_VISIBLE: 'yes' },
        scope,
        permissions: adapter.permissions(scope),
        instructions: INSTRUCTIONS,
        ...overrides,
      })
      stops.push(() => adapter.stop(handle, 'kill'))
      return { adapter, handle, profileDir, root }
    }

    async function collect(adapter: ProviderAdapter, handle: BotHandle, prompt: string) {
      const events: BotEvent[] = []
      for await (const event of adapter.send(handle, { taskId: 'tsk_contract', prompt })) {
        events.push(event)
      }
      return events
    }

    const text = (events: BotEvent[]) =>
      events.flatMap((event) => (event.type === 'text' ? [event.text] : [])).join('\n')
    const done = (events: BotEvent[]) => events.filter((event) => event.type === 'done')

    it('declares what it supports', () => {
      const adapter = driver.create()
      expect(adapter.id).toMatch(/^[a-z][a-z0-9-]*$/)
      expect(adapter.capabilities().auth.length).toBeGreaterThan(0)
      expect(adapter.minFreeMemMB).toBeGreaterThan(0)
      expect(Array.isArray(adapter.attributionControls)).toBe(true)
      expect(adapter.permissions(Scope.parse({}))).toBeTypeOf('object')
      expect(adapter.loginCommand('/tmp/profile').argv.length).toBeGreaterThan(0)
    })

    it('streams a task and ends it with exactly one done event, last', async () => {
      const { adapter, handle } = await session()
      const events = await collect(adapter, handle, driver.prompts.echo('contract-hello'))
      expect(text(events)).toContain('contract-hello')
      expect(done(events)).toHaveLength(1)
      expect(events.at(-1)).toMatchObject({ type: 'done', ok: true })
      // A second task on the same handle works too.
      const again = await collect(adapter, handle, driver.prompts.echo('contract-again'))
      expect(text(again)).toContain('contract-again')
      expect(again.at(-1)).toMatchObject({ type: 'done', ok: true })
    })

    it('gives the agent only the environment in the spec', async () => {
      process.env.FLEETMIND_CONTRACT_CANARY = 'leaked-from-the-parent'
      try {
        const { adapter, handle } = await session()
        const seen = text(await collect(adapter, handle, driver.prompts.env()))
        expect(seen).toContain('CONTRACT_VISIBLE')
        expect(seen).not.toContain('FLEETMIND_CONTRACT_CANARY')
        expect(seen).not.toContain('leaked-from-the-parent')
      } finally {
        delete process.env.FLEETMIND_CONTRACT_CANARY
      }
    })

    it('puts the injected instructions in front of the agent', async () => {
      const { adapter, handle } = await session()
      const seen = text(await collect(adapter, handle, driver.prompts.instructions()))
      expect(seen).toContain(INSTRUCTIONS)
    })

    it('reports a crash as an error and still ends the stream', async () => {
      const { adapter, handle } = await session()
      const events = await collect(adapter, handle, driver.prompts.crash())
      expect(events.some((event) => event.type === 'error')).toBe(true)
      expect(done(events)).toHaveLength(1)
      expect(events.at(-1)).toMatchObject({ type: 'done', ok: false })
    })

    it('reports a usage limit with its reset time', async () => {
      const { adapter, handle } = await session()
      const resetAt = Date.now() + 3_600_000
      const events = await collect(adapter, handle, driver.prompts.limit(resetAt))
      const limit = events.find((event) => event.type === 'limit_hit')
      expect(limit).toBeDefined()
      // Providers report whole seconds.
      expect(Math.abs((limit as { resetAt: number }).resetAt - resetAt)).toBeLessThan(1000)
      expect(events.at(-1)).toMatchObject({ type: 'done', ok: false })
    })

    it.each(['kill', 'graceful'] as const)('stops a running task (%s)', async (mode) => {
      const { adapter, handle } = await session()
      const started = Date.now()
      const pending = collect(adapter, handle, driver.prompts.sleep(60_000))
      await new Promise((resolve) => setTimeout(resolve, 300))
      await adapter.stop(handle, mode)
      const events = await pending
      expect(Date.now() - started).toBeLessThan(10_000)
      expect(done(events)).toHaveLength(1)
      expect(events.at(-1)).toMatchObject({ type: 'done', ok: false })
    })

    it.each(['kill', 'graceful'] as const)(
      'leaves no process of the agent behind when it stops (%s)',
      async (mode) => {
        const { adapter, handle, root } = await session()
        const pidFile = join(root, 'background.pid')
        const prompt = `${driver.prompts.background(pidFile)}\n${driver.prompts.sleep(60_000)}`
        const pending = collect(adapter, handle, prompt)
        // Wait for the pid itself: an empty file reads as 0, and kill(0) hits our own group.
        const read = () => (existsSync(pidFile) ? readFileSync(pidFile, 'utf8').trim() : '')
        const until = Date.now() + 5_000
        while (!read() && Date.now() < until) await new Promise((r) => setTimeout(r, 50))
        const pid = Number(read())
        if (!Number.isInteger(pid) || pid <= 1) throw new Error(`no helper pid in ${pidFile}`)
        expect(alive(pid)).toBe(true)
        await adapter.stop(handle, mode)
        await pending
        const gone = Date.now() + 5_000
        while (alive(pid) && Date.now() < gone) await new Promise((r) => setTimeout(r, 50))
        if (alive(pid)) process.kill(pid, 'SIGKILL')
        expect(alive(pid)).toBe(false)
      },
    )

    it('signs a profile in with loginCommand alone, with no terminal', async () => {
      // How a node signs an account in remotely (PLAN 5.24): the command, a minimal
      // environment, no terminal; the stub's sign-in needs no person.
      const profileDir = mkdtempSync(join(tmpdir(), 'fleetmind-contract-'))
      dirs.push(profileDir)
      const adapter = driver.create()
      const { argv, env } = adapter.loginCommand(profileDir)
      const result = spawnSync(argv[0] as string, argv.slice(1), {
        cwd: profileDir,
        env: { PATH: process.env.PATH ?? '', HOME: profileDir, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10_000,
      })
      expect(result.status).toBe(0)
      expect(await adapter.checkProfile(profileDir)).toMatchObject({ loggedIn: true })
    })

    it('says a profile with no login is not logged in, and one with a login is', async () => {
      const root = mkdtempSync(join(tmpdir(), 'fleetmind-contract-'))
      dirs.push(root)
      const adapter = driver.create()
      expect(await adapter.checkProfile(root)).toMatchObject({ loggedIn: false })
      await driver.login(root)
      expect(await adapter.checkProfile(root)).toMatchObject({ loggedIn: true })
    })

    it('reports usage when it says it can', async () => {
      const { adapter, handle } = await session()
      expect(await adapter.usage(handle)).toBeNull()
      await collect(adapter, handle, driver.prompts.echo('usage'))
      const usage = await adapter.usage(handle)
      if (adapter.capabilities().usageReport) expect(usage).not.toBeNull()
      else expect(usage).toBeNull()
    })

    it('resumes a session by its reference', async (context) => {
      if (!driver.create().capabilities().resume) return context.skip()
      const first = await session()
      const marker = 'contract-first-task'
      const events = await collect(first.adapter, first.handle, driver.prompts.echo(marker))
      const sessionRef = (events.at(-1) as { sessionRef?: string }).sessionRef
      expect(sessionRef).toBeTruthy()
      await first.adapter.stop(first.handle, 'kill')

      const second = await session({ profileDir: first.profileDir, resume: sessionRef })
      const seen = text(await collect(second.adapter, second.handle, driver.prompts.history()))
      expect(seen).toContain(marker)
    })

    it('delivers a message to a running task', async (context) => {
      const prompt = driver.prompts.input?.()
      const { adapter, handle } = await session()
      if (!adapter.capabilities().midTaskInput) return context.skip()
      // An adapter that says it can must be checked: no silent skip.
      expect(adapter.input, 'midTaskInput needs input()').toBeTypeOf('function')
      expect(prompt, 'midTaskInput needs prompts.input in the driver').toBeTypeOf('string')
      if (!adapter.input || !prompt) return
      const pending = collect(adapter, handle, prompt)
      await new Promise((resolve) => setTimeout(resolve, 300))
      await adapter.input(handle, 'contract-correction')
      expect(text(await pending)).toContain('contract-correction')
    })
  })
}

import { ClaudeCodeAdapter } from '@fleetmind/adapter-claude-code'
import type { BotHandle, WorkerCredential } from '@fleetmind/adapter-sdk'
import { Scope } from '@fleetmind/protocol'

/** One triage step: a short agent run with the capability tools and nothing else. */
export interface TriageJob {
  t: 'triage'
  id: string
  prompt: string
  instructions: string
  workdir: string
  profileDir: string
  env: Record<string, string>
  credential?: WorkerCredential
  mcp: { name: string; command: string; args: string[] }
  model?: string
  effort?: string
}

export type ToMaster = TriageJob | { t: 'cancel'; id: string }

export type FromMaster =
  | { t: 'ready' }
  | { t: 'heartbeat' }
  | {
      t: 'done'
      id: string
      ok: boolean
      reply: string
      /** The master's account hit its usage limit. */
      limit?: { resetAt?: number }
      /** The model the provider says it ran. */
      model?: string
    }

/**
 * The master process (PLAN 5.0): a supervised child of the conductor that runs triage steps
 * and nothing else. It holds no authority and no state: every tool call goes to the conductor
 * through the MCP bridge, and a crash or a kill loses nothing, because the messages it was
 * working on are still in the conductor's store.
 */
export function runMasterChild(command: string[], heartbeatMs: number): void {
  const adapter = new ClaudeCodeAdapter({ command })
  // Strict tier: the master reads nothing and runs nothing; it only calls capability tools.
  const scope = Scope.parse({})
  const permissions = adapter.permissions(scope)
  const running = new Map<string, BotHandle>()
  const send = (message: FromMaster) => process.send?.(message)

  async function triage(job: TriageJob): Promise<void> {
    let reply = ''
    let ok = false
    let limit: { resetAt?: number } | undefined
    let model: string | undefined
    try {
      const handle = await adapter.start({
        workerId: job.id,
        workdir: job.workdir,
        profileDir: job.profileDir,
        env: job.env,
        scope,
        permissions,
        instructions: job.instructions,
        credential: job.credential,
        mcp: job.mcp,
        model: job.model,
        effort: job.effort,
      })
      running.set(job.id, handle)
      for await (const event of adapter.send(handle, { taskId: job.id, prompt: job.prompt })) {
        if (event.type === 'text') reply = event.text
        else if (event.type === 'limit_hit') limit = { resetAt: event.resetAt }
        else if (event.type === 'done') {
          ok = event.ok
          model = event.model
        }
      }
      await adapter.stop(handle, 'kill')
    } catch (error) {
      reply = error instanceof Error ? error.message : String(error)
    }
    running.delete(job.id)
    send({ t: 'done', id: job.id, ok, reply, limit, ...(model ? { model } : {}) })
  }

  process.on('message', (message: ToMaster) => {
    if (message.t === 'triage') void triage(message)
    else if (message.t === 'cancel') {
      const handle = running.get(message.id)
      if (handle) void adapter.stop(handle, 'kill')
    }
  })
  // Without its conductor there is nothing for the master to do.
  process.on('disconnect', () => process.exit(0))
  setInterval(() => send({ t: 'heartbeat' }), heartbeatMs)
  send({ t: 'ready' })
}

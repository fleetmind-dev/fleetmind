import { type Logger, newId } from '@fleetmind/core'
import type { Connections } from './connections.js'
import { r } from './replies.js'
import type { Settings } from './settings.js'
import type { PendingWriteRow, Store, ThreadRow, WorkerRow } from './store.js'
import type { Threads, ThreadVerdict } from './threads.js'
import type { Workers } from './workers.js'

/** What a node's outbound-write gate reports about one write (PLAN 5.17). */
interface GateEvent {
  outcome: 'blocked' | 'rerouted' | 'no_route' | 'written'
  channel?: string
  service: string
  connection?: string
  item: string
  rules?: string[]
  matches?: string[]
  hashes?: string[]
  attempt?: number
  /** For `no_route`: what was to be written, so it can be made once a route exists. */
  write?: string
}

export interface AttributionDeps {
  store: Store
  workers: Workers
  threads: Threads
  connections: Connections
  settings: Settings
  log: Logger
}

/** Blocked attempts on one item after which the thread asks the operator. */
const ASK_AFTER = 3

/**
 * The conductor's side of "omit AI attribution" (PLAN 5.17). The gate itself is on the node;
 * here its decisions become audit entries, a question to the operator when a worker keeps
 * being blocked, a failed thread when a write stayed undone, and a write that waits, with its
 * thread, for a route that does not brand it.
 */
export class Attribution {
  constructor(private readonly deps: AttributionDeps) {
    deps.workers.on('event', (worker, event) => {
      if (event.type === 'attribution') {
        this.onGate(worker, JSON.parse(event.payload_json) as GateEvent)
      }
    })
    deps.threads.judge = (_thread, worker) => this.verdict(worker)
    deps.settings.on('changed', (key) => {
      if (key.startsWith('attribution.')) this.routeChanged()
    })
  }

  private onGate(worker: WorkerRow, event: GateEvent): void {
    const { store, threads } = this.deps
    const thread = store.threadOfWorker(worker.id)
    if (event.outcome === 'written') {
      // What the worker was refused before went out after all.
      for (const write of store.pendingWrites({ workerId: worker.id, service: event.service })) {
        store.resolvePendingWrite(write.id, 'retried')
      }
      return
    }
    const action = event.outcome === 'rerouted' ? 'attribution.rerouted' : 'attribution.blocked'
    store.audit(`worker:${worker.id}`, action, worker.id, {
      thread: thread?.id,
      service: event.service,
      connection: event.connection,
      channel: event.channel,
      item: event.item,
      rules: event.outcome === 'no_route' ? ['no-route'] : event.rules,
      hashes: event.hashes,
    })
    if (event.outcome === 'no_route') {
      const summary = event.write ?? event.item
      const known = store
        .pendingWrites({ workerId: worker.id, service: event.service })
        .some((write) => write.summary === summary)
      if (!known) {
        store.addPendingWrite({
          id: newId('pw'),
          threadId: thread?.id,
          workerId: worker.id,
          service: event.service,
          summary,
        })
      }
      threads.ask(
        worker.id,
        [
          r('attribution.noRouteWait', { service: event.service }),
          r('attribution.noRouteHow', { service: event.service }),
          r('attribution.noRouteGoesOn'),
        ].join('\n'),
        `noroute:${event.service}`,
      )
      return
    }
    if (event.attempt === ASK_AFTER) {
      const found = (event.matches ?? []).map((match) => `"${match}"`).join(', ')
      const what =
        event.outcome === 'rerouted'
          ? r('attribution.keepsUsing', { connection: event.connection })
          : r('attribution.creditsAi', { found })
      threads.ask(
        worker.id,
        r('attribution.stopped', {
          times: ASK_AFTER,
          item: event.item,
          service: event.service,
          what,
        }),
        `attribution:${event.item}`,
      )
    }
  }

  /**
   * At the end of a job: a write that was refused and never went out makes the thread a
   * failure, never a silent skip; one that waits for a route keeps the thread waiting.
   */
  private verdict(worker: WorkerRow): ThreadVerdict | undefined {
    const { store } = this.deps
    const last = new Map<string, GateEvent>()
    for (const row of store.events(worker.id)) {
      if (row.type !== 'attribution') continue
      const event = JSON.parse(row.payload_json) as GateEvent
      // A refused route is undone by any write to the service, which goes out by another
      // connection; a refused content only by that same write going out clean.
      const item = `${event.service}\n${event.item}`
      if (event.outcome === 'written') last.set(item, event)
      last.set(event.outcome === 'blocked' ? item : event.service, event)
    }
    const undone = [...last.values()].filter(
      (event) => event.outcome === 'blocked' || event.outcome === 'rerouted',
    )
    if (undone.length > 0) {
      const lines = undone.map((event) => {
        const rules = (event.rules ?? []).join(', ')
        return r('attribution.undoneLine', { item: event.item, service: event.service, rules })
      })
      return {
        state: 'failed',
        summary: r('attribution.undone', { lines: lines.join('; ') }),
      }
    }
    const waiting = store.pendingWrites({ workerId: worker.id })
    if (waiting.length === 0) return undefined
    const services = [...new Set(waiting.map((write) => write.service))].join(', ')
    return { state: 'waiting', note: r('attribution.waitsForRoute', { services }) }
  }

  /**
   * A connection was added or changed, or a branded route was accepted: the writes that
   * waited for exactly that are made now, each in its own thread.
   */
  routeChanged(service?: string): void {
    const { store, connections, settings } = this.deps
    const ready = new Map<string, PendingWriteRow[]>()
    for (const write of store.pendingWrites(service ? { service } : {})) {
      const worker = store.worker(write.worker_id)
      if (!worker || !write.thread_id) continue
      const where = { nodeId: worker.node_id, project: worker.project ?? undefined }
      const attribution = {
        omitAi: settings.get<boolean>('attribution.omitAi', where),
        allowBranded: settings.get<string[]>('attribution.allowBranded', where),
      }
      const { node_id: nodeId, account_id: accountId } = worker
      if (connections.hasWriteRoute(write.service, nodeId, accountId, attribution, where.project)) {
        ready.set(write.thread_id, [...(ready.get(write.thread_id) ?? []), write])
      }
    }
    for (const [threadId, writes] of ready) {
      const thread = store.thread(threadId)
      if (!thread || !this.resume(thread, writes)) continue
      for (const write of writes) {
        store.resolvePendingWrite(write.id, 'retried')
        store.audit('conductor', 'attribution.allowed', write.worker_id, {
          thread: threadId,
          service: write.service,
          reason: 'a route exists now',
        })
      }
    }
  }

  private resume(thread: ThreadRow, writes: PendingWriteRow[]): boolean {
    const services = [...new Set(writes.map((write) => write.service))].join(', ')
    const prompt = [
      `A write you could not make earlier can go out now. Make it through a connection that reaches ${services}:`,
      ...writes.map((write) => write.summary),
    ].join('\n')
    return this.deps.threads.resume(thread, prompt)
  }
}

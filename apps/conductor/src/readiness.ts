import { createHash } from 'node:crypto'
import type { ReadinessItem } from '@fleetmind/protocol'
import type { Hub } from './hub.js'
import type { PushMessage } from './push.js'
import type { Store } from './store.js'

export interface ReadinessDeps {
  store: Store
  hub: Hub
  /** A chat message to every operator, sent once per dedupe id. */
  notify(text: string, dedupeId: string): void
  push(message: PushMessage): void
  tag(threadId: string): string | undefined
}

export interface ReadinessRun {
  ok: boolean
  message?: string
  items: ReadinessItem[]
  ran: { step: string; ok: boolean }[]
}

/** One phone notification per worker in this time, whatever it asks: a looping task cannot flood. */
export const NEEDS_GAP_MS = 5 * 60_000

const ITEM_NAMES: Record<ReadinessItem['id'], string> = {
  boot: 'start at boot',
  awake: 'never sleep',
  browser: 'use its browser',
}

/**
 * Machine readiness (PLAN 5.29) on the conductor: what each node reports, one notification per
 * node and item that only a person can fix (again only after it was fixed and broke), the
 * check with a remote fix, and `operator.needs` for a worker that meets a human-only step.
 */
export class Readiness {
  constructor(private readonly deps: ReadinessDeps) {
    deps.hub.on('frame', (nodeId, frame) => {
      if (frame.t === 'metrics') this.seen(nodeId, frame.readiness)
    })
  }

  private key = (nodeId: string, id: string) => `readiness:${nodeId}:${id}`

  private seen(nodeId: string, items: ReadinessItem[]): void {
    const { store } = this.deps
    for (const item of items) {
      const key = this.key(nodeId, item.id)
      const told = store.kvGet(key)
      if (item.state === 'ok') {
        if (told) store.kvSet(key, '')
        continue
      }
      if (item.state !== 'missing' || !item.human || told) continue
      const label = store.node(nodeId)?.label ?? nodeId
      // The time makes a new dedupe id when it breaks again after a fix.
      const at = String(Date.now())
      store.kvSet(key, at)
      store.audit('conductor', 'node.readiness_needs_you', nodeId, { item: item.id })
      this.deps.notify(
        `${label} needs you once to ${ITEM_NAMES[item.id]}: ${item.detail}`,
        `readiness:${nodeId}:${item.id}:${at}`,
      )
      this.deps.push({
        title: 'Fleetmind',
        body: `${label} needs you once to finish its setup.`,
        url: `/chats/node/${label}`,
      })
    }
  }

  /** What the node reported last; empty when it never did. */
  items(nodeId: string): ReadinessItem[] {
    const raw = this.deps.store.node(nodeId)?.last_metrics_json
    if (!raw) return []
    try {
      return (JSON.parse(raw) as { readiness?: ReadinessItem[] }).readiness ?? []
    } catch {
      return []
    }
  }

  /**
   * Checks again on the node and, with `fix`, fixes what needs no person. When the node does
   * not answer, `items` is its last report and `message` says why.
   */
  async run(label: string, fix: boolean, actor: string): Promise<ReadinessRun> {
    const node = this.deps.store.nodeByLabel(label)
    if (!node) throw new Error(`there is no node named ${label}`)
    const result = await this.deps.hub.instruct(node.id, { op: 'node.readiness', fix })
    if (fix) {
      this.deps.store.audit(actor, 'node.readiness_fixed', node.id, { ok: result.ok })
    }
    if (!result.ok)
      return { ok: false, message: result.message, items: this.items(node.id), ran: [] }
    const data = result.data as { items: ReadinessItem[]; ran?: ReadinessRun['ran'] }
    return { ok: true, items: data.items, ran: data.ran ?? [] }
  }

  /** `/node_ready <node> [fix]`: the same check, as chat text. */
  async check(label: string, fix: boolean, actor: string): Promise<string> {
    const { ok, message, items, ran } = await this.run(label, fix, actor)
    const lines = [
      ok ? `Readiness of ${label}:` : `${label} did not answer (${message}); its last report:`,
    ]
    for (const step of ran) lines.push(`${step.ok ? 'fixed' : 'could not run'}: ${step.step}`)
    for (const item of items) {
      const word = item.state === 'ok' ? 'ok' : item.state === 'missing' ? 'missing' : 'unknown'
      const who = item.state !== 'ok' && item.human ? ' (needs you)' : ''
      lines.push(`- ${item.id}: ${word}${who}. ${item.detail}`)
    }
    if (items.length === 0) lines.push('- no report yet')
    else if (!fix && items.some((item) => item.state !== 'ok' && !item.human)) {
      lines.push(`Fix what needs no one: node ready ${label} fix`)
    }
    return lines.join('\n')
  }

  /**
   * A worker met a step only a person can do (a passkey, a two-factor tap). One chat message
   * with the what, one push without it (a lock screen is not private), once per worker and what.
   */
  needs(workerId: string, what: string): string {
    const { store } = this.deps
    const worker = store.worker(workerId)
    const thread = store.threadOfWorker(workerId)
    const tag = thread ? this.deps.tag(thread.id) : undefined
    const node = worker ? store.node(worker.node_id)?.label : undefined
    const digest = createHash('sha256').update(what).digest('hex').slice(0, 16)
    const key = `needs:${workerId}:${digest}`
    if (store.kvGet(key)) return 'the operator was already told; wait for them'
    const last = Number(store.kvGet(`needs:${workerId}`) || 0)
    if (Date.now() - last < NEEDS_GAP_MS)
      return 'the operator was told a moment ago and is not told again yet; wait for them'
    store.kvSet(key, String(Date.now()))
    store.kvSet(`needs:${workerId}`, String(Date.now()))
    store.audit(`worker:${workerId}`, 'operator.needs', workerId, { what, node: node ?? null })
    const where = tag ? `Task ${tag}` : 'A task'
    this.deps.notify(`${where}${node ? ` on ${node}` : ''} needs you: ${what}`, key)
    this.deps.push({
      title: 'Fleetmind',
      body: `${where} needs you${node ? ` on ${node}` : ''}.`,
      url: tag ? `/chats/task/${tag}` : '/',
    })
    return 'the operator is told on their phone and in the chat; wait for them, then continue'
  }
}

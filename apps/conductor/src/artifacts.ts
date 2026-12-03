import { newId } from '@fleetmind/core'
import {
  type ArtifactMeta,
  ArtifactRule,
  Bitmap,
  checkReceive,
  checkSend,
  type NodeFrameOf,
  type NodePolicy,
  Retention,
  type Verdict,
} from '@fleetmind/protocol'
import type { Accounts } from './accounts.js'
import { DURATION, durationMs } from './config.js'
import type { Hub, NodeResult } from './hub.js'
import type { Policies } from './policies.js'
import { r } from './replies.js'
import type { ArtifactRow, NodeRow, Store, TransferRow } from './store.js'

export interface ArtifactDeps {
  store: Store
  hub: Hub
  policies: Policies
  accounts: Accounts
  /** Tells the operator, once per key. */
  notify: (text: string, key: string) => void
  /** The settings `artifacts.default` and `artifacts.retention` a worker was started with. */
  defaults?: (workerId: string) => RuleDefaults | undefined
}

/** The operator's defaults, as written in the settings: `stay` or `home:<node>`, and a retention. */
export interface RuleDefaults {
  default: string
  retention: string
}

export type TransferMode = 'move' | 'copy'
export type TransferRequest =
  | { ok: true; transferId: string }
  | { ok: false; rule: string; message: string }

/** The operator's own rule for one artifact. `home` equal to the origin means "stay". */
const OwnRule = ArtifactRule.partial()
type OwnRule = ReturnType<typeof OwnRule.parse>

const ACTIVE: TransferRow['state'][] = ['queued', 'running', 'committed']
/** A node that is away or full: the transfer waits and is tried again. */
const TRANSIENT = new Set(['node_offline', 'timeout', 'transfer_busy'])
const KEEP: Retention = { mode: 'keep' }

/**
 * Where an artifact should live and for how long (PLAN 5.12). Most specific wins (artifact,
 * then account, then the origin node's default), but a `leaveHome: false` account rule is a
 * deny and wins over anything more specific.
 */
export function effectiveRule(
  own: OwnRule,
  account: ArtifactRule | undefined,
  origin: NodePolicy | null,
  defaults?: RuleDefaults,
): ArtifactRule & { retention: Retention } {
  const leaveHome = (account?.leaveHome ?? true) && (own.leaveHome ?? true)
  // A node policy that names a home wins over the operator's setting; one that says `stay`
  // (its default) leaves the choice to the setting. Whether a move is allowed is not decided here.
  const policyDefault = origin?.artifacts.default ?? 'stay'
  const placed = policyDefault.startsWith('home:') ? policyDefault : (defaults?.default ?? 'stay')
  const home =
    account && !account.leaveHome
      ? account.home
      : (own.home ?? account?.home ?? (placed.startsWith('home:') ? placed.slice(5) : undefined))
  const retention =
    own.retention ??
    account?.retention ??
    origin?.artifacts.retention ??
    (defaults ? parseRetention(defaults.retention) : KEEP)
  return { ...(home ? { home } : {}), leaveHome, retention }
}

/**
 * May an artifact go from `src` to `dst`? Every policy involved must allow it: the source's
 * (and the artifact's own rule), and the destination's. The nodes run the same checks again.
 */
export function moveVerdict(
  src: { label: string; policy: NodePolicy | null },
  dst: { label: string; policy: NodePolicy | null },
  artifact: { classification: string; restricted: boolean; size: number; rule: ArtifactRule },
): Verdict {
  const send = checkSend(src.policy, artifact, dst.label)
  if (!send.ok) return send
  return checkReceive(dst.policy, src.label, artifact)
}

/** When content under `retention` expires. `finalAt` is the end of the job, once known. */
export function expiryOf(retention: Retention, createdAt: number, finalAt?: number): number | null {
  if (retention.mode === 'ttl') return createdAt + retention.seconds * 1000
  if (retention.mode === 'job_end')
    return finalAt === undefined ? null : finalAt + retention.seconds * 1000
  return null
}

/** `keep`, `ttl:<duration>` or `job+<duration>`, with durations such as 90s, 30m, 12h, 7d, 6mo. */
export function parseRetention(text: string): Retention {
  if (text === 'keep') return { mode: 'keep' }
  const match = /^(ttl:|job\+)(.+)$/.exec(text)
  if (!match?.[2] || !DURATION.test(match[2]))
    throw new Error('retention is keep, ttl:<duration> or job+<duration> (for example ttl:7d)')
  const seconds = durationMs(match[2]) / 1000
  return match[1] === 'ttl:' ? { mode: 'ttl', seconds } : { mode: 'job_end', seconds }
}

const formatRetention = (retention: Retention): string =>
  retention.mode === 'keep'
    ? 'keep'
    : `${retention.mode === 'ttl' ? 'ttl' : 'job+'}${retention.seconds}s`

/**
 * The artifact registry, placement and transfers on the conductor (PLAN 5.12). It stores
 * metadata only, brokers transfers between nodes (which never connect to each other) and
 * relays their chunks without being able to read them.
 */
export class Artifacts {
  /** Bytes per chunk of a transfer. Tests use tiny chunks. */
  chunkSize = 4 * 1024 * 1024
  /** Transfers one node takes part in at once. */
  maxPerNode = 2
  /** How long a transfer may take, resumes included, before it is given up. */
  transferTtlMs = 3_600_000
  private closed = false
  private readonly finishing = new Set<string>()

  constructor(private readonly deps: ArtifactDeps) {
    const { hub, store } = deps
    // A new conductor has no sessions yet: what was running resumes once both nodes are back.
    for (const transfer of store.transferList({ states: ['running'] })) {
      store.setTransfer(transfer.id, { state: 'queued' })
    }
    hub.on('frame', (nodeId, frame, payload) => {
      if (this.closed) return
      if (frame.t === 'artifact.report') this.onReport(nodeId, frame)
      else if (frame.t === 'artifact.deleted') this.copyGone(frame.artifactId, nodeId, frame.reason)
      else if (frame.t === 'transfer.status') this.onStatus(nodeId, frame)
      else if (frame.t === 'relay') this.onRelay(nodeId, frame, payload)
      else if (frame.t === 'state') this.reconcile(nodeId, frame)
    })
    hub.on('online', () => this.later())
    hub.on('offline', (nodeId) => {
      if (this.closed) return
      // Paused, not lost: both ends keep what they have and it resumes from there.
      for (const transfer of this.deps.store.transferList({ states: ['running'] })) {
        if (transfer.src_node_id === nodeId || transfer.dst_node_id === nodeId) {
          this.deps.store.setTransfer(transfer.id, { state: 'queued' })
        }
      }
    })
  }

  close(): void {
    this.closed = true
  }

  private later(): void {
    setImmediate(() => this.tick())
  }

  // --- registry ---------------------------------------------------------------------------------

  private label(nodeId: string): string {
    return this.deps.store.node(nodeId)?.label ?? nodeId
  }

  /** The effective rule of a registered artifact, from the rules as they are now. */
  ruleOf(row: Pick<ArtifactRow, 'rule_json' | 'account_id' | 'origin_node_id' | 'worker_id'>) {
    const own = OwnRule.parse(JSON.parse(row.rule_json))
    const account = this.deps.accounts.get(row.account_id)?.caps.artifacts
    return effectiveRule(
      own,
      account,
      this.deps.policies.active(row.origin_node_id)?.policy ?? null,
      this.deps.defaults?.(row.worker_id),
    )
  }

  private onReport(nodeId: string, frame: NodeFrameOf<'artifact.report'>): void {
    const { store } = this.deps
    const meta = frame.artifact
    const worker = store.worker(frame.workerId)
    // A node reports only for its own workers: it cannot place files in another's name.
    if (!worker || worker.node_id !== nodeId) {
      store.audit('node', 'artifact.report_refused', meta.artifactId, {
        node: this.label(nodeId),
        reason: 'not_this_nodes_worker',
      })
      return
    }
    const existing = store.artifact(meta.artifactId)
    if (existing && existing.origin_node_id !== nodeId) return
    if (existing && (existing.state === 'expired' || existing.state === 'deleted')) {
      void this.deleteOn(nodeId, existing.id, 'tombstone')
      return
    }
    const now = store.now()
    const taskId =
      frame.taskId && store.task(frame.taskId)?.worker_id === worker.id ? frame.taskId : null
    const account = this.deps.accounts.get(worker.account_id)
    const classification = account?.caps.classification ?? meta.classification
    const becameFinal = frame.final && existing?.final !== 1
    const restricted = frame.restricted || existing?.restricted === 1
    store.tx(() => {
      if (!existing) {
        const rule = this.ruleOf({
          rule_json: '{}',
          account_id: worker.account_id,
          origin_node_id: nodeId,
          worker_id: worker.id,
        })
        const home = rule.home ? store.nodeByLabel(rule.home) : undefined
        store.addArtifact({
          id: meta.artifactId,
          kind: meta.kind,
          name: meta.name,
          size: meta.size,
          sha256: meta.sha256,
          worker_id: worker.id,
          task_id: taskId,
          account_id: worker.account_id,
          origin_node_id: nodeId,
          home_node_id: home?.id ?? null,
          classification,
          rule_json: '{}',
          retention_json: JSON.stringify(rule.retention),
          restricted: restricted ? 1 : 0,
          final: frame.final ? 1 : 0,
          state: 'local',
          created_at: now,
          expires_at: expiryOf(rule.retention, now, frame.final ? now : undefined),
        })
      } else {
        const retention = Retention.parse(JSON.parse(existing.retention_json))
        store.setArtifact(existing.id, {
          name: meta.name,
          size: meta.size,
          sha256: meta.sha256,
          ...(taskId ? { task_id: taskId } : {}),
          restricted: restricted ? 1 : 0,
          final: frame.final || existing.final === 1 ? 1 : 0,
          ...(becameFinal ? { expires_at: expiryOf(retention, existing.created_at, now) } : {}),
        })
      }
      store.putCopy(meta.artifactId, nodeId, `store/${meta.artifactId}`)
    })
    if (!existing) {
      store.audit('node', 'artifact.registered', meta.artifactId, {
        node: this.label(nodeId),
        worker: worker.id,
        name: meta.name,
        size: meta.size,
        sha256: meta.sha256,
      })
    }
    if (restricted && existing?.restricted !== 1) {
      store.audit('node', 'artifact.restricted', meta.artifactId, { node: this.label(nodeId) })
      this.deps.notify(
        r('artifact.restricted', {
          artifact: meta.artifactId,
          worker: worker.id,
          node: this.label(nodeId),
        }),
        `artifact-restricted:${meta.artifactId}`,
      )
    }
    // The node frees room at its disk cap by retention, so it learns the retention in force.
    if (!existing && store.artifact(meta.artifactId)?.retention_json !== JSON.stringify(KEEP)) {
      this.pushRule(meta.artifactId)
    }
    if (becameFinal) this.autoHome(meta.artifactId)
    this.refresh(meta.artifactId)
  }

  /** After the job, an artifact whose rule names another home goes there. */
  private autoHome(artifactId: string): void {
    const row = this.deps.store.artifact(artifactId)
    if (!row || row.restricted === 1) return
    const { home } = this.ruleOf(row)
    const target = home ? this.deps.store.nodeByLabel(home) : undefined
    if (
      !target ||
      this.deps.store.artifactCopies(artifactId).some((c) => c.node_id === target.id)
    ) {
      return
    }
    this.request(artifactId, target.label, 'move', 'policy')
  }

  /** local, moving or homed, from where the copies are and what is under way. */
  private refresh(artifactId: string): void {
    const { store } = this.deps
    const row = store.artifact(artifactId)
    if (!row || row.state === 'expired' || row.state === 'deleted') return
    const moving = store.transferList({ artifactId, states: ACTIVE }).length > 0
    const home = this.ruleOf(row).home
    const homeNode = home ? store.nodeByLabel(home) : undefined
    const homed =
      homeNode && store.artifactCopies(artifactId).some((c) => c.node_id === homeNode.id)
    const state = moving ? 'moving' : homed ? 'homed' : 'local'
    if (state !== row.state || (homeNode?.id ?? null) !== row.home_node_id) {
      store.setArtifact(artifactId, { state, home_node_id: homeNode?.id ?? null })
    }
  }

  /** On every connect: drop copies the node no longer has, delete what is only a tombstone. */
  private reconcile(nodeId: string, frame: NodeFrameOf<'state'>): void {
    const { store, hub } = this.deps
    // A transfer that ended while the node was away (cancelled, expired) is dropped there too.
    for (const { transferId } of frame.transfers) {
      const transfer = store.transfer(transferId)
      if (!transfer || !ACTIVE.includes(transfer.state)) {
        void hub.instruct(nodeId, { op: 'transfer.cancel', transferId, reason: 'transfer ended' })
      }
    }
    const held = new Set(frame.artifacts)
    for (const copy of store.copiesOnNode(nodeId)) {
      if (!held.has(copy.artifact_id))
        this.copyGone(copy.artifact_id, nodeId, 'missing on the node')
    }
    for (const id of held) {
      const row = store.artifact(id)
      if (row && (row.state === 'expired' || row.state === 'deleted')) {
        void this.deleteOn(nodeId, id, 'tombstone')
      }
    }
  }

  private copyGone(artifactId: string, nodeId: string, reason: string): void {
    const { store } = this.deps
    if (!store.dropCopy(artifactId, nodeId)) return
    store.audit('conductor', 'artifact.copy_deleted', artifactId, {
      node: this.label(nodeId),
      reason,
    })
    const row = store.artifact(artifactId)
    if (!row) return
    const last = store.artifactCopies(artifactId).length === 0
    if ((row.state === 'expired' || row.state === 'deleted') && last) {
      store.setArtifact(artifactId, { deleted_at: store.now() })
    } else if (last && row.final === 1 && row.retention_json !== JSON.stringify(KEEP)) {
      // A node removes such a copy on its own only at its disk cap: what is left is a tombstone.
      store.setArtifact(artifactId, { state: 'expired', deleted_at: store.now() })
      store.audit('conductor', 'artifact.expired', artifactId, {
        name: row.name,
        sha256: row.sha256,
        reason,
      })
    } else {
      this.refresh(artifactId)
    }
  }

  private async deleteOn(nodeId: string, artifactId: string, reason: string): Promise<void> {
    if (!this.deps.hub.isOnline(nodeId)) return
    const result = await this.deps.hub.instruct(nodeId, {
      op: 'artifact.delete',
      artifactId,
      reason,
    })
    if (this.closed) return
    if (result.ok) this.copyGone(artifactId, nodeId, reason)
  }

  // --- retention and deletion -----------------------------------------------------------------

  /**
   * Deletes the content on every node and keeps the row as a tombstone (name, hash and, once
   * the last copy is gone, deleted_at). Offline nodes delete when they come back.
   */
  private expire(row: ArtifactRow, state: 'expired' | 'deleted', actor: string): void {
    const { store } = this.deps
    for (const transfer of store.transferList({ artifactId: row.id, states: ACTIVE })) {
      this.cancel(transfer, `artifact ${state}`)
    }
    store.setArtifact(row.id, { state })
    store.audit(actor, state === 'expired' ? 'artifact.expired' : 'artifact.deleted', row.id, {
      name: row.name,
      sha256: row.sha256,
    })
    const copies = store.artifactCopies(row.id)
    if (copies.length === 0) store.setArtifact(row.id, { deleted_at: store.now() })
    for (const copy of copies) void this.deleteOn(copy.node_id, row.id, state)
  }

  // --- transfers --------------------------------------------------------------------------------

  /** The conductor's own check, a third layer next to the source's and the destination's. */
  check(row: ArtifactRow, src: NodeRow, dst: NodeRow): Verdict {
    const { policies } = this.deps
    return moveVerdict(
      { label: src.label, policy: policies.active(src.id)?.policy ?? null },
      { label: dst.label, policy: policies.active(dst.id)?.policy ?? null },
      {
        classification: row.classification,
        restricted: row.restricted === 1,
        size: row.size,
        rule: this.ruleOf(row),
      },
    )
  }

  /**
   * Records a move or copy and returns at once; the transfer runs in the background. Refused,
   * and audited, when any policy involved forbids it, whoever asks.
   */
  request(
    artifactId: string,
    dstLabel: string,
    mode: TransferMode,
    actor: string,
  ): TransferRequest {
    const { store } = this.deps
    const refuse = (rule: string, message: string): TransferRequest => {
      store.audit(actor, 'artifact.transfer_refused', artifactId, {
        layer: 'conductor',
        rule,
        to: dstLabel,
        mode,
      })
      return { ok: false, rule, message }
    }
    const row = store.artifact(artifactId)
    if (!row) return refuse('unknown_artifact', r('artifact.noArtifact', { id: artifactId }))
    if (row.state === 'expired' || row.state === 'deleted') {
      return refuse(
        'artifact_deleted',
        r('artifact.wasState', { id: artifactId, state: row.state }),
      )
    }
    if (row.final !== 1) {
      return refuse('not_final', r('artifact.notFinal'))
    }
    const dst = store.nodeByLabel(dstLabel)
    if (dst?.status !== 'active')
      return refuse('unknown_node', r('artifact.noNode', { node: dstLabel }))
    const copies = store.artifactCopies(artifactId)
    if (copies.some((copy) => copy.node_id === dst.id)) {
      return {
        ok: false,
        rule: 'already_there',
        message: r('artifact.alreadyHolds', { node: dstLabel }),
      }
    }
    const source = copies.find((copy) => copy.node_id === row.origin_node_id) ?? copies[0]
    const src = source && store.node(source.node_id)
    if (!src) return refuse('no_copy', r('artifact.noCopy'))
    const pending = store
      .transferList({ artifactId, states: ACTIVE })
      .find((transfer) => transfer.dst_node_id === dst.id)
    if (pending) return { ok: true, transferId: pending.id }
    const verdict = this.check(row, src, dst)
    if (!verdict.ok) return refuse(verdict.rule, verdict.message)
    const transferId = newId('xfer')
    const now = store.now()
    store.addTransfer({
      id: transferId,
      artifact_id: artifactId,
      src_node_id: src.id,
      dst_node_id: dst.id,
      mode,
      state: 'queued',
      chunk_size: this.chunkSize,
      chunks_total: Math.ceil(row.size / this.chunkSize),
      chunks_done_bitmap: '',
      requested_by: actor,
      created_at: now,
      expires_at: now + this.transferTtlMs,
    })
    store.audit(actor, 'artifact.transfer_offered', artifactId, {
      transfer: transferId,
      from: src.label,
      to: dst.label,
      mode,
      sha256: row.sha256,
    })
    this.refresh(artifactId)
    this.later()
    return { ok: true, transferId }
  }

  /** Starts what can start, finishes moves, and applies retention. Called by the sweep. */
  tick(): void {
    if (this.closed) return
    const { store, hub } = this.deps
    const now = store.now()
    for (const transfer of store.transferList({ states: ACTIVE })) {
      // A committed move only waits for its source to delete its copy: it does not expire.
      if (transfer.state === 'committed') {
        if (hub.isOnline(transfer.src_node_id)) void this.finishMove(transfer.id)
      } else if (transfer.expires_at <= now) {
        this.cancel(transfer, 'the transfer expired', 'expired')
      }
    }
    const busy = new Map<string, number>()
    const count = (nodeId: string) => busy.get(nodeId) ?? 0
    for (const transfer of store.transferList({ states: ['running'] })) {
      for (const node of [transfer.src_node_id, transfer.dst_node_id])
        busy.set(node, count(node) + 1)
    }
    for (const transfer of store.transferList({ states: ['queued'] })) {
      const { src_node_id: src, dst_node_id: dst } = transfer
      if (!hub.isOnline(src) || !hub.isOnline(dst)) continue
      if (count(src) >= this.maxPerNode || count(dst) >= this.maxPerNode) continue
      busy.set(src, count(src) + 1)
      busy.set(dst, count(dst) + 1)
      void this.start(transfer)
    }
    for (const row of store.artifactsExpired(now)) this.expire(row, 'expired', 'retention')
  }

  private meta(row: ArtifactRow): ArtifactMeta {
    return {
      artifactId: row.id,
      name: row.name,
      kind: row.kind as ArtifactMeta['kind'],
      size: row.size,
      sha256: row.sha256,
      classification: row.classification,
    }
  }

  /** One attempt: the destination says what it holds, then the source sends the rest. */
  private async start(transfer: TransferRow): Promise<void> {
    const { store, hub } = this.deps
    store.setTransfer(transfer.id, { state: 'running', attempts: transfer.attempts + 1 })
    const row = store.artifact(transfer.artifact_id)
    const src = store.node(transfer.src_node_id)
    const dst = store.node(transfer.dst_node_id)
    if (!row || !src?.pubkey || !dst?.box_pubkey) {
      return this.end(transfer, 'failed', 'a node or the artifact is gone')
    }
    // Policy may have changed since the request.
    const verdict = this.check(row, src, dst)
    if (!verdict.ok) return this.refused(transfer, 'conductor', verdict.rule, verdict.message)
    const still = () => !this.closed && store.transfer(transfer.id)?.state === 'running'

    const received = await hub.instruct(dst.id, {
      op: 'transfer.receive',
      transferId: transfer.id,
      artifact: this.meta(row),
      rule: this.ruleOf(row),
      srcNodeId: src.id,
      srcLabel: src.label,
      srcSignPub: src.pubkey,
      workerId: row.worker_id,
      accountId: row.account_id,
    })
    if (!still()) return
    if (!received.ok) return this.nodeRefused(transfer, 'destination', received)
    const answer = received.data as { have?: string; committed?: boolean }
    if (answer.committed) return this.committed(transfer.id)

    const sent = await hub.instruct(src.id, {
      op: 'transfer.send',
      transferId: transfer.id,
      artifactId: row.id,
      sha256: row.sha256,
      dstNodeId: dst.id,
      dstLabel: dst.label,
      dstBoxPub: dst.box_pubkey,
      chunkSize: transfer.chunk_size,
      ...(answer.have ? { have: answer.have } : {}),
    })
    if (!still()) return
    if (!sent.ok) {
      void hub.instruct(dst.id, {
        op: 'transfer.cancel',
        transferId: transfer.id,
        reason: 'source refused',
      })
      return this.nodeRefused(transfer, 'source', sent)
    }
    store.setTransfer(transfer.id, { chunks_done_bitmap: answer.have ?? '' })
    store.audit('conductor', 'artifact.transfer_started', row.id, {
      transfer: transfer.id,
      attempt: transfer.attempts + 1,
      chunks: (sent.data as { chunks?: number } | undefined)?.chunks,
      of: transfer.chunks_total,
    })
  }

  private nodeRefused(
    transfer: TransferRow,
    layer: 'source' | 'destination',
    result: Extract<NodeResult, { ok: false }>,
  ): void {
    if (TRANSIENT.has(result.code)) {
      this.deps.store.setTransfer(transfer.id, { state: 'queued' })
      return
    }
    this.refused(transfer, layer, result.code, result.message)
  }

  private refused(transfer: TransferRow, layer: string, rule: string, message: string): void {
    this.deps.store.audit(
      layer === 'conductor' ? 'conductor' : 'node',
      'artifact.transfer_refused',
      transfer.artifact_id,
      {
        transfer: transfer.id,
        layer,
        rule,
        from: this.label(transfer.src_node_id),
        to: this.label(transfer.dst_node_id),
      },
    )
    this.end(transfer, 'refused', `${rule}: ${message}`)
  }

  private end(transfer: TransferRow, state: TransferRow['state'], reason?: string): void {
    const { store } = this.deps
    store.setTransfer(transfer.id, {
      state,
      finished_at: store.now(),
      ...(reason ? { reason } : {}),
    })
    if (state === 'failed' || state === 'expired') {
      store.audit('conductor', `artifact.transfer_${state}`, transfer.artifact_id, {
        transfer: transfer.id,
        reason,
      })
    }
    this.refresh(transfer.artifact_id)
  }

  private cancel(
    transfer: TransferRow,
    reason: string,
    state: 'cancelled' | 'expired' = 'cancelled',
  ): void {
    const { hub } = this.deps
    for (const nodeId of [transfer.src_node_id, transfer.dst_node_id]) {
      if (hub.isOnline(nodeId))
        void hub.instruct(nodeId, { op: 'transfer.cancel', transferId: transfer.id, reason })
    }
    this.end(transfer, state, reason)
  }

  /** Relays the stream. Only the transfer's own source and destination may speak in it. */
  private onRelay(nodeId: string, frame: NodeFrameOf<'relay'>, payload: Buffer): void {
    const { store, hub } = this.deps
    const transfer = store.transfer(frame.transferId)
    if (transfer?.state !== 'running') return
    if (frame.kind === 'header' || frame.kind === 'chunk') {
      if (nodeId === transfer.src_node_id) hub.sendFrame(transfer.dst_node_id, frame, payload)
      return
    }
    if (nodeId !== transfer.dst_node_id) return
    if (frame.kind === 'ack' && frame.index !== undefined && frame.index < transfer.chunks_total) {
      const done = new Bitmap(transfer.chunks_total, transfer.chunks_done_bitmap || undefined)
      done.set(frame.index)
      store.setTransfer(transfer.id, { chunks_done_bitmap: done.toString() })
    }
    hub.sendFrame(transfer.src_node_id, frame)
  }

  private onStatus(nodeId: string, frame: NodeFrameOf<'transfer.status'>): void {
    const { store, hub } = this.deps
    const transfer = store.transfer(frame.transferId)
    if (!transfer || !ACTIVE.includes(transfer.state)) return
    const expected = frame.role === 'dst' ? transfer.dst_node_id : transfer.src_node_id
    if (nodeId !== expected) return
    if (frame.state === 'committed' && frame.role === 'dst') {
      this.committed(transfer.id)
      return
    }
    if (frame.state !== 'failed') return
    const other = frame.role === 'dst' ? transfer.src_node_id : transfer.dst_node_id
    void hub.instruct(other, {
      op: 'transfer.cancel',
      transferId: transfer.id,
      reason: frame.code ?? 'failed',
    })
    if (frame.code === 'hash_mismatch') {
      store.audit('node', 'artifact.hash_mismatch', transfer.artifact_id, {
        transfer: transfer.id,
        node: this.label(nodeId),
        expected: store.artifact(transfer.artifact_id)?.sha256,
      })
      this.deps.notify(
        r('artifact.hashMismatch', { artifact: transfer.artifact_id, node: this.label(nodeId) }),
        `artifact-mismatch:${transfer.id}`,
      )
    }
    this.end(
      transfer,
      'failed',
      `${frame.code ?? 'failed'}${frame.reason ? `: ${frame.reason}` : ''}`,
    )
  }

  /** The destination verified and committed its copy. A move then deletes the source copy. */
  private committed(transferId: string): void {
    const { store } = this.deps
    const transfer = store.transfer(transferId)
    if (!transfer || (transfer.state !== 'running' && transfer.state !== 'queued')) return
    const row = store.artifact(transfer.artifact_id)
    if (!row) return
    store.tx(() => {
      store.putCopy(row.id, transfer.dst_node_id, `store/${row.id}`)
      store.setTransfer(transferId, { state: 'committed', chunks_done_bitmap: '' })
    })
    store.audit('node', 'artifact.copy_verified', row.id, {
      transfer: transferId,
      node: this.label(transfer.dst_node_id),
      sha256: row.sha256,
    })
    if (transfer.mode === 'copy') {
      this.end({ ...transfer, state: 'committed' }, 'done')
      return
    }
    void this.finishMove(transferId)
  }

  /** Deletes the source copy of a move, only after the destination's verified commit. */
  private async finishMove(transferId: string): Promise<void> {
    if (this.finishing.has(transferId)) return
    this.finishing.add(transferId)
    try {
      const { store, hub } = this.deps
      const transfer = store.transfer(transferId)
      if (transfer?.state !== 'committed') return
      const result = await hub.instruct(transfer.src_node_id, {
        op: 'artifact.delete',
        artifactId: transfer.artifact_id,
        reason: 'moved',
      })
      if (this.closed || !result.ok) return
      this.copyGone(transfer.artifact_id, transfer.src_node_id, 'moved')
      this.end(transfer, 'done')
      store.audit('conductor', 'artifact.moved', transfer.artifact_id, {
        transfer: transferId,
        to: this.label(transfer.dst_node_id),
      })
    } finally {
      this.finishing.delete(transferId)
    }
  }

  // --- what the operator and the master see and do ----------------------------------------------

  /**
   * Metadata for display. Under `metadataPrivate`, an artifact that holds a secret or may not
   * leave its node shows no name or hash.
   */
  view(row: ArtifactRow) {
    const { store, policies } = this.deps
    const rule = this.ruleOf(row)
    const hidden =
      (row.restricted === 1 || !rule.leaveHome) &&
      policies.active(row.origin_node_id)?.policy.artifacts.metadataPrivate
    return {
      id: row.id,
      name: hidden ? '[private]' : row.name,
      kind: row.kind,
      size: row.size,
      ...(hidden ? {} : { sha256: row.sha256 }),
      state: row.state,
      worker: row.worker_id,
      task: row.task_id,
      account: row.account_id,
      classification: row.classification,
      origin: this.label(row.origin_node_id),
      home: rule.home ?? this.label(row.origin_node_id),
      leaveHome: rule.leaveHome,
      retention: formatRetention(Retention.parse(JSON.parse(row.retention_json))),
      restricted: row.restricted === 1,
      final: row.final === 1,
      copies: store.artifactCopies(row.id).map((copy) => this.label(copy.node_id)),
      createdAt: row.created_at,
      ...(row.expires_at ? { expiresAt: row.expires_at } : {}),
      ...(row.deleted_at ? { deletedAt: row.deleted_at } : {}),
    }
  }

  find(ref: string): ArtifactRow {
    const row = this.deps.store.artifact(ref)
    if (!row) throw new Error(r('artifact.noArtifact', { id: ref }))
    return row
  }

  list(filter: { workerIds?: string[]; node?: string } = {}) {
    const nodeId = filter.node ? this.deps.store.nodeByLabel(filter.node)?.id : undefined
    if (filter.node && !nodeId) throw new Error(r('artifact.noNodeNamed', { node: filter.node }))
    return this.deps.store
      .artifactList({ workerIds: filter.workerIds, nodeId })
      .map((row) => this.view(row))
  }

  transfers(artifactId: string): TransferRow[] {
    return this.deps.store.transferList({ artifactId })
  }

  /**
   * Changes where an artifact lives, and moves it there. Refused as a whole when the account
   * rule pins it or a policy forbids the move: the rule does not change either.
   */
  setHome(artifactId: string, target: string, actor: string): string {
    const { store } = this.deps
    const row = this.find(artifactId)
    const label = target === 'stay' ? this.label(row.origin_node_id) : target
    const refuse = (rule: string, message: string): never => {
      store.audit(actor, 'artifact.home_refused', artifactId, { rule, home: label })
      throw new Error(r('artifact.refusedByPolicy', { rule, message }))
    }
    const current = this.ruleOf(row)
    if (!current.leaveHome && current.home !== label) {
      refuse('leave_home_false', r('artifact.keepsHome'))
    }
    const dst = store.nodeByLabel(label)
    if (!dst) throw new Error(r('artifact.noNodeNamed', { node: label }))
    const holders = store.artifactCopies(artifactId)
    const needsMove = !holders.some((copy) => copy.node_id === dst.id)
    if (needsMove) {
      const src = store.node(holders[0]?.node_id ?? row.origin_node_id) as NodeRow
      const own = OwnRule.parse(JSON.parse(row.rule_json))
      const verdict = this.check(
        { ...row, rule_json: JSON.stringify({ ...own, home: label }) },
        src,
        dst,
      )
      if (!verdict.ok) refuse(verdict.rule, verdict.message)
    }
    const own = OwnRule.parse(JSON.parse(row.rule_json))
    store.setArtifact(artifactId, { rule_json: JSON.stringify({ ...own, home: label }) })
    store.audit(actor, 'artifact.home_set', artifactId, { home: label })
    this.pushRule(artifactId)
    if (!needsMove) {
      this.refresh(artifactId)
      return r('artifact.nowLives', { id: artifactId, node: label })
    }
    const moved = this.request(artifactId, label, 'move', actor)
    if (!moved.ok)
      return r('artifact.homeLater', { id: artifactId, node: label, reason: moved.message })
    return r('artifact.homeMoving', { id: artifactId, node: label, transfer: moved.transferId })
  }

  /** The operator decided a restricted artifact may be handled like any other. */
  release(artifactId: string, actor: string): string {
    const row = this.find(artifactId)
    if (row.restricted !== 1) return r('artifact.notRestricted', { id: artifactId })
    this.deps.store.setArtifact(artifactId, { restricted: 0 })
    this.deps.store.audit(actor, 'artifact.released', artifactId)
    this.pushRule(artifactId)
    if (row.final === 1) this.autoHome(artifactId)
    return r('artifact.released', { id: artifactId })
  }

  /** Deleting needs the operator for a `keep` artifact; this is the operator's path. */
  remove(artifactId: string, actor: string): string {
    const row = this.find(artifactId)
    if (row.state === 'expired' || row.state === 'deleted')
      return r('artifact.alreadyState', { id: artifactId, state: row.state })
    this.expire(row, 'deleted', actor)
    return r('artifact.deleted', { id: artifactId })
  }

  /** Tells every node holding the artifact its current rule. */
  private pushRule(artifactId: string): void {
    const { store, hub } = this.deps
    const row = store.artifact(artifactId)
    if (!row) return
    const rule = this.ruleOf(row)
    for (const copy of store.artifactCopies(artifactId)) {
      if (!hub.isOnline(copy.node_id)) continue
      void hub.instruct(copy.node_id, {
        op: 'artifact.rule',
        artifactId,
        rule,
        restricted: row.restricted === 1,
      })
    }
  }
}

type CommandHandler = (
  args: string[],
  flags: Record<string, string>,
  ctx: { actor: string },
) => string

const size = (bytes: number): string =>
  bytes < 1024
    ? r('artifact.bytes', { bytes })
    : bytes < 1024 ** 2
      ? r('artifact.kb', { kb: (bytes / 1024).toFixed(1) })
      : r('artifact.mb', { mb: (bytes / 1024 ** 2).toFixed(1) })
const when = (ms: number | undefined): string =>
  ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 16) : '-'

/**
 * Operator commands for the command layer (chat and host CLI). `workersOf` turns a thread
 * reference into its workers.
 */
export function artifactCommands(
  artifacts: Artifacts,
  workersOf: (ref: string) => string[],
): Record<string, CommandHandler> {
  const need = (value: string | undefined, usage: string): string => {
    if (!value) throw new Error(r('artifact.usage', { usage }))
    return value
  }
  const transfer =
    (mode: TransferMode): CommandHandler =>
    ([id, node], _flags, ctx) => {
      const usage = `artifact ${mode} <id> <node>`
      const result = artifacts.request(need(id, usage), need(node, usage), mode, ctx.actor)
      if (!result.ok)
        throw new Error(r('artifact.refused', { rule: result.rule, reason: result.message }))
      return r('artifact.transferStarted', {
        verb: mode === 'move' ? r('artifact.verbMoving') : r('artifact.verbCopying'),
        id,
        node,
        transfer: result.transferId,
      })
    }
  return {
    artifacts: (_args, flags) => {
      const workerIds = flags.thread
        ? workersOf(flags.thread)
        : flags.worker
          ? [flags.worker]
          : undefined
      const lines = artifacts
        .list({ workerIds, node: flags.node })
        .map((v) =>
          [
            v.id,
            v.name,
            size(v.size),
            v.state,
            r('artifact.listOn', { nodes: v.copies.join(',') || '-' }),
            r('artifact.listHome', { home: v.home }),
            ...(v.restricted ? [r('artifact.listRestricted')] : []),
          ].join('  '),
        )
      return lines.join('\n') || r('artifact.none')
    },
    'artifact show': ([id]) => {
      const row = artifacts.find(need(id, 'artifact show <id>'))
      const v = artifacts.view(row)
      const transfers = artifacts
        .transfers(row.id)
        .slice(-5)
        .map((t) =>
          r('artifact.transferRow', {
            id: t.id,
            mode: t.mode,
            state: t.state,
            reason: t.reason ? ` (${t.reason})` : '',
          }),
        )
      const flags = `${v.restricted ? r('artifact.flagRestricted') : ''}${v.final ? '' : r('artifact.flagRunning')}`
      const deleted = v.deletedAt ? r('artifact.deletedAt', { when: when(v.deletedAt) }) : ''
      return [
        r('artifact.showHead', { id: v.id, name: v.name, kind: v.kind, size: size(v.size) }),
        ...(v.sha256 ? [r('artifact.showHash', { hash: v.sha256 })] : []),
        r('artifact.showState', { state: v.state, flags }),
        r('artifact.showCopies', { nodes: v.copies.join(', ') || 'none' }),
        r('artifact.showHome', {
          home: v.home,
          leave: v.leaveHome ? '' : r('artifact.showMayNotLeave'),
          origin: v.origin,
        }),
        r('artifact.showWorker', {
          worker: v.worker,
          task: v.task ?? '-',
          account: v.account,
          class: v.classification,
        }),
        r('artifact.showRetention', {
          retention: v.retention,
          created: when(v.createdAt),
          expires: when(v.expiresAt),
          deleted,
        }),
        ...(transfers.length > 0 ? [r('artifact.showTransfers'), ...transfers] : []),
      ].join('\n')
    },
    'artifact home': ([id, node], _flags, ctx) =>
      artifacts.setHome(
        need(id, 'artifact home <id> <node|stay>'),
        need(node, 'artifact home <id> <node|stay>'),
        ctx.actor,
      ),
    'artifact move': transfer('move'),
    'artifact copy': transfer('copy'),
    'artifact delete': ([id], _flags, ctx) =>
      artifacts.remove(need(id, 'artifact delete <id>'), ctx.actor),
    'artifact release': ([id], _flags, ctx) =>
      artifacts.release(need(id, 'artifact release <id>'), ctx.actor),
  }
}

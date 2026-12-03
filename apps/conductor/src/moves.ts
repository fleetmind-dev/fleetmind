import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { type Logger, newId, sealTo, sha256Hex, verifyDetached } from '@fleetmind/core'
import { Key, Sig } from '@fleetmind/protocol'
import type { Config } from './config.js'
import type { Hub } from './hub.js'
import {
  digestMessage,
  digestOf,
  type MoveDigest,
  packMove,
  type Received,
  sameDigest,
} from './move-files.js'
import { r } from './replies.js'
import type { MoveRow, Store } from './store.js'

export interface MoveTiming {
  /** How long a node tries the new conductor before it goes back to this one. */
  handoverMs: number
  /** How long after its handover ran out a node that failed may take to reconnect here. */
  returnMs: number
  /** How long this conductor keeps answering nodes that were away (`transfer.graceDays`). */
  graceMs: number
  /** Bytes per sealed chunk of the snapshot. */
  chunkBytes: number
  /** The target unpacking and checking the snapshot. */
  receiveTimeoutMs: number
}

export const defaultMoveTiming: MoveTiming = {
  handoverMs: 10 * 60_000,
  returnMs: 2 * 60_000,
  graceMs: 7 * 24 * 60 * 60_000,
  chunkBytes: 4 * 1024 * 1024,
  receiveTimeoutMs: 180_000,
}

export interface MoveDeps {
  store: Store
  hub: Hub
  log: Logger
  config: Config
  masterKey: Buffer
  /** This conductor's public signing key; the private half never leaves this machine. */
  signPub: string
  timing: MoveTiming
  /** Stops taking new work and stops the chat surfaces and the master (step 2). */
  freeze: () => Promise<void>
  /** Undoes `freeze` after a rollback. */
  unfreeze: () => Promise<void>
  /** Called once this conductor has handed everything over and deleted its data. */
  retired: () => void
}

class Cancelled extends Error {}

/** The move whose new conductor confirmed that it serves. */
const STARTED = 'move.started'
/** Targets still holding the copy of a rolled-back move, told when they next connect. */
const DISCARDS = 'move.discards'

/**
 * Moving the conductor and master to another enrolled machine (PLAN 5.19): check, freeze,
 * copy a sealed snapshot, verify it with the new conductor's key, hand the nodes over, and
 * retire. Until the switch, any failure or a cancel rolls back to how things were.
 */
export class Moves {
  /** True from the freeze until a rollback: no new work, no chat, node frames held back. */
  frozen = false
  private cancelled = false
  private starting = false
  /** The latest time a node given the handover may come back here, having failed to reach it. */
  private latestUntil = 0

  constructor(private readonly deps: MoveDeps) {
    deps.hub.on('online', (nodeId) => {
      const move = deps.store.activeMove()
      if (move?.state === 'redirecting') {
        // Here again: it was away, or it could not reach the new conductor. It has not moved.
        this.unmark(move.id, nodeId)
        void this.handover(move, nodeId)
      }
      for (const pending of this.discards().filter((d) => d.nodeId === nodeId)) {
        void this.discard(pending.moveId, nodeId)
      }
    })
  }

  /**
   * At start, after a crash or restart: a move cut short before the switch rolls back; after
   * the switch this conductor stays frozen and only redirects. True when it must stay frozen.
   */
  recover(): boolean {
    const { store, config } = this.deps
    const move = store.activeMove()
    if (!move) return false
    if (move.state === 'switching' || move.state === 'redirecting') {
      this.step(move.id, 'redirecting')
      this.frozen = true
      this.latestUntil = store.now() + this.deps.timing.handoverMs
      return true
    }
    const reason = 'the conductor restarted during the move'
    store.setMove(move.id, { state: 'rolled_back', finished_at: store.now(), note: reason })
    store.audit('conductor', 'conductor.move_rolled_back', move.id, { reason })
    rmSync(join(config.conductor.dataDir, `move-${move.id}.sqlite`), { force: true })
    this.keepDiscard(move.id, move.target_node_id)
    return false
  }

  current(): MoveRow | undefined {
    return this.deps.store.activeMove()
  }

  status(): string {
    const move = this.deps.store.activeMove()
    if (!move) return r('move.none')
    const moved = (JSON.parse(move.moved_json) as string[]).length
    const nodes = this.deps.store.nodes().length
    const target = this.deps.store.node(move.target_node_id)?.label ?? move.target_node_id
    return r('move.status', {
      node: target,
      url: move.new_url,
      state: move.state,
      moved,
      total: nodes,
      note: move.note ? ` ${move.note}` : '',
    })
  }

  /** Asks a move to stop. It rolls back at its next step; after the switch it is too late. */
  cancel(actor: string): string {
    const move = this.deps.store.activeMove()
    if (!move) return r('move.none')
    if (['switching', 'redirecting'].includes(move.state)) {
      return r('move.tooLate')
    }
    this.cancelled = true
    this.deps.store.audit(actor, 'conductor.move_cancel', move.id)
    return r('move.willCancel')
  }

  /** Runs the whole move. Resolves with what happened, in one line for the operator. */
  async start(label: string, url: string, listen: string | undefined, actor: string) {
    const { store } = this.deps
    if (store.activeMove() || this.starting) {
      throw new Error('a move of the master is already in progress')
    }
    // Held across the target's check, until the move is in the store.
    this.starting = true
    try {
      return await this.run(label, url, listen, actor)
    } finally {
      this.starting = false
    }
  }

  private async run(label: string, url: string, listen: string | undefined, actor: string) {
    const { store, hub } = this.deps
    const target = store.nodeByLabel(label)
    if (!target?.box_pubkey) throw new Error(`there is no node named ${label}`)
    if (!hub.isOnline(target.id)) throw new Error(`${label} is offline`)
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw new Error('give the new conductor URL, for example --url https://example.com')
    }
    if (!/^https?:$/.test(parsed.protocol)) throw new Error('the URL must be http or https')

    const checked = await hub.instruct(target.id, { op: 'conductor.check' })
    if (!checked.ok) throw new Error(`${label} cannot take the master: ${checked.message}`)

    const id = newId('mov')
    this.cancelled = false
    store.addMove({ id, target_node_id: target.id, new_url: url, started_by: actor })
    store.audit(actor, 'conductor.move_started', id, { node: label, url })
    const snapshot = join(this.deps.config.conductor.dataDir, `move-${id}.sqlite`)
    try {
      // Step 2: from here on nothing new is taken; what arrives waits for the new conductor.
      await this.deps.freeze()
      this.frozen = true
      this.step(id, 'frozen')
      await store.backup(snapshot)
      const local = digestOf(snapshot)
      this.checkCancel()

      // Step 3: sealed to the target, chunk by chunk, each bound to its place.
      this.step(id, 'copying')
      const bundle = packMove({
        moveId: id,
        dataDir: this.deps.config.conductor.dataDir,
        snapshot,
        masterKey: this.deps.masterKey,
        config: this.deps.config,
        oldSignPub: this.deps.signPub,
      })
      const sha256 = sha256Hex(bundle)
      store.setMove(id, { snapshot_sha256: sha256, digest_json: JSON.stringify(local) })
      const size = this.deps.timing.chunkBytes
      const total = Math.max(1, Math.ceil(bundle.length / size))
      for (let index = 0; index < total; index++) {
        const chunk = bundle.subarray(index * size, (index + 1) * size)
        const data = sealTo(target.box_pubkey, chunk, `${id}:${index}`)
        const sent = await hub.instruct(target.id, {
          op: 'conductor.chunk',
          moveId: id,
          index,
          total,
          data,
        })
        if (!sent.ok) throw new Error(`copying to ${label} failed: ${sent.message}`)
        this.checkCancel()
      }

      // Step 4: the target unpacks, checks and answers with a digest signed by its new key.
      this.step(id, 'verifying')
      const answer = await hub.instruct(
        target.id,
        { op: 'conductor.receive', moveId: id, total, sha256, url, ...(listen ? { listen } : {}) },
        this.deps.timing.receiveTimeoutMs,
      )
      if (!answer.ok) throw new Error(`${label} could not verify the copy: ${answer.message}`)
      const received = this.parseReceived(answer.data)
      if (
        !received ||
        !verifyDetached(
          received.signPub,
          digestMessage(id, received.digest, received.signPub),
          received.sig,
        )
      ) {
        throw new Error(`${label} answered without a valid signature`)
      }
      if (!sameDigest(local, received.digest)) {
        throw new Error(`the copy on ${label} does not match this store`)
      }
      store.setMove(id, { new_pubkey: received.signPub })
      this.checkCancel()
      // From here a cancel is too late: the target is told to start.
      this.step(id, 'switching')
      const started = await hub.instruct(
        target.id,
        { op: 'conductor.start', moveId: id },
        this.deps.timing.receiveTimeoutMs,
      )
      if (started.ok) store.kvSet(STARTED, id)
      else if (started.code === 'node_offline' || started.code === 'timeout') {
        // The answer was lost, not refused: the new conductor may run. Two live conductors is
        // the worse outcome, so stay frozen and redirect, as after a restart (decision 222).
        store.setMove(id, { note: `${label} did not confirm the start: ${started.message}` })
        store.audit(actor, 'conductor.start_unconfirmed', id, { message: started.message })
      } else throw new Error(`${label} could not start the conductor: ${started.message}`)
    } catch (error) {
      const reason = error instanceof Cancelled ? 'cancelled' : (error as Error).message
      await this.rollback(id, target.id, reason, actor)
      return r('move.stays', { reason })
    } finally {
      rmSync(snapshot, { force: true })
    }

    // Step 5: every node that is here now is told; the others when they come back.
    store.setMove(id, { switched_at: store.now() })
    this.step(id, 'switching')
    const move = store.move(id) as MoveRow
    await Promise.all(hub.online().map((nodeId) => this.handover(move, nodeId)))
    this.step(id, 'redirecting')
    store.audit(actor, 'conductor.move_switched', id, { url })
    this.finishIfDone()
    return r('move.moved', { node: label, url, status: this.status() })
  }

  /** On the sweep: retire when every node moved, or when the grace period is over. */
  tick(): void {
    const move = this.deps.store.activeMove()
    if (move?.state !== 'redirecting') return
    const graceOver = this.deps.store.now() - (move.switched_at ?? 0) > this.deps.timing.graceMs
    // A node still here could not reach the new conductor: retiring would strand it. Nor does
    // this copy go before the new conductor is known to run: it started, or a node stayed there.
    const proven =
      this.deps.store.kvGet(STARTED) === move.id || JSON.parse(move.moved_json).length > 0
    if (graceOver && proven && this.deps.hub.online().length === 0) {
      this.retire(move, 'the grace period ended')
      return
    }
    this.finishIfDone()
  }

  private async handover(move: MoveRow, nodeId: string): Promise<void> {
    const { store, hub } = this.deps
    if (!move.new_pubkey) return
    const until = store.now() + this.deps.timing.handoverMs
    this.latestUntil = Math.max(this.latestUntil, until)
    const result = await hub.instruct(nodeId, {
      op: 'conductor.handover',
      url: move.new_url,
      signPub: move.new_pubkey,
      until,
    })
    if (!result.ok) {
      store.audit('conductor', 'conductor.handover_failed', nodeId, { message: result.message })
      return
    }
    const fresh = store.move(move.id) as MoveRow
    const moved = new Set(JSON.parse(fresh.moved_json) as string[])
    moved.add(nodeId)
    store.setMove(move.id, { moved_json: JSON.stringify([...moved]) })
    store.audit('conductor', 'conductor.handover', nodeId, { move: move.id })
    this.finishIfDone()
  }

  /**
   * Retire once every node took the handover and none came back: a node that cannot reach the
   * new conductor returns here when its handover runs out, so wait past the last one.
   */
  private finishIfDone(): void {
    const { store, hub } = this.deps
    const move = store.activeMove()
    if (move?.state !== 'redirecting') return
    if (store.now() <= this.latestUntil + this.deps.timing.returnMs) return
    if (hub.online().length > 0) return
    const moved = new Set(JSON.parse(move.moved_json) as string[])
    if (store.nodes().every((node) => moved.has(node.id))) this.retire(move, 'every node moved')
  }

  private unmark(moveId: string, nodeId: string): void {
    const move = this.deps.store.move(moveId) as MoveRow
    const moved = (JSON.parse(move.moved_json) as string[]).filter((id) => id !== nodeId)
    this.deps.store.setMove(moveId, { moved_json: JSON.stringify(moved) })
  }

  /** Step 6: nothing of the conductor stays here: no key, no vault, no store. */
  private retire(move: MoveRow, why: string): void {
    const { store, config } = this.deps
    store.setMove(move.id, { state: 'done', finished_at: store.now(), note: why })
    store.audit('conductor', 'conductor.retired', move.id, { why })
    this.deps.log.info('this conductor handed over and retires', { why })
    // The caller stops the process; the data goes once nothing can write it any more.
    setImmediate(() => {
      this.deps.retired()
      const dir = config.conductor.dataDir
      if (!existsSync(dir)) return
      for (const name of readdirSync(dir)) {
        if (name === 'config.yaml') continue
        rmSync(join(dir, name), { recursive: true, force: true })
      }
    })
  }

  private async rollback(id: string, targetId: string, reason: string, actor: string) {
    const { store } = this.deps
    await this.discard(id, targetId, true)
    store.setMove(id, { state: 'rolled_back', finished_at: store.now(), note: reason })
    store.audit(actor, 'conductor.move_rolled_back', id, { reason })
    if (this.frozen) {
      this.frozen = false
      await this.deps.unfreeze()
    }
  }

  /**
   * Tells a target to drop the copy of a move that rolled back. The copy holds the store and the
   * vault key, so a target that is away or does not answer is told again when it connects.
   */
  private async discard(moveId: string, nodeId: string, first = false): Promise<void> {
    if (first) this.keepDiscard(moveId, nodeId)
    const result = await this.deps.hub.instruct(nodeId, { op: 'conductor.discard', moveId })
    if (!result.ok) return
    const rest = this.discards().filter((d) => d.moveId !== moveId || d.nodeId !== nodeId)
    this.deps.store.kvSet(DISCARDS, JSON.stringify(rest))
  }

  private keepDiscard(moveId: string, nodeId: string): void {
    const rest = this.discards().filter((d) => d.moveId !== moveId)
    this.deps.store.kvSet(DISCARDS, JSON.stringify([...rest, { moveId, nodeId }]))
  }

  private discards(): { moveId: string; nodeId: string }[] {
    return JSON.parse(this.deps.store.kvGet(DISCARDS) ?? '[]')
  }

  private step(id: string, state: MoveRow['state']): void {
    this.deps.store.setMove(id, { state })
  }

  private checkCancel(): void {
    if (this.cancelled) throw new Cancelled()
  }

  private parseReceived(data: unknown): Received | undefined {
    const value = data as Partial<Received> | undefined
    if (!value?.digest || !Key.safeParse(value.signPub).success) return undefined
    if (!Sig.safeParse(value.sig).success) return undefined
    const digest = value.digest as MoveDigest
    if (typeof digest.auditHead !== 'string' || typeof digest.tables !== 'object') return undefined
    return { digest, signPub: value.signPub as string, sig: value.sig as string }
  }
}

import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  type Dirent,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeSync,
} from 'node:fs'
import { join, sep } from 'node:path'
import { type Redactor, sha256Hex } from '@fleetmind/core'
import {
  type ArtifactMeta,
  type ArtifactPreview,
  type ArtifactRule,
  Bitmap,
  type ConductorFrame,
  checkReceive,
  checkSend,
  type InstructionOf,
  type NodeFrame,
} from '@fleetmind/protocol'
import { type NodeAgent, Refusal } from './agent.js'
import { writeAtomic } from './state.js'
import { Outgoing, Receiver } from './transfer.js'

/** A running worker whose output directory is watched. Given by the supervisor at spawn. */
export interface WatchedWorker {
  workerId: string
  accountId: string
  outDir: string
  classification: string
  rule: ArtifactRule
  /** The task the worker is on now. */
  taskId: () => string
}

export interface ArtifactOptions {
  /** How often the output directory of a running worker is scanned. */
  scanMs: number
  /** Transfers this node takes part in at once, per role. */
  maxTransfers: number
  /** Chunks in flight before an acknowledgement must come back. */
  window: number
  /** Times one chunk is sent again after the destination rejected it. */
  chunkRetries: number
  /** Free space a received artifact must leave on the disk. */
  reserveMB: number
}

export const defaultArtifactOptions: ArtifactOptions = {
  scanMs: 5000,
  maxTransfers: 2,
  window: 4,
  chunkRetries: 5,
  reserveMB: 256,
}

/** What the node keeps next to each artifact's content. */
const PREVIEW_TEXT_MAX = 4096
const PREVIEW_IMAGE_MAX = 128 * 1024
const CODE = new Set([
  'js',
  'mjs',
  'ts',
  'tsx',
  'json',
  'py',
  'go',
  'rs',
  'sh',
  'diff',
  'patch',
  'log',
  'yaml',
  'yml',
  'sql',
  'html',
  'css',
  'toml',
])

/** An image type the screens may show, by its first bytes. SVG is never one: it can carry code. */
function imageType(bytes: Buffer): 'png' | 'jpeg' | 'gif' | 'webp' | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'png'
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg'
  if (bytes.subarray(0, 4).toString('latin1') === 'GIF8') return 'gif'
  if (
    bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
    bytes.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'webp'
  }
  return undefined
}

interface Stored {
  meta: ArtifactMeta
  workerId: string
  taskId?: string
  rule: ArtifactRule
  restricted: boolean
  final: boolean
  /** True on the node where the worker made it; false for a copy received in a transfer. */
  origin: boolean
}

interface Sending {
  out: Outgoing
  queue: number[]
  inFlight: Set<number>
  acked: Bitmap
  retries: Map<number, number>
}

interface Watch {
  spec: WatchedWorker
  timer: NodeJS.Timeout
  /** Size and mtime of each file when it was last captured. */
  seen: Map<string, string>
  /** Size and mtime of each file at the last scan, while it has not been captured as it is. */
  changing: Map<string, string>
}

const MAX_FILES = 1000
const MAX_DEPTH = 8
const READ_SIZE = 1024 * 1024

/** One id per worker and path, so a rescan or a restart updates the same artifact. */
export const artifactIdOf = (workerId: string, name: string): string =>
  `art_${sha256Hex(`${workerId}\0${name}`).slice(0, 24)}`

/** Regular files under `dir`, as relative paths. Links are never followed. */
function listFiles(dir: string, prefix = '', depth = 0, out: string[] = []): string[] {
  if (depth > MAX_DEPTH || out.length >= MAX_FILES) return out
  let entries: Dirent[]
  try {
    entries = readdirSync(join(dir, prefix), { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) listFiles(dir, rel, depth + 1, out)
    else if (entry.isFile() && out.length < MAX_FILES) out.push(rel)
  }
  return out
}

/**
 * The node's half of artifacts (PLAN 5.12): registers what workers write to their output
 * directory, keeps the content in a store that outlives the worker, and sends and receives
 * transfers. Every transfer is checked against this node's own copy of the signed policy.
 */
export class NodeArtifacts {
  readonly storeDir: string
  private readonly transferDir: string
  private readonly options: ArtifactOptions
  private readonly items = new Map<string, Stored>()
  private readonly watched = new Map<string, Watch>()
  private readonly receivers = new Map<string, Receiver>()
  private readonly sending = new Map<string, Sending>()

  constructor(
    private readonly agent: NodeAgent,
    private readonly redactor: Redactor,
    options: Partial<ArtifactOptions> = {},
  ) {
    this.options = { ...defaultArtifactOptions, ...options }
    const root = join(agent.state.dir, 'artifacts')
    this.storeDir = join(root, 'store')
    this.transferDir = join(root, 'transfers')
    for (const dir of [root, this.storeDir, this.transferDir]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    }
    this.load()

    agent.handle('transfer.receive', (instruction) => this.receive(instruction))
    agent.handle('transfer.send', (instruction) => this.send(instruction))
    agent.handle('transfer.cancel', (instruction) => this.cancel(instruction.transferId))
    agent.handle('artifact.delete', (instruction) => this.remove(instruction.artifactId))
    agent.handle('artifact.rule', (instruction) => this.setRule(instruction))
    agent.handle('artifact.preview', (instruction) => this.preview(instruction.artifactId))
    agent.onFrame('relay', (frame, payload) => this.onRelay(frame, payload))
  }

  private load(): void {
    for (const id of readdirSync(this.storeDir)) {
      const path = join(this.storeDir, id, 'meta.json')
      if (!existsSync(path)) {
        // A capture that never finished.
        rmSync(join(this.storeDir, id), { recursive: true, force: true })
        continue
      }
      const item = JSON.parse(readFileSync(path, 'utf8')) as Stored
      // A new node agent runs no worker yet: what an earlier run captured is all there is.
      if (!item.final) {
        item.final = true
        this.save(item)
      }
      this.items.set(id, item)
    }
    for (const name of readdirSync(this.transferDir)) {
      if (!name.endsWith('.json')) continue
      const receiver = Receiver.load(this.transferDir, name.slice(0, -5))
      if (receiver?.state.state === 'receiving')
        this.receivers.set(receiver.state.transferId, receiver)
    }
  }

  private save(item: Stored): void {
    writeAtomic(join(this.storeDir, item.meta.artifactId, 'meta.json'), JSON.stringify(item))
  }

  contentPath(artifactId: string): string {
    return join(this.storeDir, artifactId, 'content')
  }

  /** Ids of the artifacts held here. */
  held(): string[] {
    return [...this.items.keys()]
  }

  inventory(): Pick<Extract<NodeFrame, { t: 'state' }>, 'transfers' | 'artifacts'> {
    return {
      transfers: [
        ...[...this.receivers.values()].map((r) => ({
          transferId: r.state.transferId,
          role: 'dst' as const,
          have: r.have,
        })),
        ...[...this.sending.entries()].map(([transferId, s]) => ({
          transferId,
          role: 'src' as const,
          have: s.acked.toString(),
        })),
      ],
      artifacts: this.held(),
    }
  }

  /** After a (re)connect: the registry hears again about everything made here. */
  onConnected(): void {
    // Sends cut by the disconnect are started again by the conductor, from what the
    // destination holds.
    this.sending.clear()
    for (const item of this.items.values()) if (item.origin) this.report(item)
  }

  stop(): void {
    for (const watch of this.watched.values()) clearInterval(watch.timer)
    this.watched.clear()
  }

  // --- registry: the worker's output directory ------------------------------------------------

  /** Called by the supervisor once the worker's directories exist. */
  started(spec: WatchedWorker): void {
    const watch: Watch = {
      spec,
      seen: new Map(),
      changing: new Map(),
      timer: setInterval(() => this.scan(watch, false), this.options.scanMs),
    }
    watch.timer.unref()
    this.watched.set(spec.workerId, watch)
  }

  /** Called by the supervisor before the worker's directory is removed. */
  ending(workerId: string): void {
    const watch = this.watched.get(workerId)
    if (!watch) return
    clearInterval(watch.timer)
    this.watched.delete(workerId)
    this.scan(watch, true)
    for (const item of this.items.values()) {
      if (item.workerId !== workerId || !item.origin || item.final) continue
      item.final = true
      this.save(item)
      this.report(item)
    }
  }

  private scan(watch: Watch, final: boolean): void {
    const { outDir } = watch.spec
    // The worker can write where out/ lives: a link put in its place is never read.
    if (!lstatSafe(outDir)?.isDirectory()) return
    for (const name of listFiles(outDir)) {
      let stamp: string
      try {
        const stat = fstatSafe(join(outDir, name))
        if (!stat) continue
        stamp = `${stat.size}:${stat.mtimeMs}`
      } catch {
        continue
      }
      if (watch.seen.get(name) === stamp) continue
      // A file still being written is taken once it stopped changing for a scan (or when the
      // job ends), not copied and hashed again on every scan while it grows.
      if (!final && watch.changing.get(name) !== stamp) {
        watch.changing.set(name, stamp)
        continue
      }
      try {
        if (this.capture(watch.spec, name, final)) watch.seen.set(name, stamp)
      } catch (error) {
        this.agent.log.warn('could not register an artifact', { name, err: error })
      }
    }
  }

  /** Copies one file into the store, hashing it and looking for released secret values. */
  private capture(spec: WatchedWorker, name: string, final: boolean): boolean {
    if (Buffer.byteLength(name) > 255) return false
    const artifactId = artifactIdOf(spec.workerId, name)
    // No link is followed and a pipe does not block: a worker cannot point this at the node's files.
    const input = openInside(spec.outDir, name)
    if (input === undefined) return false
    const dir = join(this.storeDir, artifactId)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const temp = join(dir, 'content.tmp')
    const output = openSync(temp, 'w', 0o600)
    const hash = createHash('sha256')
    const patterns = this.redactor.patterns()
    const overlap = Math.max(0, ...patterns.map((p) => p.length)) - 1
    let tail = Buffer.alloc(0)
    let restricted = false
    let size = 0
    let overBudget = false
    try {
      const stat = fstatSync(input)
      if (!stat.isFile()) return false
      this.makeRoom(stat.size - (this.items.get(artifactId)?.meta.size ?? 0), artifactId)
      const budget = this.captureBudget(artifactId)
      overBudget = stat.size > budget
      const buffer = Buffer.alloc(READ_SIZE)
      while (!overBudget) {
        const read = readSync(input, buffer, 0, buffer.length, null)
        if (read === 0) break
        // The file may still grow while it is copied.
        if (size + read > budget) {
          overBudget = true
          break
        }
        const chunk = buffer.subarray(0, read)
        hash.update(chunk)
        writeSync(output, chunk)
        size += read
        if (!restricted && patterns.length > 0) {
          const window = Buffer.concat([tail, chunk])
          restricted = patterns.some((pattern) => window.includes(pattern))
          tail = Buffer.from(window.subarray(Math.max(0, window.length - overlap)))
        }
      }
      fsyncSync(output)
    } finally {
      closeSync(input)
      closeSync(output)
    }
    if (overBudget) {
      // Kept in the worker's out/ only; marked seen so it is not copied again until it changes.
      rmSync(this.items.has(artifactId) ? temp : dir, { recursive: true, force: true })
      this.agent.state.audit('artifact.over_cap', { artifact: artifactId, worker: spec.workerId })
      this.agent.log.warn('an output file passes the artifact disk cap or free space; not kept', {
        name,
      })
      return true
    }
    renameSync(temp, this.contentPath(artifactId))
    const previous = this.items.get(artifactId)
    const item: Stored = {
      meta: {
        artifactId,
        name,
        kind: 'file',
        size,
        sha256: hash.digest('hex'),
        classification: spec.classification,
      },
      workerId: spec.workerId,
      taskId: spec.taskId(),
      rule: previous?.rule ?? spec.rule,
      // Once flagged, it stays flagged until the operator says otherwise.
      restricted: restricted || (previous?.restricted ?? false),
      final,
      origin: true,
    }
    this.save(item)
    this.items.set(artifactId, item)
    if (!previous) {
      this.agent.state.audit('artifact.registered', {
        artifact: artifactId,
        worker: spec.workerId,
        sha256: item.meta.sha256,
        restricted: item.restricted,
      })
    }
    this.report(item)
    return true
  }

  private report(item: Stored): void {
    this.agent.send({
      t: 'artifact.report',
      artifact: item.meta,
      workerId: item.workerId,
      ...(item.taskId ? { taskId: item.taskId } : {}),
      restricted: item.restricted,
      final: item.final,
    })
  }

  // --- instructions -----------------------------------------------------------------------------

  private remove(artifactId: string): { deleted: boolean } {
    // A node may always delete its own copies.
    const existed = this.items.delete(artifactId)
    rmSync(join(this.storeDir, artifactId), { recursive: true, force: true })
    if (existed) this.agent.state.audit('artifact.deleted', { artifact: artifactId })
    return { deleted: existed }
  }

  /**
   * The first lines of a held file, or a small image, for the artifacts screen. Nothing of a
   * file that holds a secret, that may not leave this node, or whose names this node keeps
   * private; secret values this node knows are masked in what is sent.
   */
  private preview(artifactId: string): ArtifactPreview {
    const item = this.items.get(artifactId)
    if (!item) throw new Refusal('unknown_artifact', 'this node does not hold the artifact')
    if (
      item.restricted ||
      !item.rule.leaveHome ||
      this.agent.state.policy?.artifacts.metadataPrivate
    ) {
      throw new Refusal('preview_not_allowed', 'this artifact stays on its node')
    }
    const path = this.contentPath(artifactId)
    if (!['file', 'log', 'report'].includes(item.meta.kind) || !lstatSync(path).isFile()) {
      return { kind: 'none' }
    }
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    const head = Buffer.alloc(PREVIEW_IMAGE_MAX)
    let got = 0
    try {
      got = readSync(fd, head, 0, head.length, 0)
    } finally {
      closeSync(fd)
    }
    const bytes = head.subarray(0, got)
    const image = imageType(bytes)
    if (image) {
      if (item.meta.size > PREVIEW_IMAGE_MAX) return { kind: 'none' }
      return { kind: 'image', image: `data:image/${image};base64,${bytes.toString('base64')}` }
    }
    const text = bytes.subarray(0, PREVIEW_TEXT_MAX)
    if (text.includes(0)) return { kind: 'none' }
    const ext = item.meta.name.toLowerCase().split('.').pop() ?? ''
    const kind = ['csv', 'tsv'].includes(ext) ? 'table' : CODE.has(ext) ? 'code' : 'text'
    const lines = this.redactor
      .redact(text.toString('utf8'))
      .replace(/\s+$/, '')
      .split(/\r?\n/)
      .slice(0, 12)
      .map((line) => line.replace(/\t/g, '  ').slice(0, 160))
    return { kind, lines }
  }

  private setRule(instruction: InstructionOf<'artifact.rule'>): { held: boolean } {
    const item = this.items.get(instruction.artifactId)
    if (!item) return { held: false }
    // `leaveHome: false` came with the account rule; no later instruction loosens it here.
    if (!item.rule.leaveHome && instruction.rule.leaveHome) {
      throw new Refusal('leave_home_locked', 'this artifact may not leave its home node')
    }
    if (!item.rule.leaveHome && instruction.rule.home !== item.rule.home) {
      throw new Refusal('leave_home_locked', 'the home of this artifact cannot change')
    }
    item.rule = instruction.rule
    item.restricted = instruction.restricted
    this.save(item)
    return { held: true }
  }

  private receive(instruction: InstructionOf<'transfer.receive'>): {
    have: string
    committed: boolean
  } {
    const { transferId, artifact, rule, srcLabel } = instruction
    const me = this.agent.state.config.label
    const policy = this.agent.state.policy
    const verdict = checkReceive(policy, srcLabel, artifact)
    if (!verdict.ok) throw new Refusal(verdict.rule, verdict.message)
    if (!rule.leaveHome && rule.home !== me) {
      throw new Refusal('leave_home_false', 'the artifact may not leave its home node')
    }
    let known = this.receivers.get(transferId) ?? Receiver.load(this.transferDir, transferId)
    const stored = this.items.get(artifact.artifactId)?.meta.sha256 === artifact.sha256
    if (known?.state.state === 'committed' && !stored) {
      // Committed, but a crash before the metadata was written lost the content: receive again.
      known.discard()
      known = undefined
    }
    if (known) {
      // The same transfer again (a resume, or a retried instruction): say what is here.
      if (known.state.state === 'receiving') this.receivers.set(transferId, known)
      return { have: known.have, committed: known.state.state === 'committed' }
    }
    if (stored) {
      return { have: '', committed: true }
    }
    if (this.receivers.size >= this.options.maxTransfers) {
      throw new Refusal(
        'transfer_busy',
        `${me} already receives ${this.receivers.size} transfer(s)`,
      )
    }
    this.makeRoom(artifact.size, artifact.artifactId)
    const disk = statfsSync(this.storeDir)
    if (disk.bavail * disk.bsize < artifact.size + this.options.reserveMB * 1024 * 1024) {
      throw new Refusal('disk_full', `${me} does not have room for ${artifact.size} bytes`)
    }
    const cap = policy?.artifacts.maxDiskMB
    if (cap !== undefined && this.usedBytes() + artifact.size > cap * 1024 * 1024) {
      throw new Refusal('disk_cap', `the artifact would pass the ${cap} MB disk cap of ${me}`)
    }
    const receiver = Receiver.create(this.transferDir, {
      transferId,
      artifact,
      rule,
      srcLabel,
      srcSignPub: instruction.srcSignPub,
      workerId: instruction.workerId,
      accountId: instruction.accountId,
      chunkSize: null,
      have: '',
      state: 'receiving',
      createdAt: Date.now(),
    })
    this.receivers.set(transferId, receiver)
    this.agent.state.audit('transfer.accepted', {
      transfer: transferId,
      artifact: artifact.artifactId,
      sha256: artifact.sha256,
      from: srcLabel,
    })
    return { have: '', committed: false }
  }

  /** Bytes a capture may copy: the policy's disk cap and the free-space reserve both apply. */
  private captureBudget(artifactId: string): number {
    const disk = statfsSync(this.storeDir)
    let budget = disk.bavail * disk.bsize - this.options.reserveMB * 1024 * 1024
    const cap = this.agent.state.policy?.artifacts.maxDiskMB
    if (cap !== undefined) {
      // A new version replaces the old one, so the old copy's size does not count.
      const replaced = this.items.get(artifactId)?.meta.size ?? 0
      budget = Math.min(budget, cap * 1024 * 1024 - (this.usedBytes() - replaced))
    }
    return Math.max(0, budget)
  }

  /**
   * Makes room for `bytes` under the policy's disk cap by deleting the oldest copies here whose
   * retention lets them go (PLAN 5.12): never a `keep` one, a restricted one, one still being
   * written or sent, or `except`; and none when that would not free enough. The conductor hears
   * of each one.
   */
  private makeRoom(bytes: number, except: string): void {
    const policy = this.agent.state.policy
    const cap = policy?.artifacts.maxDiskMB
    if (cap === undefined) return
    let over = this.usedBytes() + bytes - cap * 1024 * 1024
    if (over <= 0) return
    const busy = new Set([
      except,
      ...[...this.sending.values()].map((s) => s.out.header.artifactId),
    ])
    const age = (id: string): number => {
      try {
        return statSync(this.contentPath(id)).mtimeMs
      } catch {
        return 0
      }
    }
    const eligible = [...this.items.entries()]
      .filter(([id, item]) => {
        const retention = item.rule.retention ?? policy?.artifacts.retention
        return (
          !busy.has(id) &&
          item.final &&
          !item.restricted &&
          !!retention &&
          retention.mode !== 'keep'
        )
      })
      .map(([id, item]) => ({ id, size: item.meta.size, at: age(id) }))
      .sort((a, b) => a.at - b.at)
    // Nothing goes for a file that would not fit anyway.
    if (eligible.reduce((sum, e) => sum + e.size, 0) < over) return
    for (const { id, size } of eligible) {
      if (over <= 0) break
      this.remove(id)
      this.agent.state.audit('artifact.evicted', { artifact: id, size })
      this.agent.send({ t: 'artifact.deleted', artifactId: id, reason: 'evicted at the disk cap' })
      over -= size
    }
  }

  private usedBytes(): number {
    let total = 0
    for (const item of this.items.values()) total += item.meta.size
    for (const receiver of this.receivers.values()) total += receiver.state.artifact.size
    return total
  }

  private send(instruction: InstructionOf<'transfer.send'>): { chunks: number } {
    const { transferId, artifactId, dstLabel } = instruction
    const item = this.items.get(artifactId)
    if (!item) throw new Refusal('unknown_artifact', 'this node does not hold the artifact')
    if (item.meta.sha256 !== instruction.sha256) {
      throw new Refusal('hash_mismatch', 'the registry and this node disagree on the hash')
    }
    const verdict = checkSend(
      this.agent.state.policy,
      { classification: item.meta.classification, restricted: item.restricted, rule: item.rule },
      dstLabel,
    )
    if (!verdict.ok) throw new Refusal(verdict.rule, verdict.message)
    if (!this.sending.has(transferId) && this.sending.size >= this.options.maxTransfers) {
      throw new Refusal('transfer_busy', 'this node already sends as many transfers as it may')
    }
    const out = new Outgoing(
      transferId,
      {
        artifactId,
        sha256: item.meta.sha256,
        size: item.meta.size,
        chunkSize: instruction.chunkSize,
      },
      instruction.dstBoxPub,
      this.agent.state.keys.sign.priv,
      this.contentPath(artifactId),
    )
    const acked = new Bitmap(out.total, instruction.have)
    const sending: Sending = {
      out,
      queue: acked.missing(),
      inFlight: new Set(),
      acked,
      retries: new Map(),
    }
    this.sending.set(transferId, sending)
    this.agent.state.audit('transfer.sending', {
      transfer: transferId,
      artifact: artifactId,
      sha256: item.meta.sha256,
      to: dstLabel,
      chunks: sending.queue.length,
    })
    this.relay(
      { transferId, kind: 'header', key: out.sealedKey, sig: out.sig },
      out.headerPayload(),
    )
    this.pump(transferId, sending)
    return { chunks: sending.queue.length }
  }

  private cancel(transferId: string): void {
    this.sending.delete(transferId)
    const receiver = this.receivers.get(transferId) ?? Receiver.load(this.transferDir, transferId)
    this.receivers.delete(transferId)
    receiver?.discard()
  }

  // --- the relayed stream -----------------------------------------------------------------------

  private relay(frame: Omit<Extract<NodeFrame, { t: 'relay' }>, 't'>, payload?: Buffer): boolean {
    return this.agent.send({ t: 'relay', ...frame }, payload)
  }

  private status(frame: Omit<Extract<NodeFrame, { t: 'transfer.status' }>, 't'>): void {
    this.agent.send({ t: 'transfer.status', ...frame })
  }

  private pump(transferId: string, sending: Sending): void {
    while (sending.inFlight.size < this.options.window && sending.queue.length > 0) {
      const index = sending.queue.shift() as number
      if (sending.acked.has(index)) continue
      let sealed: Buffer
      try {
        sealed = sending.out.chunk(index)
      } catch {
        // The content went away (deleted while sending).
        this.sending.delete(transferId)
        this.status({ transferId, role: 'src', state: 'failed', code: 'read_failed' })
        return
      }
      if (!this.relay({ transferId, kind: 'chunk', index }, sealed)) {
        // Disconnected: the conductor starts it again from what the destination holds.
        this.sending.delete(transferId)
        return
      }
      sending.inFlight.add(index)
    }
    if (sending.inFlight.size === 0 && sending.queue.length === 0) {
      this.sending.delete(transferId)
      this.status({ transferId, role: 'src', state: 'sent', chunks: sending.out.total })
    }
  }

  private onRelay(frame: Extract<ConductorFrame, { t: 'relay' }>, payload: Buffer): void {
    const { transferId, kind, index } = frame
    if (kind === 'ack' || kind === 'nack') {
      const sending = this.sending.get(transferId)
      if (!sending || index === undefined || !sending.inFlight.has(index)) return
      sending.inFlight.delete(index)
      if (kind === 'ack') {
        sending.acked.set(index)
      } else {
        const tries = (sending.retries.get(index) ?? 0) + 1
        sending.retries.set(index, tries)
        if (tries > this.options.chunkRetries) {
          this.sending.delete(transferId)
          this.status({ transferId, role: 'src', state: 'failed', code: 'chunk_failed' })
          return
        }
        sending.queue.unshift(index)
      }
      this.pump(transferId, sending)
      return
    }
    const receiver = this.receivers.get(transferId)
    if (!receiver) return
    if (kind === 'header') {
      try {
        if (!frame.key || !frame.sig) throw new Error('the header has no key')
        receiver.header(frame.key, frame.sig, payload, (sealed) =>
          this.agent.state.open(sealed, transferId),
        )
      } catch (error) {
        this.agent.state.audit('transfer.rejected', { transfer: transferId, reason: 'bad_header' })
        this.status({
          transferId,
          role: 'dst',
          state: 'failed',
          code: 'bad_header',
          reason: (error as Error).message,
        })
        return
      }
    } else if (kind === 'chunk' && index !== undefined) {
      const verdict = receiver.chunk(index, payload)
      // A chunk that fails its check is asked for again; the stream goes on.
      this.relay({ transferId, kind: verdict, index })
    }
    if (receiver.complete) this.finish(receiver)
  }

  private finish(receiver: Receiver): void {
    const { transferId, artifact } = receiver.state
    this.receivers.delete(transferId)
    const dir = join(this.storeDir, artifact.artifactId)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const result = receiver.commit(this.contentPath(artifact.artifactId))
    if (!result.ok) {
      this.agent.state.audit('transfer.hash_mismatch', {
        transfer: transferId,
        artifact: artifact.artifactId,
        expected: artifact.sha256,
      })
      this.status({
        transferId,
        role: 'dst',
        state: 'failed',
        code: result.code,
        reason: result.message,
      })
      return
    }
    const item: Stored = {
      meta: artifact,
      workerId: receiver.state.workerId ?? '',
      rule: receiver.state.rule,
      restricted: false,
      final: true,
      origin: false,
    }
    this.save(item)
    this.items.set(artifact.artifactId, item)
    this.agent.state.audit('transfer.committed', {
      transfer: transferId,
      artifact: artifact.artifactId,
      sha256: artifact.sha256,
    })
    this.status({ transferId, role: 'dst', state: 'committed', chunks: receiver.total })
  }
}

/** Size and mtime of a regular file; undefined for a link or anything else. */
function fstatSafe(path: string): { size: number; mtimeMs: number } | undefined {
  const stat = lstatSync(path)
  return stat.isFile() ? { size: stat.size, mtimeMs: stat.mtimeMs } : undefined
}

function lstatSafe(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path)
  } catch {
    return undefined
  }
}

/**
 * Opens `name` under `outDir` only if it really is a file inside it. `O_NOFOLLOW` covers the
 * last component; the real path and the inode check cover a directory the worker swapped for
 * a link, before or during the open.
 */
export function openInside(outDir: string, name: string): number | undefined {
  if (!lstatSafe(outDir)?.isDirectory()) return undefined
  let root: string
  let real: string
  try {
    root = realpathSync(outDir)
    real = realpathSync(join(outDir, name))
  } catch {
    return undefined
  }
  if (!real.startsWith(root + sep)) return undefined
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  const fd = openSync(real, flags)
  const opened = fstatSync(fd)
  let again = ''
  try {
    again = realpathSync(join(outDir, name))
  } catch {}
  const there = again === real ? lstatSafe(real) : undefined
  if (!there?.isFile() || there.ino !== opened.ino || there.dev !== opened.dev) {
    closeSync(fd)
    return undefined
  }
  return fd
}

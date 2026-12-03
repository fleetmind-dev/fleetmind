import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import { type KeyPair, openSealed, sha256Hex } from '@fleetmind/core'
import { NodePolicy } from '@fleetmind/protocol'

export interface NodeConfig {
  nodeId: string
  label: string
  conductorUrl: string
  /** Pinned at enrolment: the node obeys instructions signed by this key and nothing else. */
  conductorSignPub: string
  tags: string[]
  /** The Claude Code CLI to run, when it is not `claude` on the PATH. */
  claudeCommand?: string[]
  /** The conductor program, when the master may move here and it is not `fleetmind` on the PATH. */
  conductorCommand?: string[]
  /** The CLI that lists issues for loops, when it is not `gh` on the PATH. */
  ghCommand?: string[]
  /** `auto` (default), `required` (no sandbox, no workers) or `off`. */
  sandbox?: 'auto' | 'required' | 'off'
  /** Programs under a hidden directory that sandboxed workers must still be able to run. */
  sandboxKeep?: string[]
}

export interface Handover {
  url: string
  signPub: string
  /** Until then the node tries only the new conductor. */
  until: number
}

export interface KeySet {
  sign: KeyPair
  box: KeyPair
}

export interface NodeKeys extends KeySet {
  /** New keys offered during a rotation, until a handshake with them succeeds. */
  next?: KeySet
}

interface Persisted {
  lastCounter: number
  lastHash: string | null
  policyVersion: number
  policy: NodePolicy | null
  removed: boolean
}

export interface LocalAuditEntry {
  seq: number
  ts: number
  action: string
  detail: Record<string, unknown>
  prev: string
  hash: string
}

/** Writes a file so that a crash leaves either the old or the new content, never a mix. */
export function writeAtomic(path: string, text: string, mode = 0o600): void {
  const temp = `${path}.tmp`
  const fd = openSync(temp, 'w', mode)
  try {
    writeSync(fd, text)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(temp, path)
}

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T

/** Everything a node keeps on disk: identity, the pinned conductor key, policy, counters, audit. */
export class NodeState {
  readonly config: NodeConfig
  keys: NodeKeys
  private data: Persisted
  private head: { seq: number; hash: string } = { seq: 0, hash: '' }

  constructor(readonly dir: string) {
    if (!NodeState.exists(dir)) throw new Error(`no node is enrolled in ${dir}`)
    this.config = readJson(join(dir, 'node.json'))
    this.keys = readJson(join(dir, 'keys.json'))
    const statePath = join(dir, 'state.json')
    this.data = existsSync(statePath)
      ? readJson(statePath)
      : { lastCounter: 0, lastHash: null, policyVersion: 0, policy: null, removed: false }
    const last = this.auditFile(0).at(-1) ?? this.auditFile(1).at(-1)
    if (last) this.head = { seq: last.seq, hash: last.hash }
    // A power cut during an append leaves a torn last line: end it so the next entry starts clean.
    const current = this.auditPath(0)
    if (existsSync(current) && !readFileSync(current, 'utf8').endsWith('\n')) {
      appendFileSync(current, '\n')
    }
  }

  static exists(dir: string): boolean {
    return existsSync(join(dir, 'node.json')) && existsSync(join(dir, 'keys.json'))
  }

  static create(dir: string, config: NodeConfig, keys: KeySet): NodeState {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeAtomic(join(dir, 'keys.json'), JSON.stringify(keys))
    writeAtomic(join(dir, 'node.json'), JSON.stringify(config, null, 2))
    return new NodeState(dir)
  }

  get lastCounter(): number {
    return this.data.lastCounter
  }

  get lastInstruction(): { counter: number; hash: string } | null {
    return this.data.lastHash ? { counter: this.data.lastCounter, hash: this.data.lastHash } : null
  }

  get policy(): NodePolicy | null {
    return this.data.policy
  }

  get policyVersion(): number {
    return this.data.policyVersion
  }

  get removed(): boolean {
    return this.data.removed
  }

  private save(): void {
    writeAtomic(join(this.dir, 'state.json'), JSON.stringify(this.data))
  }

  /** Persisted before the instruction runs, so a crash can never make a replay acceptable. */
  acceptInstruction(counter: number, hash: string): void {
    this.data.lastCounter = counter
    this.data.lastHash = hash
    this.save()
  }

  setPolicy(version: number, policy: NodePolicy): void {
    this.data.policyVersion = version
    this.data.policy = NodePolicy.parse(policy)
    this.save()
  }

  markRemoved(): void {
    this.data.removed = true
    this.save()
  }

  /** A conductor move this node accepted and has not finished yet (PLAN 5.19). */
  get handover(): Handover | null {
    const path = join(this.dir, 'handover.json')
    return existsSync(path) ? readJson<Handover>(path) : null
  }

  /** Where to connect and which key to expect: the new conductor while a move is pending. */
  get conductor(): { url: string; signPub: string } {
    return this.handover ?? { url: this.config.conductorUrl, signPub: this.config.conductorSignPub }
  }

  startHandover(handover: Handover): void {
    writeAtomic(join(this.dir, 'handover.json'), JSON.stringify(handover))
  }

  /** The new conductor proved the key: it becomes the pinned one. */
  finishHandover(): void {
    const handover = this.handover
    if (!handover) return
    const config = this.config as { conductorUrl: string; conductorSignPub: string }
    config.conductorUrl = handover.url
    config.conductorSignPub = handover.signPub
    writeAtomic(join(this.dir, 'node.json'), JSON.stringify(this.config, null, 2))
    rmSync(join(this.dir, 'handover.json'), { force: true })
  }

  /** The move did not happen in time: the node goes back to the conductor it pinned. */
  dropHandover(): void {
    rmSync(join(this.dir, 'handover.json'), { force: true })
  }

  saveKeys(keys: NodeKeys): void {
    this.keys = keys
    writeAtomic(join(this.dir, 'keys.json'), JSON.stringify(keys))
  }

  /** Opens a box sealed to this node. During a key rotation either key may be the target. */
  open(sealed: string, aad?: string): Buffer {
    for (const keys of [this.keys.next, this.keys]) {
      if (!keys) continue
      try {
        return openSealed(keys.box, sealed, aad)
      } catch {
        // try the other key
      }
    }
    throw new Error('sealed value is not addressed to this node')
  }

  /** Size at which `audit.jsonl` is rotated, and how many rotated files are kept. */
  static auditMaxBytes = 10 * 1024 * 1024
  static auditKeep = 5

  /** Local, hash-chained record of what this node was told and did (PLAN 5.10). */
  audit(action: string, detail: Record<string, unknown> = {}): void {
    const seq = this.head.seq + 1
    const ts = Date.now()
    const prev = this.head.hash
    const hash = sha256Hex(JSON.stringify([prev, seq, ts, action, detail]))
    const entry: LocalAuditEntry = { seq, ts, action, detail, prev, hash }
    this.rotateAudit()
    appendFileSync(this.auditPath(0), `${JSON.stringify(entry)}\n`, { mode: 0o600 })
    this.head = { seq, hash }
  }

  /** Every retained entry, oldest first; the chain continues across rotated files. */
  auditEntries(): LocalAuditEntry[] {
    const entries: LocalAuditEntry[] = []
    for (let i = NodeState.auditKeep; i >= 0; i--) entries.push(...this.auditFile(i))
    return entries
  }

  private auditPath(index: number): string {
    return join(this.dir, index === 0 ? 'audit.jsonl' : `audit.${index}.jsonl`)
  }

  private auditFile(index: number): LocalAuditEntry[] {
    const path = this.auditPath(index)
    if (!existsSync(path)) return []
    return readFileSync(path, 'utf8')
      .split('\n')
      .flatMap((line) => {
        if (!line) return []
        try {
          return [JSON.parse(line) as LocalAuditEntry]
        } catch {
          return [] // a line torn by a crash; the chain shows the gap
        }
      })
  }

  /** Keeps the record bounded over months of uptime: the oldest rotated file is dropped. */
  private rotateAudit(): void {
    const current = this.auditPath(0)
    if (!existsSync(current) || statSync(current).size < NodeState.auditMaxBytes) return
    rmSync(this.auditPath(NodeState.auditKeep), { force: true })
    for (let i = NodeState.auditKeep - 1; i >= 0; i--) {
      if (existsSync(this.auditPath(i))) renameSync(this.auditPath(i), this.auditPath(i + 1))
    }
  }
}

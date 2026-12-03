import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import { aeadOpen, aeadSeal, sealTo, signDetached, verifyDetached } from '@fleetmind/core'
import { type ArtifactMeta, type ArtifactRule, Bitmap } from '@fleetmind/protocol'
import { writeAtomic } from './state.js'

// End-to-end encrypted, chunked, resumable transfer of one artifact (PLAN 5.12). The conductor
// relays these frames and only ever sees ciphertext: the chunk key is sealed to the destination.

export const DEFAULT_CHUNK_SIZE = 4 * 1024 * 1024

export const chunkCount = (size: number, chunkSize: number): number => Math.ceil(size / chunkSize)

const nonceOf = (index: number): Buffer => {
  const nonce = Buffer.alloc(12)
  nonce.writeUInt32BE(index, 8)
  return nonce
}
const chunkAad = (transferId: string, index: number) => `fleetmind-chunk-v1:${transferId}:${index}`

/** What the header frame carries in its payload, covered by the source's signature. */
export interface TransferHeader {
  artifactId: string
  sha256: string
  size: number
  chunkSize: number
}

const headerMessage = (transferId: string, key: string, header: TransferHeader): string =>
  JSON.stringify([
    'fleetmind-transfer-v1',
    transferId,
    key,
    header.artifactId,
    header.sha256,
    header.size,
    header.chunkSize,
  ])

/** Source side of one attempt: a fresh key, sealed to the destination, and the chunk cipher. */
export class Outgoing {
  private readonly key = randomBytes(32)
  readonly sealedKey: string
  readonly sig: string
  readonly total: number

  constructor(
    readonly transferId: string,
    readonly header: TransferHeader,
    dstBoxPub: string,
    signPriv: string,
    private readonly contentPath: string,
  ) {
    this.sealedKey = sealTo(dstBoxPub, this.key, transferId)
    this.sig = signDetached(signPriv, headerMessage(transferId, this.sealedKey, header))
    this.total = chunkCount(header.size, header.chunkSize)
  }

  headerPayload(): Buffer {
    return Buffer.from(JSON.stringify(this.header))
  }

  /** Reads and encrypts chunk `index` of the content. */
  chunk(index: number): Buffer {
    const { chunkSize, size } = this.header
    const length = Math.min(chunkSize, size - index * chunkSize)
    const plain = Buffer.alloc(length)
    const fd = openSync(this.contentPath, 'r')
    try {
      readSync(fd, plain, 0, length, index * chunkSize)
    } finally {
      closeSync(fd)
    }
    return aeadSeal(this.key, nonceOf(index), plain, chunkAad(this.transferId, index))
  }
}

/** What the destination keeps on disk for a transfer, so it survives a restart. */
export interface ReceiveState {
  transferId: string
  artifact: ArtifactMeta
  rule: ArtifactRule
  srcLabel: string
  srcSignPub: string
  workerId?: string
  accountId?: string
  /** Unknown until the first header arrives. */
  chunkSize: number | null
  have: string
  state: 'receiving' | 'committed'
  createdAt: number
}

export type CommitResult = { ok: true } | { ok: false; code: 'hash_mismatch'; message: string }

/**
 * Destination side. Chunks are written in place into a temporary file at their offset, the
 * bitmap is saved after each one, and the file is committed only once its hash matches.
 */
export class Receiver {
  private key?: Buffer
  bitmap: Bitmap

  private constructor(
    private readonly dir: string,
    readonly state: ReceiveState,
  ) {
    this.bitmap = this.freshBitmap(state.have)
  }

  static create(dir: string, state: ReceiveState): Receiver {
    const receiver = new Receiver(dir, state)
    receiver.save()
    return receiver
  }

  static load(dir: string, transferId: string): Receiver | undefined {
    const path = join(dir, `${transferId}.json`)
    if (!existsSync(path)) return undefined
    return new Receiver(dir, JSON.parse(readFileSync(path, 'utf8')) as ReceiveState)
  }

  get partPath(): string {
    return join(this.dir, `${this.state.transferId}.part`)
  }

  get total(): number {
    return this.state.chunkSize ? chunkCount(this.state.artifact.size, this.state.chunkSize) : 0
  }

  /** True once every chunk is on disk. An empty file is complete after its header. */
  get complete(): boolean {
    return this.state.chunkSize !== null && this.bitmap.complete
  }

  get have(): string {
    return this.state.chunkSize === null ? '' : this.bitmap.toString()
  }

  private freshBitmap(encoded?: string): Bitmap {
    return new Bitmap(this.total, encoded || undefined)
  }

  private save(): void {
    this.state.have = this.have
    writeAtomic(join(this.dir, `${this.state.transferId}.json`), JSON.stringify(this.state))
  }

  /**
   * Checks the source's signature, opens the chunk key with `open` and adopts the chunk size.
   * A different chunk size than an earlier attempt starts the file over.
   */
  header(key: string, sig: string, payload: Buffer, open: (sealed: string) => Buffer): void {
    const header = JSON.parse(payload.toString('utf8')) as TransferHeader
    const { artifact, transferId } = this.state
    if (!verifyDetached(this.state.srcSignPub, headerMessage(transferId, key, header), sig)) {
      throw new Error('the header is not signed by the source node')
    }
    if (
      header.artifactId !== artifact.artifactId ||
      header.sha256 !== artifact.sha256 ||
      header.size !== artifact.size ||
      !Number.isInteger(header.chunkSize) ||
      header.chunkSize <= 0
    ) {
      throw new Error('the header does not describe the expected artifact')
    }
    this.key = open(key)
    if (this.state.chunkSize !== header.chunkSize) {
      this.state.chunkSize = header.chunkSize
      this.bitmap = this.freshBitmap()
      rmSync(this.partPath, { force: true })
    }
    if (!existsSync(this.partPath)) closeSync(openSync(this.partPath, 'w', 0o600))
    this.save()
  }

  /** Decrypts and stores one chunk. `nack` means it must be sent again. */
  chunk(index: number, sealed: Buffer): 'ack' | 'nack' {
    const { chunkSize } = this.state
    if (!this.key || chunkSize === null || index >= this.total) return 'nack'
    if (this.bitmap.has(index)) return 'ack'
    let plain: Buffer
    try {
      plain = aeadOpen(this.key, nonceOf(index), sealed, chunkAad(this.state.transferId, index))
    } catch {
      return 'nack'
    }
    const expected = Math.min(chunkSize, this.state.artifact.size - index * chunkSize)
    if (plain.length !== expected) return 'nack'
    const fd = openSync(this.partPath, 'r+')
    try {
      writeSync(fd, plain, 0, plain.length, index * chunkSize)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    this.bitmap.set(index)
    this.save()
    return 'ack'
  }

  /**
   * Checks the whole file against the registry hash and moves it to `target` (temp name,
   * fsync, rename). A mismatch discards everything received.
   */
  commit(target: string): CommitResult {
    const hash = createHash('sha256')
    const fd = openSync(this.partPath, 'r')
    try {
      const buffer = Buffer.alloc(1024 * 1024)
      for (;;) {
        const read = readSync(fd, buffer, 0, buffer.length, null)
        if (read === 0) break
        hash.update(buffer.subarray(0, read))
      }
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    const actual = hash.digest('hex')
    if (actual !== this.state.artifact.sha256) {
      this.discard()
      return { ok: false, code: 'hash_mismatch', message: `received ${actual}` }
    }
    renameSync(this.partPath, target)
    this.state.state = 'committed'
    this.save()
    return { ok: true }
  }

  discard(): void {
    rmSync(this.partPath, { force: true })
    rmSync(join(this.dir, `${this.state.transferId}.json`), { force: true })
  }
}

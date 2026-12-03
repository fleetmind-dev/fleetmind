import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPair, openSealed } from '@fleetmind/core'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Outgoing, Receiver } from '../src/transfer.js'

/** Small seeded generator, so a failing case can be replayed from its seed. */
function rng(seed: number) {
  let state = seed >>> 0
  return (below: number): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return (((t ^ (t >>> 14)) >>> 0) % below) as number
  }
}

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fleetmind-transfer-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const dstBox = generateKeyPair('x25519')
const srcSign = generateKeyPair('ed25519')
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex')

function setup(content: Buffer, chunkSize: number, transferId = 'xfer_test') {
  const source = join(dir, 'source')
  writeFileSync(source, content)
  const artifact = {
    artifactId: 'art_test',
    name: 'report.txt',
    kind: 'file' as const,
    size: content.length,
    sha256: sha(content),
    classification: 'personal',
  }
  const attempt = () =>
    new Outgoing(
      transferId,
      { artifactId: artifact.artifactId, sha256: artifact.sha256, size: content.length, chunkSize },
      dstBox.pub,
      srcSign.priv,
      source,
    )
  const open = (sealed: string) => openSealed(dstBox, sealed, transferId)
  const receiver = Receiver.create(dir, {
    transferId,
    artifact,
    rule: { leaveHome: true },
    srcLabel: 'vps',
    srcSignPub: srcSign.pub,
    chunkSize: null,
    have: '',
    state: 'receiving',
    createdAt: Date.now(),
  })
  return { source, artifact, attempt, open, receiver }
}

describe('chunked transfer (property style)', () => {
  it('delivers the exact file through random cuts, duplicates and reordering', () => {
    for (let seed = 1; seed <= 16; seed++) {
      const random = rng(seed)
      const content = Buffer.from(Array.from({ length: random(3000) }, () => random(256)))
      const chunkSize = 16 + random(200)
      const { attempt, open, receiver: first } = setup(content, chunkSize, `xfer_${seed}`)
      let receiver = first
      let out = attempt()
      receiver.header(out.sealedKey, out.sig, out.headerPayload(), open)
      let rounds = 0
      while (!receiver.complete) {
        expect(rounds++).toBeLessThan(50)
        // What the source sends in this attempt: only what the destination lacks.
        const missing = receiver.bitmap.missing()
        const stream = missing.flatMap((index) => (random(4) === 0 ? [index, index] : [index]))
        for (let i = stream.length - 1; i > 0; i--) {
          const j = random(i + 1)
          ;[stream[i], stream[j]] = [stream[j] as number, stream[i] as number]
        }
        const cutAt = random(3) === 0 ? stream.length : random(stream.length + 1)
        for (const index of stream.slice(0, cutAt)) {
          expect(missing).toContain(index)
          expect(receiver.chunk(index, out.chunk(index))).toBe('ack')
        }
        if (receiver.complete) break
        // A cut or a restart: the state comes back from disk, the next attempt has a new key.
        const before = receiver.bitmap.toString()
        receiver = Receiver.load(dir, `xfer_${seed}`) as Receiver
        expect(receiver.have).toBe(before)
        const stale = out
        out = attempt()
        receiver.header(out.sealedKey, out.sig, out.headerPayload(), open)
        const left = receiver.bitmap.missing()
        // A chunk left over from the previous attempt no longer opens.
        if (left[0] !== undefined)
          expect(receiver.chunk(left[0], stale.chunk(left[0]))).toBe('nack')
      }
      const target = join(dir, `committed-${seed}`)
      expect(receiver.commit(target)).toEqual({ ok: true })
      expect(readFileSync(target).equals(content)).toBe(true)
    }
    // Every chunk is written to disk and synced, which is slow on some CI machines.
  }, 60_000)

  it('rejects a corrupted chunk and accepts it when sent again', () => {
    const content = Buffer.from('a'.repeat(500))
    const { attempt, open, receiver } = setup(content, 64)
    const out = attempt()
    receiver.header(out.sealedKey, out.sig, out.headerPayload(), open)
    const corrupted = out.chunk(3)
    corrupted[5] = (corrupted[5] as number) ^ 0xff
    expect(receiver.chunk(3, corrupted)).toBe('nack')
    expect(receiver.bitmap.has(3)).toBe(false)
    for (let index = 0; index < out.total; index++) receiver.chunk(index, out.chunk(index))
    expect(receiver.complete).toBe(true)
    expect(receiver.commit(join(dir, 'ok'))).toEqual({ ok: true })
  })

  it('refuses a header the source did not sign', () => {
    const { attempt, open, receiver } = setup(Buffer.from('hello'), 4)
    const out = attempt()
    const other = generateKeyPair('ed25519')
    const forged = new Outgoing(
      'xfer_test',
      out.header,
      dstBox.pub,
      other.priv,
      join(dir, 'source'),
    )
    expect(() =>
      receiver.header(forged.sealedKey, forged.sig, forged.headerPayload(), open),
    ).toThrow(/not signed/)
  })

  it('discards the copy when the final hash does not match', () => {
    const content = Buffer.from('the real content')
    const { attempt, open, receiver, source } = setup(content, 5)
    // The source's bytes changed after registration: same size, different hash.
    writeFileSync(source, Buffer.from('the fake content'))
    const out = attempt()
    receiver.header(out.sealedKey, out.sig, out.headerPayload(), open)
    for (let index = 0; index < out.total; index++) receiver.chunk(index, out.chunk(index))
    const target = join(dir, 'committed')
    expect(receiver.commit(target)).toMatchObject({ ok: false, code: 'hash_mismatch' })
    expect(existsSync(target)).toBe(false)
    expect(existsSync(receiver.partPath)).toBe(false)
    expect(Receiver.load(dir, 'xfer_test')).toBeUndefined()
  })

  it('refuses a signed header that describes another artifact', () => {
    const { open, receiver, source, artifact } = setup(Buffer.from('hello'), 4)
    const other = new Outgoing(
      'xfer_test',
      { artifactId: artifact.artifactId, sha256: artifact.sha256, size: 6, chunkSize: 4 },
      dstBox.pub,
      srcSign.priv,
      source,
    )
    expect(() => receiver.header(other.sealedKey, other.sig, other.headerPayload(), open)).toThrow(
      /expected artifact/,
    )
    expect(receiver.complete).toBe(false)
  })

  it('asks again for a chunk before the header or past the end', () => {
    const content = Buffer.from('b'.repeat(100))
    const { attempt, open, receiver } = setup(content, 32)
    const out = attempt()
    expect(receiver.chunk(0, out.chunk(0))).toBe('nack')
    receiver.header(out.sealedKey, out.sig, out.headerPayload(), open)
    expect(receiver.chunk(out.total, out.chunk(0))).toBe('nack')
    expect(receiver.bitmap.missing()).toEqual([0, 1, 2, 3])
  })

  it('starts the file over when a later attempt uses another chunk size', () => {
    const content = Buffer.from('c'.repeat(300))
    const { attempt, open, receiver: first } = setup(content, 64)
    const out = attempt()
    first.header(out.sealedKey, out.sig, out.headerPayload(), open)
    expect(first.chunk(0, out.chunk(0))).toBe('ack')
    const receiver = Receiver.load(dir, 'xfer_test') as Receiver
    const next = new Outgoing(
      'xfer_test',
      { ...out.header, chunkSize: 100 },
      dstBox.pub,
      srcSign.priv,
      join(dir, 'source'),
    )
    receiver.header(next.sealedKey, next.sig, next.headerPayload(), open)
    expect(receiver.total).toBe(3)
    expect(receiver.bitmap.missing()).toEqual([0, 1, 2])
    for (let index = 0; index < next.total; index++) receiver.chunk(index, next.chunk(index))
    expect(receiver.commit(join(dir, 'ok'))).toEqual({ ok: true })
    expect(readFileSync(join(dir, 'ok')).equals(content)).toBe(true)
  })

  it('commits an empty file after the header alone', () => {
    const { attempt, open, receiver } = setup(Buffer.alloc(0), 16)
    const out = attempt()
    receiver.header(out.sealedKey, out.sig, out.headerPayload(), open)
    expect(receiver.complete).toBe(true)
    expect(receiver.commit(join(dir, 'empty'))).toEqual({ ok: true })
  })
})

import { appendFileSync, existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256Hex } from '@fleetmind/core'
import { afterEach, describe, expect, it } from 'vitest'
import { type KeySet, type LocalAuditEntry, NodeState } from '../src/state.js'

const keys = { sign: { publicKey: 'p', secretKey: 's' }, box: { publicKey: 'p', secretKey: 's' } }
const create = (dir: string) =>
  NodeState.create(
    dir,
    {
      nodeId: 'n1',
      label: 'company-pc',
      conductorUrl: 'wss://example.com',
      conductorSignPub: 'k',
      tags: [],
    },
    keys as unknown as KeySet,
  )

/** Months of uptime must not grow the node's local record without bound. */
describe('node audit record rotation', () => {
  const defaults = { max: NodeState.auditMaxBytes, keep: NodeState.auditKeep }
  afterEach(() => {
    NodeState.auditMaxBytes = defaults.max
    NodeState.auditKeep = defaults.keep
  })

  it('rotates at the size cap, keeps a bounded number of files, and keeps the chain', () => {
    NodeState.auditMaxBytes = 400
    NodeState.auditKeep = 2
    const dir = join(mkdtempSync(join(tmpdir(), 'audit-rot-')), 'state')
    const state = create(dir)
    for (let i = 0; i < 60; i++) state.audit('worker.spawned', { i })

    expect(existsSync(join(dir, 'audit.1.jsonl'))).toBe(true)
    expect(existsSync(join(dir, 'audit.2.jsonl'))).toBe(true)
    expect(existsSync(join(dir, 'audit.3.jsonl'))).toBe(false)

    const entries = state.auditEntries()
    expect(entries.length).toBeLessThan(60)
    expect(entries.at(-1)?.seq).toBe(60)
    for (const [k, e] of entries.entries()) {
      expect(e.hash).toBe(sha256Hex(JSON.stringify([e.prev, e.seq, e.ts, e.action, e.detail])))
      if (k > 0) {
        const before = entries[k - 1] as LocalAuditEntry
        expect(e.seq).toBe(before.seq + 1)
        expect(e.prev).toBe(before.hash)
      }
    }
  })

  it('continues the chain after a restart right after a rotation', () => {
    NodeState.auditMaxBytes = 1
    const dir = join(mkdtempSync(join(tmpdir(), 'audit-rot-')), 'state')
    const state = create(dir)
    state.audit('a')
    state.audit('b') // rotates: audit.jsonl now holds only b
    const reopened = new NodeState(dir)
    reopened.audit('c')
    const [b, c] = reopened.auditEntries().slice(-2) as [LocalAuditEntry, LocalAuditEntry]
    expect(b.action).toBe('b')
    expect(c.seq).toBe(b.seq + 1)
    expect(c.prev).toBe(b.hash)
  })

  it('starts again after a crash tore the last line, and keeps the chain', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'audit-rot-')), 'state')
    const state = create(dir)
    state.audit('a')
    appendFileSync(join(dir, 'audit.jsonl'), '{"seq":2,"ts":1,"act')
    const reopened = new NodeState(dir)
    reopened.audit('b')
    const entries = new NodeState(dir).auditEntries()
    expect(entries.map((e) => e.action)).toEqual(['a', 'b'])
    expect(entries[1]?.prev).toBe(entries[0]?.hash)
  })
})

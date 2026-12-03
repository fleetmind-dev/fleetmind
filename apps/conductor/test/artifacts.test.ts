import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { NodeState } from '@fleetmind/node'
import {
  ArtifactRule,
  Bitmap,
  type ConductorFrame,
  type InstructionOf,
  NodePolicy,
} from '@fleetmind/protocol'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { effectiveRule, expiryOf, moveVerdict, parseRetention } from '../src/artifacts.js'
import type { ArtifactRow } from '../src/store.js'
import type { SpawnResult } from '../src/workers.js'
import { Harness, type TestNode, waitFor } from './harness.js'

const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
/** Fast scans for the tests that do not measure the registry delay itself. */
const fast = { artifacts: { scanMs: 100 } }
const MASTER = {
  spawnWorkers: true,
  maxWorkers: 4,
  adapters: ['fake'],
  permissionTierMax: 'edit',
}
const CLI = { via: 'cli' as const, actor: 'cli' }

let h: Harness
beforeEach(async () => {
  h = await Harness.start()
  h.conductor.artifacts.chunkSize = 64
})
afterEach(async () => {
  await h.close()
})

const store = () => h.conductor.store
const audit = (action: string) =>
  store()
    .auditRows({ action, limit: 200 })
    .map((row) => ({
      id: row.id,
      actor: row.actor,
      target: row.target,
      ...(JSON.parse(row.detail_json) as Record<string, unknown>),
    }))
const nodeAudit = (node: TestNode, action: string) =>
  new NodeState(node.dir).auditEntries().filter((entry) => entry.action === action)

async function setPolicy(node: TestNode, body: Record<string, unknown>): Promise<void> {
  const policy = NodePolicy.parse({ node: node.label, ...body })
  const { version } = h.conductor.policies.set(node.id, policy, 'test')
  await h.conductor.hub.instruct(node.id, { op: 'policy.set', version, policy })
  await waitFor(() => node.agent.state.policyVersion === version, `the policy on ${node.label}`)
}

function job(node: TestNode, account: string, lines: string[]) {
  const result: SpawnResult = h.conductor.workers.spawn({
    prompt: lines.join('\n'),
    node: node.label,
    account,
    scope: { tier: 'edit' },
    spawnedBy: 'test',
  })
  if (!result.ok) throw new Error(`spawn refused: ${result.rule}: ${result.message}`)
  return result
}

/** The artifact a job left, once the job is over and the registration is final. */
const finalArtifact = (workerId: string, timeoutMs = 10_000): Promise<ArtifactRow> =>
  waitFor(
    () =>
      store()
        .artifactList({ workerIds: [workerId] })
        .find((row) => row.final === 1),
    'a final artifact',
    timeoutMs,
  )
const copies = (artifactId: string) =>
  store()
    .artifactCopies(artifactId)
    .map((copy) => store().node(copy.node_id)?.label)
    .sort()
const words = (count: number, marker = '') =>
  Array.from({ length: count }, (_, i) => (i === Math.floor(count / 2) ? marker : `w${i}`)).join(
    ' ',
  )

/** A personal account on `vps` and a `nas` that accepts personal artifacts from it. */
async function personalFleet(rule: Record<string, unknown> = {}) {
  const vps = await h.addNode('vps', fast)
  const nas = await h.addNode('nas', fast)
  await h.allow(vps, 'personal-account', {
    policy: { master: MASTER, artifacts: { maySendTo: ['nas'] } },
    account: { caps: { classification: 'personal', artifacts: rule } },
  })
  await setPolicy(nas, {
    artifacts: { mayReceiveFrom: ['vps'], classificationsAllowedIn: ['personal'] },
  })
  return { vps, nas }
}

/** Wraps what the conductor relays to nodes, to watch, corrupt or cut the stream. */
function onRelayOut(
  hook: (
    nodeId: string,
    frame: ConductorFrame,
    payload: Uint8Array | undefined,
  ) => Uint8Array | undefined,
): void {
  const hub = h.conductor.hub
  const original = hub.sendFrame.bind(hub)
  hub.sendFrame = (nodeId, frame, payload) => original(nodeId, frame, hook(nodeId, frame, payload))
}

describe('artifacts (acceptance 14)', () => {
  it('hides the name and hash of an artifact that may not leave a metadataPrivate node', async () => {
    const work = await h.addNode('work-pc', fast)
    await h.allow(work, 'work-account', {
      policy: { master: MASTER, artifacts: { metadataPrivate: true } },
      account: {
        caps: { classification: 'work', artifacts: { home: 'work-pc', leaveHome: false } },
      },
    })
    const run = job(work, 'work-account', ['!write out/salaries.csv private names'])
    const row = await finalArtifact(run.workerId)
    const view = h.conductor.artifacts.view(row)
    expect(view.name).toBe('[private]')
    expect(view).not.toHaveProperty('sha256')
    expect(await h.conductor.commands.run('artifact list', CLI)).not.toContain('salaries')
  })

  it('(a) registers a file within 30 s of being written, while the job still runs', async () => {
    // The default scan interval: this is the delay an operator gets.
    const work = await h.addNode('work-pc')
    await h.allow(work, 'work-account', {
      policy: { master: MASTER },
      account: {
        caps: { classification: 'work', artifacts: { home: 'work-pc', leaveHome: false } },
      },
    })
    const started = Date.now()
    const run = job(work, 'work-account', [
      '!env FLEETMIND_OUT',
      '!write out/report.md quarterly numbers',
      '!sleep 20000',
    ])
    const row = await waitFor(
      () => store().artifactList({ workerIds: [run.workerId] })[0],
      'the artifact in the registry',
      30_000,
    )
    expect(Date.now() - started).toBeLessThan(30_000)
    expect(row).toMatchObject({
      name: 'report.md',
      kind: 'file',
      size: 'quarterly numbers\n'.length,
      sha256: sha('quarterly numbers\n'),
      worker_id: run.workerId,
      task_id: run.taskId,
      account_id: 'work-account',
      origin_node_id: work.id,
      classification: 'work',
      final: 0,
    })
    expect(store().worker(run.workerId)?.state).toBe('running')
    const outDir = join(work.dir, 'workers', run.workerId, 'work', 'out')
    const said = store()
      .events(run.workerId)
      .filter((event) => event.type === 'text')
      .map((event) => (JSON.parse(event.payload_json) as { text: string }).text)
    expect(said[0]).toBe(outDir)

    // At the end it is registered once more, and outlives the worker's directory.
    h.conductor.workers.stop(run.workerId, 'kill', 'test', 'enough')
    await waitFor(() => store().artifact(row.id)?.final === 1, 'the final registration')
    await waitFor(() => !existsSync(join(work.dir, 'workers', run.workerId)), 'the cleanup')
    expect(readFileSync(work.artifacts.contentPath(row.id), 'utf8')).toBe('quarterly numbers\n')
    expect(copies(row.id)).toEqual(['work-pc'])
    expect(store().artifact(row.id)?.state).toBe('homed')
    expect(audit('artifact.registered')[0]).toMatchObject({ target: row.id, name: 'report.md' })
  }, 45_000)

  it('copies a file that keeps growing once it settles, not on every scan', async () => {
    const work = await h.addNode('work-pc', fast)
    await h.allow(work, 'work-account', { policy: { master: MASTER } })
    let reports = 0
    h.conductor.hub.on('frame', (_nodeId, frame) => {
      if (frame.t === 'artifact.report') reports++
    })
    const grow = Array.from({ length: 15 }, (_, i) => [
      `!append out/run.log line ${i}`,
      '!sleep 60',
    ])
    const run = job(work, 'work-account', ['!write out/run.log start', ...grow.flat()])
    const row = await waitFor(
      () =>
        store()
          .artifactList({ workerIds: [run.workerId] })
          .find((a) => a.final === 1),
      'the final artifact',
    )
    expect(row.sha256).toBe(
      sha(`start\n${Array.from({ length: 15 }, (_, i) => `line ${i}\n`).join('')}`),
    )
    // About 9 scans ran while it grew; each one used to copy and report it again.
    expect(reports).toBeLessThanOrEqual(3)
  })

  it('does not keep an output file that would pass the node disk cap', async () => {
    const work = await h.addNode('work-pc', fast)
    // About 100 bytes: room for the small file, not for the large one.
    await h.allow(work, 'work-account', {
      policy: { master: MASTER, artifacts: { maxDiskMB: 0.0001 } },
    })
    const run = job(work, 'work-account', [
      '!write out/small.md tiny',
      `!write out/large.md ${words(60)}`,
    ])
    await finalArtifact(run.workerId)
    await waitFor(() => nodeAudit(work, 'artifact.over_cap').length > 0, 'the over-cap record')
    expect(
      store()
        .artifactList({ workerIds: [run.workerId] })
        .map((a) => a.name),
    ).toEqual(['small.md'])
    const kept = readdirSync(join(work.dir, 'artifacts', 'store'))
    expect(kept).toHaveLength(1)
  })

  it('at the disk cap removes the oldest copies retention lets go, never a keep one', async () => {
    const work = await h.addNode('work-pc', fast)
    // About 100 bytes: room for two 30-byte files, not for a third of 60.
    await h.allow(work, 'archive-account', {
      policy: { master: MASTER, artifacts: { maxDiskMB: 0.0001 } },
    })
    await h.allow(work, 'scratch-account', {
      account: { caps: { artifacts: { retention: { mode: 'ttl', seconds: 86_400 } } } },
    })
    const kept = await finalArtifact(
      job(work, 'archive-account', [`!write out/keep.md ${'k'.repeat(29)}`]).workerId,
    )
    const old = await finalArtifact(
      job(work, 'scratch-account', [`!write out/old.md ${'o'.repeat(29)}`]).workerId,
    )
    await waitFor(() => work.artifacts.held().includes(old.id), 'the old copy on the node')
    const fresh = await finalArtifact(
      job(work, 'scratch-account', [`!write out/new.md ${'n'.repeat(59)}`]).workerId,
    )

    expect(work.artifacts.held().sort()).toEqual([kept.id, fresh.id].sort())
    expect(nodeAudit(work, 'artifact.evicted').map((e) => e.detail.artifact)).toEqual([old.id])
    const tombstone = await waitFor(() => {
      const row = store().artifact(old.id)
      return row?.state === 'expired' && row.deleted_at ? row : undefined
    }, 'the tombstone')
    expect(tombstone).toMatchObject({ name: 'old.md', sha256: old.sha256 })
    expect(store().artifact(kept.id)).toMatchObject({ state: 'local', deleted_at: null })
    expect(audit('artifact.expired').map((a) => a.target)).toEqual([old.id])

    // Removing what may go would not free enough: the new file is not kept, nothing is removed.
    job(work, 'archive-account', [`!write out/big.md ${'b'.repeat(80)}`])
    await waitFor(() => nodeAudit(work, 'artifact.over_cap').length > 0, 'the over-cap record')
    expect(work.artifacts.held().sort()).toEqual([kept.id, fresh.id].sort())
  })

  it('(b) a leaveHome:false artifact is refused by conductor, source and destination, and audited', async () => {
    const work = await h.addNode('work-pc', fast)
    const nas = await h.addNode('nas', fast)
    await h.allow(work, 'work-account', {
      policy: {
        master: MASTER,
        artifacts: { maySendTo: ['*'], classificationsAllowedIn: ['work'] },
      },
      account: {
        caps: { classification: 'work', artifacts: { home: 'work-pc', leaveHome: false } },
      },
    })
    await setPolicy(nas, {
      artifacts: { mayReceiveFrom: ['*'], classificationsAllowedIn: ['personal'] },
    })
    const run = job(work, 'work-account', ['!write out/plan.md work only'])
    const row = await finalArtifact(run.workerId)

    // The conductor: the operator, the master and a worker all get nothing.
    for (const mode of ['move', 'copy']) {
      const answer = await h.conductor.commands.run(`artifact ${mode} ${row.id} nas`, CLI)
      expect(answer).toMatch(/refused \(leave_home_false\)/)
    }
    const master = h.conductor.capabilities.call(
      { kind: 'master', name: 'master' },
      'artifacts_move',
      { artifact: row.id, node: 'nas', copy: true },
    )
    expect(master).toMatchObject({ isError: true })
    expect(master.text).toMatch(/leave_home_false/)
    const worker = h.conductor.capabilities.call(
      { kind: 'worker', name: `worker:${run.workerId}`, workerId: run.workerId },
      'artifacts_move',
      { artifact: row.id, node: 'nas' },
    )
    expect(worker.isError).toBe(true)
    // Workers have no move tool at all; the attempt is audited below.
    expect(worker.text).toBe('unknown tool artifacts_move')
    expect(audit('artifact.transfer_refused').length).toBeGreaterThanOrEqual(3)
    expect(audit('artifact.transfer_refused')[0]).toMatchObject({
      target: row.id,
      layer: 'conductor',
      rule: 'leave_home_false',
    })
    expect(audit('capability.denied')[0]).toMatchObject({ actor: `worker:${run.workerId}` })

    // The source node, sent a signed instruction that skipped the conductor's check.
    const nasRow = store().node(nas.id)
    const workRow = store().node(work.id)
    const sent = await h.conductor.hub.instruct(work.id, {
      op: 'transfer.send',
      transferId: 'xfer_forged_send',
      artifactId: row.id,
      sha256: row.sha256,
      dstNodeId: nas.id,
      dstLabel: 'nas',
      dstBoxPub: nasRow?.box_pubkey as string,
      chunkSize: 64,
    })
    expect(sent).toMatchObject({ ok: false, code: 'leave_home_false' })
    expect(nodeAudit(work, 'instruction.refused').at(-1)?.detail).toMatchObject({
      op: 'transfer.send',
      code: 'leave_home_false',
    })

    // The destination, with the true rule and with one that pretends the artifact may leave.
    const artifact = {
      artifactId: row.id,
      name: row.name,
      kind: 'file' as const,
      size: row.size,
      sha256: row.sha256,
      classification: 'work',
    }
    for (const rule of [{ home: 'work-pc', leaveHome: false }, { leaveHome: true }]) {
      const received = await h.conductor.hub.instruct(nas.id, {
        op: 'transfer.receive',
        transferId: `xfer_forged_${rule.leaveHome}`,
        artifact,
        rule,
        srcNodeId: work.id,
        srcLabel: 'work-pc',
        srcSignPub: workRow?.pubkey as string,
      })
      expect(received).toMatchObject({ ok: false, code: 'classification_not_allowed' })
    }
    expect(nodeAudit(nas, 'instruction.refused').map((entry) => entry.detail.code)).toEqual([
      'classification_not_allowed',
      'classification_not_allowed',
    ])

    // A destination that does take work artifacts still refuses one that may not leave home.
    await setPolicy(nas, {
      artifacts: { mayReceiveFrom: ['*'], classificationsAllowedIn: ['personal', 'work'] },
    })
    const pinned = await h.conductor.hub.instruct(nas.id, {
      op: 'transfer.receive',
      transferId: 'xfer_forged_pinned',
      artifact,
      rule: { home: 'work-pc', leaveHome: false },
      srcNodeId: work.id,
      srcLabel: 'work-pc',
      srcSignPub: workRow?.pubkey as string,
    })
    expect(pinned).toMatchObject({ ok: false, code: 'leave_home_false' })
    expect(nodeAudit(nas, 'instruction.refused').at(-1)?.detail).toMatchObject({
      op: 'transfer.receive',
      code: 'leave_home_false',
    })
    expect(await h.conductor.commands.run(`artifact move ${row.id} nas`, CLI)).toMatch(
      /leave_home_false/,
    )

    expect(copies(row.id)).toEqual(['work-pc'])
    expect(existsSync(nas.artifacts.contentPath(row.id))).toBe(false)
    expect(store().transferList({ artifactId: row.id })).toEqual([])
  })

  it('(c) moves a personal artifact to its home after the job; the source goes only after the verified commit', async () => {
    const { vps, nas } = await personalFleet({ home: 'nas' })
    const text = words(150)
    const run = job(vps, 'personal-account', [`!write out/notes.txt ${text}`])
    const row = await waitFor(
      () =>
        store()
          .artifactList({ workerIds: [run.workerId] })
          .find((r) => r.state === 'homed'),
      'the artifact at home',
      15_000,
    )
    expect(copies(row.id)).toEqual(['nas'])
    const received = readFileSync(nas.artifacts.contentPath(row.id))
    expect(received.toString()).toBe(`${text}\n`)
    expect(sha(received)).toBe(row.sha256)
    expect(row.home_node_id).toBe(nas.id)
    expect(existsSync(vps.artifacts.contentPath(row.id))).toBe(false)
    const [transfer] = store().transferList({ artifactId: row.id })
    expect(transfer).toMatchObject({ mode: 'move', state: 'done', requested_by: 'policy' })
    expect(transfer?.chunks_total).toBeGreaterThan(5)

    const verified = audit('artifact.copy_verified').find((a) => a.target === row.id)
    const deleted = audit('artifact.copy_deleted').find((a) => a.target === row.id)
    expect(verified).toMatchObject({ node: 'nas', sha256: row.sha256 })
    expect(deleted).toMatchObject({ node: 'vps', reason: 'moved' })
    expect((verified?.id as number) < (deleted?.id as number)).toBe(true)
    // On the nodes too: the destination committed before the source deleted.
    const committedAt = nodeAudit(nas, 'transfer.committed')[0]?.ts as number
    const deletedAt = nodeAudit(vps, 'artifact.deleted')[0]?.ts as number
    expect(committedAt).toBeLessThanOrEqual(deletedAt)
  })

  it('follows the artifact settings where no rule or policy says otherwise', async () => {
    const { vps, nas } = await personalFleet()
    const by = { actor: 'operator', surface: 'chat' as const, operator: true }
    const global = { kind: 'global' as const, id: '' }
    const { settings } = h.conductor
    settings.request({ key: 'artifacts.default', value: 'home:nas', scope: global }, by)
    settings.request({ key: 'artifacts.retention', value: 'ttl:30d', scope: global }, by)
    const run = job(vps, 'personal-account', ['!write out/report.txt from the settings'])
    const row = await waitFor(
      () =>
        store()
          .artifactList({ workerIds: [run.workerId] })
          .find((r) => r.state === 'homed'),
      'the artifact at the home the setting names',
      15_000,
    )
    expect(copies(row.id)).toEqual(['nas'])
    expect(row.home_node_id).toBe(nas.id)
    expect(JSON.parse(row.retention_json)).toEqual({ mode: 'ttl', seconds: 30 * 86_400 })
    // A later change of the setting does not move what an earlier worker produced.
    settings.request({ key: 'artifacts.default', value: 'stay', scope: global }, by)
    expect(h.conductor.artifacts.ruleOf(row).home).toBe('nas')
  })

  describe('(d) interrupted transfers', () => {
    async function copyWithCut(cut: (nas: TestNode) => void) {
      const { vps, nas } = await personalFleet()
      h.conductor.artifacts.chunkSize = 32
      const run = job(vps, 'personal-account', [`!write out/big.txt ${words(500)}`])
      const row = await finalArtifact(run.workerId)
      const total = Math.ceil(row.size / 32)
      const sends: InstructionOf<'transfer.send'>[] = []
      h.conductor.hub.on('instruction', (_nodeId, instruction) => {
        if (instruction.op === 'transfer.send') sends.push(instruction)
      })
      const relayed: { attempt: number; index: number }[] = []
      onRelayOut((nodeId, frame, payload) => {
        if (frame.t === 'relay' && frame.kind === 'chunk' && nodeId === nas.id) {
          relayed.push({ attempt: sends.length, index: frame.index as number })
          if (relayed.length === Math.floor(total / 3)) cut(nas)
        }
        return payload
      })
      expect(await h.conductor.commands.run(`artifact copy ${row.id} nas`, CLI)).toMatch(/Copying/)
      await waitFor(() => copies(row.id).includes('nas'), 'the copy on nas', 20_000)
      return { row, total, sends, relayed, vps, nas }
    }

    function expectOnlyMissingResent(result: Awaited<ReturnType<typeof copyWithCut>>) {
      const { row, total, sends, relayed, nas } = result
      expect(sends.length).toBeGreaterThanOrEqual(2)
      const last = sends.at(-1) as InstructionOf<'transfer.send'>
      const have = new Bitmap(total, last.have)
      expect(have.count).toBeGreaterThan(0)
      const resent = relayed.filter((r) => r.attempt === sends.length).map((r) => r.index)
      expect(new Set(resent)).toEqual(new Set(have.missing()))
      expect(resent.length).toBeLessThan(total)
      expect(sha(readFileSync(nas.artifacts.contentPath(row.id)))).toBe(row.sha256)
      expect(store().transferList({ artifactId: row.id })[0]).toMatchObject({ state: 'done' })
      expect(copies(row.id)).toEqual(['nas', 'vps'])
    }

    it('resumes after a cut connection and sends only the missing chunks', async () => {
      let done = false
      const result = await copyWithCut((nas) => {
        if (done) return
        done = true
        nas.agent.dropConnection()
      })
      expectOnlyMissingResent(result)
    })

    it('resumes after the destination node restarts, from the bitmap on its disk', async () => {
      let restarted: Promise<void> | undefined
      const result = await copyWithCut((nas) => {
        restarted ??= (async () => {
          await nas.agent.stop()
          const again = h.node(nas.dir, 'nas', fast)
          const index = h.nodes.indexOf(nas)
          h.nodes[index] = { ...nas, ...again }
          again.agent.start()
        })()
      })
      await restarted
      expectOnlyMissingResent(result)
    })

    it('receives again when a crash lost the content between commit and its metadata', async () => {
      const { vps, nas } = await personalFleet()
      const run = job(vps, 'personal-account', [`!write out/notes.txt ${words(50)}`])
      const row = await finalArtifact(run.workerId)
      await h.conductor.commands.run(`artifact copy ${row.id} nas`, CLI)
      await waitFor(() => copies(row.id).includes('nas'), 'the copy on nas', 15_000)
      const transfer = store().transferList({ artifactId: row.id })[0] as { id: string }
      // The crash: the content was renamed into place, the metadata never written.
      await nas.agent.stop()
      rmSync(join(nas.artifacts.contentPath(row.id), '..', 'meta.json'))
      const again = h.node(nas.dir, 'nas', fast)
      h.nodes[h.nodes.indexOf(nas)] = { ...nas, ...again }
      again.agent.start()
      await waitFor(() => h.conductor.hub.isOnline(nas.id), 'nas back online')
      const meta = (h.conductor.artifacts as unknown as { meta(r: unknown): unknown }).meta(
        store().artifact(row.id),
      )
      const answer = await h.conductor.hub.instruct(nas.id, {
        op: 'transfer.receive',
        transferId: transfer.id,
        artifact: meta,
        rule: h.conductor.artifacts.ruleOf(row),
        srcNodeId: vps.id,
        srcLabel: 'vps',
        srcSignPub: store().node(vps.id)?.pubkey,
        workerId: row.worker_id,
        accountId: row.account_id,
      } as never)
      expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true, data: { committed: false } })
    })

    it('detects a corrupted chunk and has it sent again', async () => {
      const { vps, nas } = await personalFleet()
      const run = job(vps, 'personal-account', [`!write out/data.txt ${words(200)}`])
      const row = await finalArtifact(run.workerId)
      let corrupted = false
      const chunks: number[] = []
      onRelayOut((nodeId, frame, payload) => {
        if (frame.t !== 'relay' || frame.kind !== 'chunk' || nodeId !== nas.id) return payload
        chunks.push(frame.index as number)
        if (frame.index === 3 && !corrupted && payload) {
          corrupted = true
          const bad = Buffer.from(payload)
          bad[0] = (bad[0] as number) ^ 0xff
          return bad
        }
        return payload
      })
      const nacks: number[] = []
      h.conductor.hub.on('frame', (_nodeId, frame) => {
        if (frame.t === 'relay' && frame.kind === 'nack') nacks.push(frame.index as number)
      })
      await h.conductor.commands.run(`artifact copy ${row.id} nas`, CLI)
      await waitFor(() => copies(row.id).includes('nas'), 'the copy on nas', 15_000)
      expect(nacks).toEqual([3])
      expect(chunks.filter((index) => index === 3)).toHaveLength(2)
      expect(sha(readFileSync(nas.artifacts.contentPath(row.id)))).toBe(row.sha256)
    })

    it('discards a copy whose final hash does not match the registry', async () => {
      const { vps, nas } = await personalFleet()
      const run = job(vps, 'personal-account', ['!write out/ledger.txt the true figures'])
      const row = await finalArtifact(run.workerId)
      // The source's stored bytes were altered after registration: same size, other content.
      writeFileSync(vps.artifacts.contentPath(row.id), 'the fake figures\n')
      expect(await h.conductor.commands.run(`artifact move ${row.id} nas`, CLI)).toMatch(/Moving/)
      const transfer = await waitFor(
        () =>
          store()
            .transferList({ artifactId: row.id })
            .find((t) => t.state === 'failed'),
        'the failed transfer',
      )
      expect(transfer.reason).toMatch(/hash_mismatch/)
      expect(audit('artifact.hash_mismatch')[0]).toMatchObject({ target: row.id, node: 'nas' })
      expect(nodeAudit(nas, 'transfer.hash_mismatch')).toHaveLength(1)
      // Nothing of it stays on the destination; the source keeps its copy (it was a move).
      expect(existsSync(nas.artifacts.contentPath(row.id))).toBe(false)
      expect(readdirSync(join(nas.dir, 'artifacts', 'transfers'))).toEqual([])
      expect(copies(row.id)).toEqual(['vps'])
      expect(existsSync(vps.artifacts.contentPath(row.id))).toBe(true)
      expect(store().artifact(row.id)?.state).toBe('local')
    })

    /** Stops a node and starts it again from its directory, as after a reboot. */
    async function restart(node: TestNode): Promise<TestNode> {
      const again = { ...node, ...h.node(node.dir, node.label, fast) }
      h.nodes[h.nodes.indexOf(node)] = again
      again.agent.start()
      await waitFor(() => h.conductor.hub.isOnline(node.id), `${node.label} back online`)
      return again
    }

    it('clears a transfer given up while the destination was away, so it does not block the next', async () => {
      const { vps, nas } = await personalFleet()
      const run = job(vps, 'personal-account', [`!write out/big.txt ${words(300)}`])
      const row = await finalArtifact(run.workerId)
      let stopped: Promise<void> | undefined
      let chunks = 0
      onRelayOut((nodeId, frame, payload) => {
        if (frame.t === 'relay' && frame.kind === 'chunk' && nodeId === nas.id && ++chunks === 3) {
          stopped ??= nas.agent.stop()
        }
        return payload
      })
      await h.conductor.commands.run(`artifact copy ${row.id} nas`, CLI)
      await waitFor(() => stopped !== undefined, 'nas stopped mid-transfer')
      await stopped
      const transfer = store().transferList({ artifactId: row.id })[0] as { id: string }
      const pending = join(nas.dir, 'artifacts', 'transfers', `${transfer.id}.json`)
      expect(existsSync(pending)).toBe(true)
      // The conductor gives up while nas is away; nas cannot hear the cancel.
      store().db.prepare('UPDATE transfers SET expires_at = 0 WHERE id = ?').run(transfer.id)
      h.conductor.artifacts.tick()
      expect(store().transfer(transfer.id)?.state).toBe('expired')
      const back = await restart(nas)
      await waitFor(() => !existsSync(pending), 'the stale transfer cleared on nas')
      expect(back.artifacts.inventory().transfers).toEqual([])
      expect(readdirSync(join(nas.dir, 'artifacts', 'transfers'))).toEqual([])
    })

    it('finishes a verified move when its source comes back after the transfer time', async () => {
      const { vps, nas } = await personalFleet({ home: 'nas' })
      let stopped: Promise<void> | undefined
      onRelayOut((nodeId, frame, payload) => {
        // The source goes away before the destination's commit can delete its copy.
        if (frame.t === 'relay' && frame.kind === 'chunk' && nodeId === nas.id) {
          stopped ??= vps.agent.stop()
        }
        return payload
      })
      const run = job(vps, 'personal-account', ['!write out/notes.txt short enough for one chunk'])
      h.conductor.artifacts.chunkSize = 4096
      const transfer = await waitFor(
        () =>
          store()
            .transferList({ states: ['committed'] })
            .find((t) => store().artifact(t.artifact_id)?.worker_id === run.workerId),
        'the move committed on nas',
        15_000,
      )
      await stopped
      store().db.prepare('UPDATE transfers SET expires_at = 0 WHERE id = ?').run(transfer.id)
      h.conductor.artifacts.tick()
      expect(store().transfer(transfer.id)?.state).toBe('committed')
      const back = await restart(vps)
      await waitFor(
        () => store().transfer(transfer.id)?.state === 'done',
        'the move finished once vps is back',
      )
      expect(copies(transfer.artifact_id)).toEqual(['nas'])
      expect(existsSync(back.artifacts.contentPath(transfer.artifact_id))).toBe(false)
    })
  })

  it('(e) the conductor relays only ciphertext', async () => {
    const canary = 'relay-plaintext-canary-5d1e'
    const { vps, nas } = await personalFleet({ home: 'nas' })
    const relayed: Buffer[] = []
    h.conductor.hub.on('frame', (_nodeId, frame, payload) => {
      if (frame.t === 'relay') relayed.push(Buffer.from(JSON.stringify(frame)), payload)
    })
    onRelayOut((_nodeId, frame, payload) => {
      if (frame.t === 'relay')
        relayed.push(Buffer.from(JSON.stringify(frame)), Buffer.from(payload ?? []))
      return payload
    })
    const run = job(vps, 'personal-account', [
      `!write out/secret-plan.txt ${words(60, canary)} ${canary} ${words(60, canary)}`,
    ])
    const row = await waitFor(
      () =>
        store()
          .artifactList({ workerIds: [run.workerId] })
          .find((r) => r.state === 'homed'),
      'the artifact at home',
      15_000,
    )
    // The plaintext did arrive, so the canary was in what went through the conductor.
    expect(readFileSync(nas.artifacts.contentPath(row.id), 'utf8')).toContain(canary)
    expect(relayed.length).toBeGreaterThan(10)
    for (const needle of [canary, canary.slice(0, 12), canary.slice(-12)]) {
      expect(relayed.some((bytes) => bytes.includes(needle))).toBe(false)
    }
    // (The job's prompt carried the canary, so the store holds it in the prompt text; the
    // relayed stream is what this checks.)
    expect(h.logs.some((line) => line.includes(canary))).toBe(false)
  })

  it('(f) a TTL deletes the content on every node and leaves a tombstone; keep is never auto-deleted', async () => {
    const { vps, nas } = await personalFleet({ retention: { mode: 'ttl', seconds: 60 } })
    await h.allow(vps, 'archive-account', { account: { caps: { classification: 'personal' } } })
    const short = job(vps, 'personal-account', ['!write out/draft.txt short lived'])
    const temporary = await finalArtifact(short.workerId)
    await h.conductor.commands.run(`artifact copy ${temporary.id} nas`, CLI)
    await waitFor(() => copies(temporary.id).length === 2, 'two copies')
    const long = job(vps, 'archive-account', ['!write out/archive.txt kept forever'])
    const kept = await finalArtifact(long.workerId)
    expect(kept.expires_at).toBeNull()
    expect(temporary.expires_at).toBe(temporary.created_at + 60_000)

    h.advance(61_000)
    const tombstone = await waitFor(() => {
      const row = store().artifact(temporary.id)
      return row?.state === 'expired' && row.deleted_at ? row : undefined
    }, 'the tombstone')
    expect(tombstone).toMatchObject({ name: 'draft.txt', sha256: temporary.sha256 })
    expect(copies(temporary.id)).toEqual([])
    expect(existsSync(vps.artifacts.contentPath(temporary.id))).toBe(false)
    expect(existsSync(nas.artifacts.contentPath(temporary.id))).toBe(false)
    expect(audit('artifact.expired').map((a) => a.target)).toEqual([temporary.id])

    h.advance(10 * 365 * 86_400_000)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(store().artifact(kept.id)).toMatchObject({ state: 'local', deleted_at: null })
    expect(readFileSync(vps.artifacts.contentPath(kept.id), 'utf8')).toBe('kept forever\n')
    // Only the operator deletes a keep artifact, and its record stays.
    expect(await h.conductor.commands.run(`artifact delete ${kept.id}`, CLI)).toMatch(/deleted/)
    await waitFor(() => store().artifact(kept.id)?.deleted_at, 'the operator delete')
    expect(existsSync(vps.artifacts.contentPath(kept.id))).toBe(false)
    expect(audit('artifact.deleted')[0]).toMatchObject({ target: kept.id, actor: 'cli' })
  })

  it('(g) the operator asks in chat where an artifact is and changes its home; policy still wins', async () => {
    const { vps, nas } = await personalFleet()
    const work = await h.addNode('work-pc', fast)
    await h.allow(work, 'work-account', {
      policy: { master: MASTER, artifacts: { maySendTo: ['*'] } },
      account: {
        caps: { classification: 'work', artifacts: { home: 'work-pc', leaveHome: false } },
      },
    })
    await setPolicy(nas, {
      artifacts: { mayReceiveFrom: ['*'], classificationsAllowedIn: ['personal', 'work'] },
    })
    const personal = await finalArtifact(
      job(vps, 'personal-account', ['!write out/trip.txt plans']).workerId,
    )
    const pinned = await finalArtifact(
      job(work, 'work-account', ['!write out/contract.txt terms']).workerId,
    )
    await h.pair()

    await h.surface.say('/artifacts')
    await h.heard(new RegExp(`${personal.id}  trip.txt .* on vps`))
    await h.surface.say(`/artifact_show ${personal.id}`)
    await h.heard(/copies on: vps\n/)
    await h.surface.say(`/artifact_home ${personal.id} nas`)
    await h.heard(/Home of art_\w+ set to nas; moving it/)
    await waitFor(() => store().artifact(personal.id)?.state === 'homed', 'the move home', 15_000)
    expect(copies(personal.id)).toEqual(['nas'])
    await h.surface.say(`/artifact_show ${personal.id}`)
    await h.heard(/copies on: nas\n/)
    expect(existsSync(nas.artifacts.contentPath(personal.id))).toBe(true)

    await h.surface.say(`/artifact_home ${pinned.id} nas`)
    await h.heard(/refused by policy \(leave_home_false\)/)
    expect(copies(pinned.id)).toEqual(['work-pc'])
    expect(audit('artifact.home_refused')[0]).toMatchObject({
      target: pinned.id,
      rule: 'leave_home_false',
    })
    expect(store().artifact(pinned.id)?.rule_json).toBe('{}')
  })
})

describe('artifacts: secrets and the master surface', () => {
  it('marks a file holding a released secret value restricted and keeps it where it is', async () => {
    const { vps } = await personalFleet({ home: 'nas' })
    // A secret value this node released to a worker, as the supervisor's redactor knows it.
    vps.supervisor.redactor.add('artifact-secret-canary-0e4f')
    const run = job(vps, 'personal-account', [
      '!write out/env-dump.txt token=artifact-secret-canary-0e4f',
    ])
    const row = await finalArtifact(run.workerId)
    expect(row.restricted).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 300))
    // Its home is nas, but it did not move.
    expect(store().transferList({ artifactId: row.id })).toEqual([])
    expect(copies(row.id)).toEqual(['vps'])
    expect(audit('artifact.restricted')[0]).toMatchObject({ target: row.id })
    expect(await h.conductor.commands.run(`artifact move ${row.id} nas`, CLI)).toMatch(
      /artifact_restricted/,
    )
  })

  it('lists and moves through the master capabilities without waiting for the transfer', async () => {
    const { vps } = await personalFleet()
    const run = job(vps, 'personal-account', ['!write out/summary.txt done'])
    const row = await finalArtifact(run.workerId)
    const master = { kind: 'master' as const, name: 'master' }
    const listed = h.conductor.capabilities.call(master, 'artifacts_list', { worker: run.workerId })
    expect(JSON.parse(listed.text)).toMatchObject([
      { id: row.id, name: 'summary.txt', copies: ['vps'], home: 'vps' },
    ])
    const moved = h.conductor.capabilities.call(master, 'artifacts_move', {
      artifact: row.id,
      node: 'nas',
    })
    expect(JSON.parse(moved.text)).toMatchObject({ state: 'queued' })
    await waitFor(() => copies(row.id).join() === 'nas', 'the move', 15_000)
    expect(store().transferList({ artifactId: row.id })[0]).toMatchObject({
      requested_by: 'master',
      state: 'done',
    })
  })
})

describe('placement policy matrix for moves', () => {
  const policy = (node: string, artifacts: Record<string, unknown> = {}, extra = {}) =>
    NodePolicy.parse({ node, artifacts, ...extra })
  const open = (node: string, classes = ['personal', 'work']) =>
    policy(node, { maySendTo: ['*'], mayReceiveFrom: ['*'], classificationsAllowedIn: classes })
  const pinned = ArtifactRule.parse({ home: 'work-pc', leaveHome: false })
  const free = ArtifactRule.parse({})

  it.each([
    // origin, destination, classification, account rule, own rule, restricted, size, expected
    ['all allow', open('vps'), open('nas'), 'personal', free, {}, false, 10, 'ok'],
    [
      'origin may not send',
      policy('vps'),
      open('nas'),
      'personal',
      free,
      {},
      false,
      10,
      'send_not_allowed',
    ],
    [
      'origin sends elsewhere',
      policy('vps', { maySendTo: ['backup'] }),
      open('nas'),
      'personal',
      free,
      {},
      false,
      10,
      'send_not_allowed',
    ],
    [
      'destination may not receive',
      open('vps'),
      policy('nas', { classificationsAllowedIn: ['personal'] }),
      'personal',
      free,
      {},
      false,
      10,
      'receive_not_allowed',
    ],
    [
      'destination refuses the class',
      open('vps'),
      open('nas', ['personal']),
      'work',
      free,
      {},
      false,
      10,
      'classification_not_allowed',
    ],
    [
      'size cap',
      open('vps'),
      policy('nas', {
        mayReceiveFrom: ['*'],
        classificationsAllowedIn: ['personal'],
        maxSizeMB: 1,
      }),
      'personal',
      free,
      {},
      false,
      2 * 1024 * 1024,
      'size_cap',
    ],
    [
      'account pins it home',
      open('work-pc'),
      open('nas'),
      'work',
      pinned,
      {},
      false,
      10,
      'leave_home_false',
    ],
    [
      'operator rule cannot unpin',
      open('work-pc'),
      open('nas'),
      'work',
      pinned,
      { home: 'nas', leaveHome: true },
      false,
      10,
      'leave_home_false',
    ],
    ['pinned, going home', open('nas'), open('work-pc'), 'work', pinned, {}, false, 10, 'ok'],
    [
      'operator stays it',
      open('vps'),
      open('nas'),
      'personal',
      free,
      { leaveHome: false },
      false,
      10,
      'leave_home_false',
    ],
    ['restricted', open('vps'), open('nas'), 'personal', free, {}, true, 10, 'artifact_restricted'],
    ['no destination policy', open('vps'), null, 'personal', free, {}, false, 10, 'no_policy'],
  ] as const)('%s', (_name, src, dst, classification, account, own, restricted, size, expected) => {
    const rule = effectiveRule(own, account, src)
    const verdict = moveVerdict(
      { label: src.node, policy: src },
      { label: dst?.node ?? 'nas', policy: dst },
      { classification, restricted, size, rule },
    )
    expect(verdict.ok ? 'ok' : verdict.rule).toBe(expected)
  })

  it('picks the most specific home, and an account deny over all of them', () => {
    const node = policy('vps', { default: 'home:nas' })
    expect(effectiveRule({}, undefined, node).home).toBe('nas')
    expect(effectiveRule({}, ArtifactRule.parse({ home: 'backup' }), node).home).toBe('backup')
    expect(effectiveRule({ home: 'vps' }, ArtifactRule.parse({ home: 'backup' }), node).home).toBe(
      'vps',
    )
    expect(effectiveRule({ home: 'nas' }, pinned, node)).toMatchObject({
      home: 'work-pc',
      leaveHome: false,
    })
    expect(effectiveRule({}, undefined, policy('vps')).home).toBeUndefined()
  })

  it('reads retention most specific first, keep by default', () => {
    const node = policy('vps', { retention: { mode: 'ttl', seconds: 10 } })
    expect(effectiveRule({}, undefined, null).retention).toEqual({ mode: 'keep' })
    expect(effectiveRule({}, undefined, node).retention).toEqual({ mode: 'ttl', seconds: 10 })
    const account = ArtifactRule.parse({ retention: { mode: 'job_end', seconds: 5 } })
    expect(effectiveRule({}, account, node).retention).toEqual({ mode: 'job_end', seconds: 5 })
    expect(parseRetention('ttl:7d')).toEqual({ mode: 'ttl', seconds: 7 * 86_400 })
    expect(parseRetention('job+30m')).toEqual({ mode: 'job_end', seconds: 1800 })
    expect(() => parseRetention('forever')).toThrow()
    expect(expiryOf({ mode: 'keep' }, 1000)).toBeNull()
    expect(expiryOf({ mode: 'ttl', seconds: 2 }, 1000)).toBe(3000)
    expect(expiryOf({ mode: 'job_end', seconds: 2 }, 1000)).toBeNull()
    expect(expiryOf({ mode: 'job_end', seconds: 2 }, 1000, 5000)).toBe(7000)
  })
})

describe('artifact previews for the artifacts screen (PLAN 5.18)', () => {
  const preview = (node: TestNode, artifactId: string) =>
    h.conductor.hub.instruct(node.id, { op: 'artifact.preview', artifactId })

  it('shows the first lines of a file, from the node that keeps it', async () => {
    const { vps } = await personalFleet()
    const text = job(vps, 'personal-account', ['!write out/notes.md first line of the notes'])
    const row = await finalArtifact(text.workerId)
    expect(await preview(vps, row.id)).toEqual({
      ok: true,
      data: { kind: 'text', lines: ['first line of the notes'] },
    })
    const csv = job(vps, 'personal-account', ['!write out/table.csv id,total'])
    const table = await finalArtifact(csv.workerId)
    expect((await preview(vps, table.id)).ok && (await preview(vps, table.id))).toMatchObject({
      data: { kind: 'table', lines: ['id,total'] },
    })
    // The screen asks once, shows nothing while it waits, then the preview.
    const { previews } = h.conductor.web
    expect(previews.get(row.id, row.sha256, 'vps')).toBeUndefined()
    const shown = await waitFor(() => previews.get(row.id, row.sha256, 'vps'), 'the preview')
    expect(shown).toEqual({ kind: 'text', lines: ['first line of the notes'] })

    // An image is sent as a small image; an SVG never is (it can carry code).
    const png = readFileSync(new URL('../web/icon-192.png', import.meta.url))
    writeFileSync(vps.artifacts.contentPath(row.id), png)
    expect(await preview(vps, row.id)).toEqual({
      ok: true,
      data: { kind: 'image', image: `data:image/png;base64,${png.toString('base64')}` },
    })
    writeFileSync(vps.artifacts.contentPath(row.id), '<svg onload="alert(1)"/>')
    expect(await preview(vps, row.id)).toMatchObject({ data: { kind: 'text' } })
  })

  it('shows nothing of a file that may not leave its node', async () => {
    const { vps } = await personalFleet()
    // A file holding a secret value is restricted: the node refuses to show any of it.
    vps.supervisor.redactor.add('preview-secret-canary-7j3m')
    const secret = job(vps, 'personal-account', ['!write out/env.txt preview-secret-canary-7j3m'])
    const restricted = await finalArtifact(secret.workerId)
    expect(restricted.restricted).toBe(1)
    expect(await preview(vps, restricted.id)).toMatchObject({
      ok: false,
      code: 'preview_not_allowed',
    })
    expect(await preview(vps, 'art_unknown')).toMatchObject({ ok: false, code: 'unknown_artifact' })

    // A pinned account's file stays home: no preview leaves the node either.
    const work = await h.addNode('work-pc', fast)
    await h.allow(work, 'work-account', {
      policy: { master: MASTER },
      account: {
        caps: { classification: 'work', artifacts: { home: 'work-pc', leaveHome: false } },
      },
    })
    const pinned = await finalArtifact(
      job(work, 'work-account', ['!write out/plan.md the work plan']).workerId,
    )
    expect(await preview(work, pinned.id)).toMatchObject({ ok: false, code: 'preview_not_allowed' })
  })
})

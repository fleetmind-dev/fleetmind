import { execFile, spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { conductorDirs, generateKeyPair, signDetached } from '@fleetmind/core'
import { enrol, NodeState } from '@fleetmind/node'
import {
  decodeEnrolmentCode,
  ENROLMENT_TTL_MS,
  encodeEnrolmentCode,
  enrolmentKey,
  enrolProofMessage,
} from '@fleetmind/protocol'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Harness, listeningSockets, NODE_BUNDLE, waitFor } from './harness.js'

let h: Harness
beforeEach(async () => {
  h = await Harness.start()
})
afterEach(() => h.close())

const audit = (action: string) =>
  h.conductor.store.auditRows({ action, limit: 20 }).map((row) => ({
    target: row.target,
    ...(JSON.parse(row.detail_json) as Record<string, unknown>),
  }))

describe('enrolment (acceptance 1 and 3)', () => {
  it('brings a node online with the deny-all policy', async () => {
    const node = await h.addNode('alpha')
    await waitFor(() => node.agent.state.policyVersion === 1, 'the policy to reach the node')

    expect(node.agent.state.policy).toMatchObject({
      node: 'alpha',
      allowedAccounts: [],
      master: { spawnWorkers: false, adapters: [] },
    })
    expect(h.conductor.store.node(node.id)).toMatchObject({ label: 'alpha', status: 'active' })
    expect(h.conductor.policies.active(node.id)).toMatchObject({ version: 1 })
    expect(statSync(join(node.dir, 'keys.json')).mode & 0o777).toBe(0o600)
    expect(audit('node.enrolled')).toEqual([{ target: node.id, label: 'alpha' }])
    expect(h.conductor.store.verifyAudit()).toMatchObject({ ok: true })
    // Recorded for node sandboxes of the same user, which hide it from workers.
    expect(conductorDirs()).toContain(resolve(h.dir, 'conductor'))
  })

  it('opens no listening port on the node (checked with the OS)', async () => {
    const dir = join(h.dir, 'process-node')
    const began = Date.now()
    const code = h.conductor.enrolment.createCode('proc', 'test')
    // Not the sync variant: this process also hosts the conductor the child talks to.
    await promisify(execFile)(process.execPath, [
      NODE_BUNDLE,
      'enrol',
      '--code',
      code,
      '--dir',
      dir,
    ])
    const child = spawn(process.execPath, [NODE_BUNDLE, 'run', '--dir', dir], { stdio: 'ignore' })
    try {
      const { nodeId } = new NodeState(dir).config
      await waitFor(() => h.conductor.hub.isOnline(nodeId), 'the node process to connect')
      // Acceptance 1: from the code to an online node in under two minutes.
      expect(Date.now() - began).toBeLessThan(120_000)
      expect(listeningSockets(child.pid as number)).toEqual([])
      // The same check does see a listener: this process hosts the conductor.
      expect(listeningSockets(process.pid).length).toBeGreaterThan(0)
    } finally {
      child.kill('SIGKILL')
    }
  })

  it('accepts a code once', async () => {
    const code = h.conductor.enrolment.createCode('alpha', 'test')
    await enrol(code, join(h.dir, 'first'))
    await expect(enrol(code, join(h.dir, 'second'))).rejects.toThrow(
      /invalid, expired or already used/,
    )
    expect(existsSync(join(h.dir, 'second'))).toBe(false)
    expect(audit('node.enrol_refused')).toEqual([{ target: 'alpha', reason: 'used' }])
    expect(h.conductor.store.nodes()).toHaveLength(1)
  })

  it('expires a code after 15 minutes', async () => {
    const early = h.conductor.enrolment.createCode('early', 'test')
    const late = h.conductor.enrolment.createCode('late', 'test')
    h.advance(ENROLMENT_TTL_MS - 1000)
    await enrol(early, join(h.dir, 'early'))
    h.advance(1000)
    await expect(enrol(late, join(h.dir, 'late'))).rejects.toThrow(/expired/)
    expect(h.conductor.store.nodeByLabel('late')).toBeUndefined()
    expect(audit('node.enrol_refused')).toEqual([{ target: 'late', reason: 'expired' }])
  })

  it('keeps no usable secret: the code is useless once burned and never stored', async () => {
    const code = h.conductor.enrolment.createCode('alpha', 'test')
    const { secret, fp } = decodeEnrolmentCode(code)
    await enrol(code, join(h.dir, 'alpha'))

    // Someone who learns the secret later still cannot enrol another key with it.
    const sign = generateKeyPair('ed25519')
    const box = generateKeyPair('x25519')
    const proofKey = enrolmentKey(secret)
    const response = await fetch(`${h.conductor.url}/v1/enrol`, {
      method: 'POST',
      body: JSON.stringify({
        protocol: 1,
        enrolPub: proofKey.pub,
        signPub: sign.pub,
        boxPub: box.pub,
        proof: signDetached(proofKey.priv, enrolProofMessage(sign.pub, box.pub, fp)),
      }),
    })
    expect(response.status).toBe(403)

    // Neither the secret nor the whole code is anywhere in the conductor's data directory.
    const dataDir = join(h.dir, 'conductor')
    for (const entry of readdirSync(dataDir, { withFileTypes: true })) {
      // The admin socket is in there too; only files hold bytes to check.
      if (!entry.isFile()) continue
      const name = entry.name
      const bytes = readFileSync(join(dataDir, name))
      expect(bytes.includes(secret), `${name} holds the enrolment secret`).toBe(false)
      expect(bytes.includes(code), `${name} holds the enrolment code`).toBe(false)
    }
  })

  it('does not burn a code on a wrong proof, and refuses unknown and damaged codes', async () => {
    const code = h.conductor.enrolment.createCode('alpha', 'test')
    const { secret, fp } = decodeEnrolmentCode(code)
    const sign = generateKeyPair('ed25519')
    const box = generateKeyPair('x25519')
    const post = (body: unknown) =>
      fetch(`${h.conductor.url}/v1/enrol`, { method: 'POST', body: JSON.stringify(body) })
    const base = {
      protocol: 1,
      enrolPub: enrolmentKey(secret).pub,
      signPub: sign.pub,
      boxPub: box.pub,
    }

    // Signed by a key that does not come from the secret.
    const forged = signDetached(
      generateKeyPair('ed25519').priv,
      enrolProofMessage(sign.pub, box.pub, fp),
    )
    expect((await post({ ...base, proof: forged })).status).toBe(403)
    expect(audit('node.enrol_refused')).toEqual([{ target: 'alpha', reason: 'bad_proof' }])

    // A code nobody issued, a request that is not one, and a future protocol.
    const stranger = enrolmentKey('A'.repeat(22))
    const strangerProof = signDetached(stranger.priv, enrolProofMessage(sign.pub, box.pub, fp))
    expect((await post({ ...base, enrolPub: stranger.pub, proof: strangerProof })).status).toBe(403)
    expect((await post({ hello: 'world' })).status).toBe(400)
    const future = await post({ ...base, protocol: 2, proof: forged })
    expect(await future.json()).toMatchObject({
      error: expect.stringMatching(/unsupported protocol 2/),
    })
    await expect(enrol('fm1.garbage', join(h.dir, 'x'))).rejects.toThrow(/damaged/)

    // The real holder of the code can still use it.
    await enrol(code, join(h.dir, 'alpha'))
    expect(h.conductor.store.nodeByLabel('alpha')).toBeDefined()
  })

  it('refuses a conductor that does not match the fingerprint in the code', async () => {
    const other = await Harness.start()
    try {
      const code = decodeEnrolmentCode(h.conductor.enrolment.createCode('alpha', 'test'))
      // Same code, but pointing at a different conductor (a misdirected or hostile endpoint).
      const redirected = encodeEnrolmentCode({ ...code, url: other.conductor.url })
      await expect(enrol(redirected, join(h.dir, 'alpha'))).rejects.toThrow(
        /does not match the fingerprint/,
      )
      expect(existsSync(join(h.dir, 'alpha'))).toBe(false)
    } finally {
      await other.close()
    }
  })

  it('refuses plain http to another host, taken labels and bad labels', async () => {
    const code = decodeEnrolmentCode(h.conductor.enrolment.createCode('alpha', 'test'))
    const remote = encodeEnrolmentCode({ ...code, url: 'http://conductor.example' })
    await expect(enrol(remote, join(h.dir, 'remote'))).rejects.toThrow(/plain http/)

    await h.addNode('taken')
    expect(() => h.conductor.enrolment.createCode('taken', 'test')).toThrow(/already exists/)
    expect(() => h.conductor.enrolment.createCode('Not A Label', 'test')).toThrow(
      /invalid node label/,
    )
    await expect(
      enrol(h.conductor.enrolment.createCode('again', 'test'), h.nodes[0]?.dir as string),
    ).rejects.toThrow(/already enrolled/)
  })
})

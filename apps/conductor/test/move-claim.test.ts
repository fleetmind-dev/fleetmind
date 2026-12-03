import { generateKeyPair } from '@fleetmind/core'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Harness, waitFor } from './harness.js'

let h: Harness
beforeEach(async () => {
  h = await Harness.start()
})
afterEach(() => h.close())

it('a node cannot claim a move to push its instruction counter and block its own removal', async () => {
  const node = await h.addNode('alpha')
  await waitFor(() => node.agent.state.policyVersion === 1, 'the first policy')
  // A compromised node: claims it moved from some conductor, with a huge last counter.
  node.agent.send({
    t: 'state',
    agentVersion: 'x',
    platform: 'x',
    policyVersion: node.agent.state.policyVersion,
    lastInstruction: { counter: Number.MAX_SAFE_INTEGER, hash: '0'.repeat(64) },
    movedFrom: generateKeyPair('ed25519').pub,
    workers: [],
    transfers: [],
    artifacts: [],
  })
  await new Promise((resolve) => setTimeout(resolve, 300))
  // The operator must still be able to revoke the node.
  expect(() => h.conductor.removeNode(node.id, 'operator')).not.toThrow()
  // And the claim is unproven: the store must not take over the node's counter.
  expect(h.conductor.store.node(node.id)?.instr_counter).toBeLessThan(Number.MAX_SAFE_INTEGER)
})

it('the claim of a real move is taken once, from the old conductor key only', async () => {
  const node = await h.addNode('alpha')
  await waitFor(() => node.agent.state.policyVersion === 1, 'the first policy')
  const oldPub = generateKeyPair('ed25519').pub
  h.conductor.store.kvSet('move.oldSignPub', oldPub)
  const claim = (counter: number) =>
    node.agent.send({
      t: 'state',
      agentVersion: 'x',
      platform: 'x',
      policyVersion: node.agent.state.policyVersion,
      lastInstruction: { counter, hash: 'a'.repeat(64) },
      movedFrom: oldPub,
      workers: [],
      transfers: [],
      artifacts: [],
    })
  const start = h.conductor.store.node(node.id)?.instr_counter ?? 0
  claim(start + 100)
  await waitFor(
    () => h.conductor.store.node(node.id)?.instr_counter === start + 100,
    'the synced counter',
  )
  claim(start + 200)
  await new Promise((resolve) => setTimeout(resolve, 300))
  expect(h.conductor.store.node(node.id)?.instr_counter).toBe(start + 100)
})

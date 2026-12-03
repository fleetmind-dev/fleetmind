import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPair } from '@fleetmind/core'
import { afterEach, expect, it } from 'vitest'
import { NodeAgent } from '../src/agent.js'
import { NodeState } from '../src/state.js'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

it('keeps backing off when every session drops right after the handshake', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleetmind-backoff-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  NodeState.create(
    dir,
    {
      nodeId: 'nod_test',
      label: 'alpha',
      conductorUrl: 'http://127.0.0.1:9',
      conductorSignPub: generateKeyPair('ed25519').pub,
      tags: [],
    },
    { sign: generateKeyPair('ed25519'), box: generateKeyPair('x25519') },
  )
  const agent = new NodeAgent({
    dir,
    timing: { reconnectBaseMs: 10, reconnectMaxMs: 400, metricsMs: 60_000 },
  })
  cleanups.push(() => agent.stop())
  // Each session completes its handshake and is dropped at once, as when two agents share one
  // identity and keep replacing each other.
  let sessions = 0
  ;(agent as unknown as { session: () => Promise<boolean> }).session = async () => {
    sessions++
    return true
  }
  agent.start()
  await new Promise((resolve) => setTimeout(resolve, 1000))
  // Without backoff this is a few hundred; with it, about ten.
  expect(sessions).toBeLessThan(30)
})

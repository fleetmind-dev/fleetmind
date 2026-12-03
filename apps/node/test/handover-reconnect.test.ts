import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPair, randomToken, signDetached } from '@fleetmind/core'
import { PROTOCOL_VERSION, transcript } from '@fleetmind/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'
import { NodeAgent } from '../src/agent.js'
import { NodeState } from '../src/state.js'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** A conductor stand-in: answers each hello with a challenge signed by `sign`, then hangs up. */
async function conductor(sign: { priv: string }) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise((resolve) => server.once('listening', resolve))
  cleanups.push(() => new Promise((resolve) => server.close(resolve)))
  const state = { hellos: 0 }
  server.on('connection', (socket) => {
    socket.on('message', (data, isBinary) => {
      if (isBinary) return socket.close(1000)
      const message = JSON.parse(String(data)) as {
        t: string
        nodeId: string
        nonce: string
        eph: string
      }
      if (message.t !== 'hello') return socket.close(1000)
      state.hellos++
      const challenge = { nonce: randomToken(32), eph: generateKeyPair('x25519').pub }
      const sig = signDetached(
        sign.priv,
        transcript('conductor', message.nodeId, message, challenge),
      )
      socket.send(JSON.stringify({ t: 'challenge', protocol: PROTOCOL_VERSION, ...challenge, sig }))
    })
  })
  const { port } = server.address() as { port: number }
  return { url: `http://127.0.0.1:${port}`, state }
}

const until = async (check: () => boolean, what: string) => {
  const end = Date.now() + 5000
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('after a conductor move, the node reconnects to the new conductor', () => {
  it('dials the URL it moved to, not the one it was started with', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fleetmind-handover-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const oldKey = generateKeyPair('ed25519')
    const newKey = generateKeyPair('ed25519')
    const old = await conductor(oldKey)
    const next = await conductor(newKey)
    NodeState.create(
      dir,
      {
        nodeId: 'nod_test',
        label: 'alpha',
        conductorUrl: old.url,
        conductorSignPub: oldKey.pub,
        tags: [],
      },
      { sign: generateKeyPair('ed25519'), box: generateKeyPair('x25519') },
    )
    const agent = new NodeAgent({
      dir,
      timing: { reconnectBaseMs: 10, reconnectMaxMs: 20, metricsMs: 60_000 },
    })
    cleanups.push(() => agent.stop())
    // As the signed `conductor.handover` instruction leaves it.
    agent.state.startHandover({ url: next.url, signPub: newKey.pub, until: Date.now() + 60_000 })
    agent.start()
    await until(() => agent.state.config.conductorSignPub === newKey.pub, 'the handover to finish')
    expect(agent.state.config.conductorUrl).toBe(next.url)
    const before = next.state.hellos
    // The stand-in hung up; the next sessions must go to the new conductor.
    await until(() => next.state.hellos > before || old.state.hellos > 0, 'a reconnect')
    expect(old.state.hellos).toBe(0)
  })
})
